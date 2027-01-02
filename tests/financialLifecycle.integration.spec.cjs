process.env.NODE_ENV = "test";
process.env.MONGOMS_RUNTIME_DOWNLOAD = "false";
process.env.QR_SIGNING_SECRET = "financial-lifecycle-e2e-secret";
process.env.PAYSTACK_SUPPORTED_CURRENCIES = "NGN";

const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

const User = require("../models/client/user.schema");
const Event = require("../models/client/event.schema");
const EventCenter = require("../models/client/eventCenter.schema");
const Ticket = require("../models/client/eventTicketType.schema");
const UserTicket = require("../models/client/userEventTicket.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const EventPayout = require("../models/client/eventPayout.schema");
const VenuePayout = require("../models/client/venuePayout.schema");
const RescheduleAttempt = require("../models/client/venueRescheduleCheckout.schema");
const BookingOperations = require("../models/client/bookingOperations.schema");
const BookingHistory = require("../models/client/bookingHistory.schema");
const ReferralEarning = require("../models/client/referralEarning.schema");
const ReferralPayout = require("../models/client/referralPayout.schema");
const FinancialLedgerEntry = require("../models/management/financialLedgerEntry.schema");
const PaystackReconciliationRun = require("../models/management/paystackReconciliationRun.schema");
const OperationalAlert = require("../models/client/operationalAlert.schema");
const FinanceSettings = require("../models/management/financeSettings.schema");
const PlatformFees = require("../models/management/platformFees.schema");
const ReferralPolicy = require("../models/management/referralPolicy.schema");
const AdminAuditLog = require("../models/management/adminAuditLog.schema");
const Notification = require("../models/client/notification.schema");

const { calculateTicketPricing } = require("../services/ticketFees.service");
const { reserveEventBooking, completePayment } = require("../services/checkoutSafety.service");
const {
  processReferralCommission,
  requestReferralPayout,
} = require("../services/referral.service");
const { reconcileReferrals } = require("../services/referralReconciliation.service");
const { settleOrRejectReferralPayout } = require("../controllers/management/referrals.controller");
const {
  resolveVenueCheckoutSettlement,
} = require("../services/settlementRouting.service");
const {
  initiateEventPayoutTransfer,
  syncHoldingEventPayouts,
} = require("../services/eventPayout.service");
const clientReschedule = require("../services/clientVenueReschedule.service");
const Adapter = require("../services/payment/adapters/paystack.adapter");
const {
  computeLedgerTrialBalance,
} = require("../services/management/financialLedger.service");
const {
  runPaystackVarianceReconciliation,
} = require("../services/management/paystackReconciliation.service");

const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

function makeRes() {
  const out = { statusCode: 200, body: null };
  out.res = {
    status(code) {
      out.statusCode = code;
      return this;
    },
    json(payload) {
      out.body = payload;
      return this;
    },
  };
  return out;
}

test("Full financial lifecycle E2E on live MongoDB replica set", { timeout: 120000 }, async (t) => {
  let db;
  let transferCalls = 0;
  let refundCalls = 0;

  const gateway = {
    initializePayment: async (payload) => ({
      reference: payload.reference,
      access_code: `AC_${payload.reference}`,
      authorization_url: "https://checkout.example.test",
    }),
    verifyPayment: async () => ({ status: "pending" }),
    createTransferRecipient: async () => ({ recipient_code: "RCP_e2e_1" }),
    transferToOrganiser: async (args) => {
      transferCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return {
        transfer_code: `TRF_${transferCalls}`,
        status: args.reference.startsWith("refpay_") ? "otp" : "success",
        reference: args.reference,
      };
    },
    finalizeTransfer: async (args) => ({
      transfer_code: args.transferCode,
      status: "success",
    }),
    refundPayment: async (ref, opts) => {
      refundCalls += 1;
      const attempt = await RescheduleAttempt.findOne({ paymentReference: ref }).lean();
      return {
        id: `RFD_${refundCalls}`,
        status: "processed",
        currency: opts.currency || "NGN",
        amount: opts.amountMinor || attempt?.refund?.amountMinor || 22000,
      };
    },
  };

  mock.method(require("../services/payment"), "getPaymentGateway", () => gateway);
  mock.method(Adapter.prototype, "initializePayment", (p) => gateway.initializePayment(p));
  mock.method(Adapter.prototype, "verifyPayment", (r) => gateway.verifyPayment(r));
  mock.method(Adapter.prototype, "createTransferRecipient", (p) => gateway.createTransferRecipient(p));
  mock.method(Adapter.prototype, "transferToOrganiser", (p) => gateway.transferToOrganiser(p));
  mock.method(Adapter.prototype, "finalizeTransfer", (p) => gateway.finalizeTransfer(p));
  mock.method(Adapter.prototype, "refundPayment", (r, o) => gateway.refundPayment(r, o));
  mock.method(require("../services/email.service"), "sendEmail", async () => ({ ok: true }));

  try {
    db = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(db.getUri(), { dbName: "isolated_financial_lifecycle" });

    // Pre-create all collections and indexes before starting multi-doc transactions.
    await Promise.all([
      User, Event, EventCenter, Ticket, UserTicket, EventBooking, EventCenterBooking,
      EventPayout, VenuePayout, RescheduleAttempt, BookingOperations, BookingHistory,
      ReferralEarning, ReferralPayout, FinancialLedgerEntry, PaystackReconciliationRun,
      OperationalAlert, FinanceSettings, PlatformFees, ReferralPolicy, AdminAuditLog,
      Notification,
    ].map((M) => M.init()));

    await PlatformFees.create({
      key: "platform_fees",
      eventCommission: 15,
      eventCenterCommission: 10,
      ticketFeesEnabled: true,
      ticketFeeMode: "PASS_TO_BUYER",
      ticketFixedFeeCents: 0,
      ticketFeeCapCents: null,
    });

    await ReferralPolicy.create({
      key: "GLOBAL",
      scope: "GLOBAL",
      version: 1,
      revisions: [{
        version: 1,
        effectiveAt: new Date("2025-01-01T00:00:00.000Z"),
        status: "ACTIVE",
        commissionPercentage: 10,
        duration: { value: 90, unit: "DAYS" },
        reason: "E2E baseline",
      }],
    });

    const referrer = await User.create({
      firstName: "Amina",
      surname: "Referrer",
      email: "referrer@e2e.test",
      dob: new Date("1995-01-01"),
      password: "Password123!",
      referralCode: "MNBREFE2E",
      isActive: true,
      referralBankDetails: {
        bankName: "GTBank",
        bankCode: "058",
        accountName: "Amina Referrer",
        accountNumber: "0111111111",
      },
    });
    const organiser = await User.create({
      firstName: "Musa",
      surname: "Host",
      email: "host@e2e.test",
      dob: new Date("1992-05-10"),
      password: "Password123!",
      roles: ["user", "organiser"],
      referredBy: referrer._id,
      referredAt: new Date(Date.now() - 86400000),
      vendorAccountCode: "ACCT_e2e_split",
      bankDetails: {
        bankName: "Access Bank",
        bankCode: "044",
        accountName: "Musa Host",
        accountNumber: "0222222222",
      },
      isActive: true,
    });
    const buyer = await User.create({
      firstName: "Zainab",
      surname: "Guest",
      email: "guest@e2e.test",
      dob: new Date("1998-03-15"),
      password: "Password123!",
      isActive: true,
    });
    const staffCtx = {
      _id: new mongoose.Types.ObjectId(),
      firstName: "Finance",
      surname: "Lead",
      email: "finance@e2e.test",
      roles: ["finance_manager"],
    };

    await t.test("1. Event ESCROW checkout (rounded UP) -> referral vesting (rounded DOWN) -> concurrent payout lease -> event payout", async () => {
      const eventId = new mongoose.Types.ObjectId();
      const ticketId = new mongoose.Types.ObjectId();
      await Event.collection.insertOne({
        _id: eventId,
        createdBy: organiser._id,
        title: "E2E Gala",
        status: "LISTED",
        occurrence: 0,
        saleVersion: 0,
        capacity: 100,
        schedule: {
          from: new Date(Date.now() + 5 * 86400000),
          to: new Date(Date.now() + 6 * 86400000),
        },
        munasabaVerification: { status: "NONE" },
      });
      await Ticket.collection.insertOne({
        _id: ticketId,
        eventId,
        occurrence: 0,
        ticketType: "PAID",
        name: "Regular",
        price: { amountCents: 10003 }, // ₦100.03 in kobo
        currency: { code: "NGN", symbol: "₦" },
        totalQuantity: 50,
        soldQuantity: 0,
        salesStartAt: new Date(Date.now() - 86400000),
        salesEndAt: new Date(Date.now() + 4 * 86400000),
        commission: { percentage: 15, type: "ADD_ON" },
      });

      const pricing = calculateTicketPricing({
        items: [{
          ticketId: String(ticketId),
          name: "Regular",
          quantity: 1,
          pricePerUnit: 10003,
          subtotalAmount: 10003,
          commissionType: "ADD_ON",
        }],
        fees: {
          eventCommission: 15,
          ticketFeesEnabled: true,
          ticketFeeMode: "PASS_TO_BUYER",
          ticketFixedFeeCents: 0,
          ticketFeeCapCents: null,
        },
        currency: { code: "NGN", symbol: "₦" },
        passGatewayFeeToBuyer: true,
      });
      assert.equal(pricing.totalAmount % 100, 0, "checkout total must round UP to nearest 100 kobo");

      // Boost fee base to ₦1,259.90 so 10% referral = ₦125.99 -> rounds DOWN to ₦125.00 (12500 kobo)
      const paymentRef = `MNB_E2E_EVT_${Date.now()}`;
      const reserved = await reserveEventBooking({
        eventId,
        buyer: buyer._id,
        paymentMethod: "CARD",
        paymentStatus: "PENDING",
        paymentReference: paymentRef,
        settlementModel: "ESCROW",
        verificationTierSnapshot: "STANDARD_KYC",
        payoutDestination: organiser.bankDetails,
        currency: "NGN",
        subtotalAmount: 10003,
        platformFeeAmount: 125990,
        buyerFeeAmount: 125990,
        buyerGatewayFeeAmount: 200,
        organiserFeeAmount: 0,
        organiserPayoutAmount: 10003,
        totalAmount: 136193 + 7, // exact whole Naira ₦1,362.00 = 136200 kobo
        items: [{
          ticketId,
          name: "Regular",
          quantity: 1,
          pricePerUnit: 10003,
          totalPrice: 10003,
        }],
      });
      assert.equal(reserved.paymentStatus, "PENDING");

      const completed = await completePayment(
        paymentRef,
        {
          reference: paymentRef,
          status: "success",
          amount: 136200,
          currency: "NGN",
          fees: 205,
          channel: "card",
          paid_at: new Date().toISOString(),
        },
        { buyerId: buyer._id, kind: "EVENT_TICKET" },
      );
      assert.equal(completed.booking.paymentStatus, "COMPLETED");
      assert.equal(await UserTicket.countDocuments({ bookingId: reserved._id }), 1);

      const capEntry = await FinancialLedgerEntry.findOne({
        idempotencyKey: `capture:event:${reserved._id}`,
      }).lean();
      assert.ok(capEntry, "CLIENT_CAPTURE ledger entry must be persisted");

      // Referral starts PENDING while event is in the future, rounded DOWN to nearest 100 kobo
      const pendingRef = await processReferralCommission({
        sourceType: "EVENT_TICKET",
        bookingId: reserved._id,
        notify: false,
      });
      assert.equal(pendingRef.status, "PENDING");
      assert.equal(pendingRef.commissionAmountMinor, 12500);
      assert.equal(pendingRef.commissionAmount, 125);

      await assert.rejects(
        () => requestReferralPayout(String(referrer._id), { amount: 125 }),
        (err) => err.statusCode === 409,
      );

      // Complete event -> reconcileReferrals promotes PENDING -> COMPLETED and posts REFERRAL_VEST
      await Event.updateOne({ _id: eventId }, { $set: { status: "COMPLETED" } });
      await reconcileReferrals(50);

      const vested = await ReferralEarning.findById(pendingRef._id).lean();
      assert.equal(vested.status, "COMPLETED");
      assert.ok(await FinancialLedgerEntry.findOne({ idempotencyKey: `referral:vest:${vested._id}` }).lean());

      // Transactional referral payout request
      const payoutReq = await requestReferralPayout(String(referrer._id), { amount: 125 });
      assert.equal(payoutReq.amountMinor, 12500);

      // Two concurrent INITIATE_TRANSFER calls -> only 1 acquires atomic lease
      const outA = makeRes();
      const outB = makeRes();
      const req = {
        params: { payoutId: String(payoutReq._id) },
        body: { action: "INITIATE_TRANSFER" },
        user: { id: String(staffCtx._id) },
        managementStaff: staffCtx,
      };
      await Promise.all([
        settleOrRejectReferralPayout(req, outA.res, () => {}),
        settleOrRejectReferralPayout(req, outB.res, () => {}),
      ]);
      assert.deepEqual([outA.statusCode, outB.statusCode].sort((a, b) => a - b), [200, 409]);

      const otpOut = makeRes();
      await settleOrRejectReferralPayout(
        {
          params: { payoutId: String(payoutReq._id) },
          body: { action: "FINALIZE_TRANSFER", otp: "123456" },
          user: { id: String(staffCtx._id) },
          managementStaff: staffCtx,
        },
        otpOut.res,
        () => {},
      );
      assert.equal(otpOut.statusCode, 200);
      assert.equal((await ReferralPayout.findById(payoutReq._id).lean()).status, "PAID");
      assert.ok(await FinancialLedgerEntry.findOne({ idempotencyKey: `payout:referral:${payoutReq._id}` }).lean());

      // Sync and settle EventPayout
      await syncHoldingEventPayouts();
      const evPayout = await EventPayout.findOne({ event: eventId }).lean();
      assert.ok(evPayout, "EventPayout should be created from ESCROW booking");
      await EventPayout.updateOne({ _id: evPayout._id }, { $set: { status: "READY" } });
      await initiateEventPayoutTransfer(evPayout._id, { actorId: staffCtx._id, gateway });
      assert.equal((await EventPayout.findById(evPayout._id).lean()).status, "SUCCESS");
      assert.ok(await FinancialLedgerEntry.findOne({ idempotencyKey: `payout:event:${evPayout._id}` }).lean());
    });

    await t.test("2. Mixed-tier venue isolation (SPLIT -> revoke -> ESCROW) + automated conflicted reschedule refund", async () => {
      const verifiedVenueId = new mongoose.Types.ObjectId();
      const secondVerifiedVenueId = new mongoose.Types.ObjectId();
      const targetDate = day(25);
      const conflictDate = day(26);

      await EventCenter.collection.insertMany([
        {
          _id: verifiedVenueId,
          createdBy: organiser._id,
          venueName: "Royal Hall",
          status: "LISTED",
          basePrice: { amount: 150, currency: "NGN", unit: "day" },
          munasabaVerification: { status: "VERIFIED", verifiedAt: new Date() },
          availability: { minDuration: 1, maxDuration: 10, unavailableDates: [], unavailableSlots: [] },
        },
        {
          _id: secondVerifiedVenueId,
          createdBy: organiser._id,
          venueName: "Crown Hall",
          status: "LISTED",
          basePrice: { amount: 200, currency: "NGN", unit: "day" },
          munasabaVerification: { status: "VERIFIED", verifiedAt: new Date() },
          availability: { minDuration: 1, maxDuration: 10, unavailableDates: [], unavailableSlots: [] },
        },
      ]);

      const verifiedVenue = await EventCenter.findById(verifiedVenueId).lean();
      const splitRoute = resolveVenueCheckoutSettlement({
        venue: verifiedVenue,
        owner: organiser,
        bookingMode: "INSTANT",
        currency: "NGN",
      });
      assert.equal(splitRoute.settlementModel, "SPLIT");

      const splitRef = `MNB_E2E_SPLIT_${Date.now()}`;
      const splitBooking = await EventCenterBooking.create({
        buyer: buyer._id,
        organiser: organiser._id,
        eventCenter: verifiedVenueId,
        bookingUnit: "day",
        duration: 1,
        selectedDates: [{ date: day(20) }],
        totalPrice: { amount: 165, currency: "NGN" },
        subtotalPrice: { amount: 150, currency: "NGN" },
        platformFeeAmount: 15,
        organiserPayoutAmount: 150,
        bookingMode: "INSTANT",
        settlementModel: "SPLIT",
        checkoutSubaccount: splitRoute.checkoutSubaccount,
        paymentReference: splitRef,
        paymentStatus: "PENDING",
        status: "ACTIVE",
      });
      await completePayment(
        splitRef,
        { reference: splitRef, status: "success", amount: 16500, currency: "NGN", paid_at: new Date().toISOString() },
        { buyerId: buyer._id, kind: "EVENT_CENTER" },
      );
      const splitLedger = await FinancialLedgerEntry.findOne({ idempotencyKey: `capture:venue:${splitBooking._id}` }).lean();
      assert.ok(splitLedger.lines.some((l) => l.account === "ORGANISER_DIRECT_SPLIT"));
      assert.ok(!splitLedger.lines.some((l) => l.account === "ORGANISER_ESCROW_PAYABLE"));

      // Revoke ONLY first venue -> second venue remains SPLIT
      await EventCenter.updateOne({ _id: verifiedVenueId }, { $set: { "munasabaVerification.status": "REVOKED" } });
      const revokedVenue = await EventCenter.findById(verifiedVenueId).lean();
      const secondVenue = await EventCenter.findById(secondVerifiedVenueId).lean();
      assert.equal(
        resolveVenueCheckoutSettlement({ venue: revokedVenue, owner: organiser, bookingMode: "INSTANT", currency: "NGN" }).settlementModel,
        "ESCROW",
      );
      assert.equal(
        resolveVenueCheckoutSettlement({ venue: secondVenue, owner: organiser, bookingMode: "INSTANT", currency: "NGN" }).settlementModel,
        "SPLIT",
      );

      // New booking on revoked venue routes to ESCROW and creates HOLDING VenuePayout
      const escrowRef = `MNB_E2E_ESC_VEN_${Date.now()}`;
      const escrowBooking = await EventCenterBooking.create({
        buyer: buyer._id,
        organiser: organiser._id,
        eventCenter: verifiedVenueId,
        bookingUnit: "day",
        duration: 1,
        selectedDates: [{ date: targetDate }],
        totalPrice: { amount: 110, currency: "NGN" },
        subtotalPrice: { amount: 100, currency: "NGN" },
        platformFeeAmount: 10,
        organiserPayoutAmount: 100,
        bookingMode: "INSTANT",
        settlementModel: "ESCROW",
        payoutDestination: organiser.bankDetails,
        paymentReference: escrowRef,
        paymentStatus: "PENDING",
        status: "ACTIVE",
        cancellationPolicy: { rescheduleApprovalRequired: false, allowGuestReschedule: true, maxReschedules: 5 },
      });
      await completePayment(
        escrowRef,
        { reference: escrowRef, status: "success", amount: 11000, currency: "NGN", paid_at: new Date().toISOString() },
        { buyerId: buyer._id, kind: "EVENT_CENTER" },
      );
      assert.equal((await VenuePayout.findOne({ booking: escrowBooking._id }).lean()).status, "HOLDING");

      // Enable auto-approve escrow refunds and trigger a conflicted ESCROW reschedule top-up (>= ₦100 Paystack minimum)
      await EventCenter.updateOne({ _id: verifiedVenueId }, { $set: { "basePrice.amount": 300 } });
      await FinanceSettings.findOneAndUpdate(
        { key: "finance_settings" },
        {
          $set: {
            "eventCenterPayouts.autoProviderSettlementsEnabled": true,
            "eventCenterRefunds.escrow.autoApproveEscrowRefunds": true,
          },
        },
        { upsert: true, new: true },
      );
      const { review } = await clientReschedule.prepare(escrowBooking._id, [{ date: conflictDate }], buyer._id);
      const submitted = await clientReschedule.submit(escrowBooking._id, [{ date: conflictDate }], buyer._id, {
        reviewToken: review.reviewToken,
        reason: "Move date",
      });
      await RescheduleAttempt.updateOne(
        { paymentReference: submitted.payment.reference },
        { $set: { reservationExpiresAt: new Date(Date.now() - 1000) } },
      );
      const beforeRefunds = refundCalls;
      const conflictRes = await clientReschedule.complete(
        submitted.payment.reference,
        { reference: submitted.payment.reference, status: "success", amount: review.payNowMinor, currency: "NGN" },
        buyer._id,
      );
      assert.equal(conflictRes.completed, false);
      assert.equal(conflictRes.manualRefundRequired, false);
      assert.equal(conflictRes.refundState, "QUEUED");

      const workerResult = await require("../services/venueRefund.service").processVenueRefunds();
      const refundedAttempt = await RescheduleAttempt.findOne({ paymentReference: submitted.payment.reference }).lean();
      assert.equal(refundCalls, beforeRefunds + 1, `workerResult=${JSON.stringify(workerResult)} attempt=${JSON.stringify({ status: refundedAttempt?.status, settlementModel: refundedAttempt?.settlementModel, refund: refundedAttempt?.refund, paymentStatus: refundedAttempt?.paymentStatus })}`);
      assert.equal(refundedAttempt.paymentStatus, "REFUNDED");
      assert.equal(refundedAttempt.refund.state, "PROCESSED");
      assert.ok(await FinancialLedgerEntry.findOne({ idempotencyKey: `refund:VenueRescheduleCheckout:${refundedAttempt._id}` }).lean());
    });

    await t.test("3. Append-only ledger immutability + zero-variance trial balance + live Paystack variance reconciliation", async () => {
      await assert.rejects(
        async () => FinancialLedgerEntry.updateOne({}, { $set: { description: "tamper" } }).exec(),
        /append-only and immutable/i,
      );
      await assert.rejects(
        async () => FinancialLedgerEntry.deleteOne({}),
        /append-only and immutable/i,
      );

      const tb = await computeLedgerTrialBalance({ currency: "NGN" });
      assert.ok(tb.entryCount >= 7, `expected >= 7 real ledger entries, got ${tb.entryCount}`);
      assert.equal(tb.isBalanced, true);
      assert.equal(tb.varianceMinor, 0);

      // Balanced reconciliation against real DB obligations
      const okRecon = await runPaystackVarianceReconciliation({
        currency: "NGN",
        settlementSummary: {
          currencies: [{
            currency: "NGN",
            availableTransferBalance: 100000,
            processingSettlementTotal: 0,
            unsettledMerchantNet: 0,
            pendingRefundDeductions: 0,
          }],
        },
      });
      assert.equal(okRecon.status, "BALANCED");
      assert.equal(await OperationalAlert.countDocuments({}), 0);

      // Shortfall reconciliation creates a real OperationalAlert in MongoDB
      const badRecon = await runPaystackVarianceReconciliation({
        currency: "NGN",
        settlementSummary: {
          currencies: [{
            currency: "NGN",
            availableTransferBalance: 0,
            processingSettlementTotal: 0,
            unsettledMerchantNet: 0,
            pendingRefundDeductions: 0,
          }],
        },
      });
      assert.equal(badRecon.status, "VARIANCE_DETECTED");
      assert.ok(badRecon.alertId);
      assert.equal(await OperationalAlert.countDocuments({ _id: badRecon.alertId }), 1);
    });

    await t.test("4. Revocation expires unpaid PENDING SPLIT checkouts; post-settlement reschedule creates native supplemental VenuePayout", async () => {
      const { expirePendingSplitCheckouts } = require("../services/munasabaVerification.service");
      const { applyEscrowRescheduleTopUp, initiateVenuePayoutTransfer } = require("../services/venuePayout.service");

      // 4a. Unpaid PENDING SPLIT venue booking is immediately expired on revocation, while COMPLETED SPLIT is untouched
      const revVenueId = new mongoose.Types.ObjectId();
      const pendingDate = day(30);
      const paidDate = day(31);
      const pendingBookingId = new mongoose.Types.ObjectId();
      await EventCenter.collection.insertOne({
        _id: revVenueId,
        createdBy: organiser._id,
        venueName: "Revoke Test Hall",
        status: "LISTED",
        basePrice: { amount: 150, currency: "NGN", unit: "day" },
        munasabaVerification: { status: "VERIFIED", verifiedAt: new Date() },
        availability: {
          minDuration: 1,
          maxDuration: 10,
          unavailableDates: [{ date: pendingDate, type: "BOOKED", bookingId: String(pendingBookingId), pendingCheckout: true }],
          unavailableSlots: [],
        },
      });
      const pendingSplit = await EventCenterBooking.create({
        _id: pendingBookingId,
        buyer: buyer._id,
        organiser: organiser._id,
        eventCenter: revVenueId,
        bookingUnit: "day",
        duration: 1,
        selectedDates: [{ date: pendingDate }],
        totalPrice: { amount: 165, currency: "NGN" },
        subtotalPrice: { amount: 150, currency: "NGN" },
        platformFeeAmount: 15,
        organiserPayoutAmount: 150,
        bookingMode: "INSTANT",
        settlementModel: "SPLIT",
        checkoutSubaccount: "ACCT_e2e_split",
        paymentReference: `MNB_E2E_PEND_SPLIT_${Date.now()}`,
        paymentStatus: "PENDING",
        status: "ACTIVE",
        reservationExpiresAt: new Date(Date.now() + 25 * 60000),
        inventoryReserved: true,
      });
      const paidSplit = await EventCenterBooking.create({
        buyer: buyer._id,
        organiser: organiser._id,
        eventCenter: revVenueId,
        bookingUnit: "day",
        duration: 1,
        selectedDates: [{ date: paidDate }],
        totalPrice: { amount: 165, currency: "NGN" },
        subtotalPrice: { amount: 150, currency: "NGN" },
        platformFeeAmount: 15,
        organiserPayoutAmount: 150,
        bookingMode: "INSTANT",
        settlementModel: "SPLIT",
        checkoutSubaccount: "ACCT_e2e_split",
        paymentReference: `MNB_E2E_PAID_SPLIT_${Date.now()}`,
        paymentStatus: "COMPLETED",
        status: "ACTIVE",
      });

      const expResult = await expirePendingSplitCheckouts({
        listingType: "event-center",
        listingId: revVenueId,
        reason: "Munasaba Verified revoked in E2E",
      });
      assert.equal(expResult.venueBookingsExpired, 1);

      const pendingAfter = await EventCenterBooking.findById(pendingSplit._id).lean();
      assert.equal(pendingAfter.status, "CANCELLED");
      assert.equal(pendingAfter.paymentStatus, "FAILED");
      assert.equal(pendingAfter.inventoryReserved, false);

      const paidAfter = await EventCenterBooking.findById(paidSplit._id).lean();
      assert.equal(paidAfter.status, "ACTIVE");
      assert.equal(paidAfter.paymentStatus, "COMPLETED");

      const revVenueAfter = await EventCenter.findById(revVenueId).lean();
      assert.equal(revVenueAfter.availability.unavailableDates.length, 0);

      // 4b. Post-settlement escrow reschedule top-up creates a real supplemental VenuePayout without unique-index collision
      const suppBookingId = new mongoose.Types.ObjectId();
      await EventCenterBooking.create({
        _id: suppBookingId,
        buyer: buyer._id,
        organiser: organiser._id,
        eventCenter: revVenueId,
        bookingUnit: "day",
        duration: 1,
        selectedDates: [{ date: day(35) }],
        totalPrice: { amount: 110, currency: "NGN" },
        subtotalPrice: { amount: 100, currency: "NGN" },
        platformFeeAmount: 10,
        organiserPayoutAmount: 100,
        bookingMode: "INSTANT",
        settlementModel: "ESCROW",
        paymentReference: `MNB_E2E_SUPP_BASE_${Date.now()}`,
        paymentStatus: "COMPLETED",
        status: "CONFIRMED",
      });
      const basePayout = await VenuePayout.create({
        booking: suppBookingId,
        organiser: organiser._id,
        payoutSequence: 0,
        isSupplemental: false,
        reference: `venue-${suppBookingId}`,
        amountMinor: 10000,
        currency: "NGN",
        destination: organiser.bankDetails,
        status: "SUCCESS",
        checkedInAt: new Date(),
        settledAt: new Date(),
      });
      const suppAttemptId = new mongoose.Types.ObjectId();
      const suppRes = await applyEscrowRescheduleTopUp({
        booking: {
          _id: suppBookingId,
          organiser: organiser._id,
          bookingUnit: "day",
          selectedDates: [{ date: day(35) }],
          totalPrice: { amount: 110, currency: "NGN" },
        },
        attempt: {
          _id: suppAttemptId,
          paymentReference: `MNS-RS-SUPP-${Date.now()}`,
          settlementModel: "ESCROW",
          totalPrice: { amount: 110, currency: "NGN" },
          platformFeeAmount: 10,
          review: { additionalFeeMinor: 1000 },
          payoutDestination: organiser.bankDetails,
        },
      });
      assert.equal(suppRes.action, "CREATED_SUPPLEMENTAL");
      assert.equal(suppRes.payout.isSupplemental, true);
      assert.equal(suppRes.payout.payoutSequence, 1);
      assert.equal(suppRes.payout.status, "READY");
      assert.equal(suppRes.payout.amountMinor, 10000);

      const baseAfter = await VenuePayout.findById(basePayout._id).lean();
      assert.equal(baseAfter.amountMinor, 10000);

      await initiateVenuePayoutTransfer(suppRes.payout._id, { actorId: staffCtx._id, gateway });
      assert.equal((await VenuePayout.findById(suppRes.payout._id).lean()).status, "SUCCESS");
      assert.ok(await FinancialLedgerEntry.findOne({ idempotencyKey: `payout:venue:${suppRes.payout._id}` }).lean());

      const finalTb = await computeLedgerTrialBalance({ currency: "NGN" });
      assert.equal(finalTb.isBalanced, true);
      assert.equal(finalTb.varianceMinor, 0);
    });
  } finally {
    mock.restoreAll();
    await mongoose.disconnect();
    if (db) await db.stop();
  }
});
