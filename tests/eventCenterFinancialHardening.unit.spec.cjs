process.env.QR_SIGNING_SECRET = "event-center-financial-hardening-secret";
process.env.PAYSTACK_SECRET_KEY = "sk_test_ec_hardening";
process.env.PAYSTACK_SUPPORTED_CURRENCIES = "NGN";

const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const EventCenter = require("../models/client/eventCenter.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const VenuePayout = require("../models/client/venuePayout.schema");
const EventCenterRefund = require("../models/client/eventCenterRefund.schema");
const EventCenterRefundOutbox = require("../models/client/eventCenterRefundOutbox.schema");
const BookingOperations = require("../models/client/bookingOperations.schema");
const BookingHistory = require("../models/client/bookingHistory.schema");
const TicketTransferRequest = require("../models/client/ticketTransferRequest.schema");
const VenueRescheduleCheckout = require("../models/client/venueRescheduleCheckout.schema");
const User = require("../models/client/user.schema");
const FinanceSettings = require("../models/management/financeSettings.schema");
const EventCenterSettings = require("../models/management/eventCenterSettings.schema");
const PlatformFees = require("../models/management/platformFees.schema");
const AdminAuditLog = require("../models/management/adminAuditLog.schema");

const { resumeVenueCheckout } = require("../services/venueCheckoutAttempt.service");
const { respond: respondEventCheckout } = require("../services/eventCheckoutAttempt.service");
const { createTicket } = require("../controllers/client/eventCenterTicket.controller");
const venueLifecycle = require("../services/venueLifecycle.service");
const venueCancellation = require("../services/venueCancellation.service");
const { isVenueBookingEligibleForPayout } = require("../services/venuePayout.service");
const paymentExceptions = require("../controllers/management/paymentExceptions.controller");
const { venueFinanceSummary } = require("../services/venueFinanceSummary.service");
const { venueMoneyBreakdown } = require("../services/venueMoney.service");
const {
  initializeVenueEscrowRefund,
} = require("../controllers/management/escrowRefundBatches.controller");
const { invalidateFinanceSettingsCache } = require("../services/financeSettings.service");

afterEach(() => {
  mock.restoreAll();
  invalidateFinanceSettingsCache();
});

const oid1 = "507f1f77bcf86cd799439011";
const oid2 = "507f1f77bcf86cd799439012";
const oid3 = "507f1f77bcf86cd799439013";
const oid4 = "507f1f77bcf86cd799439014";
const hostId = "507f1f77bcf86cd799439099";
const buyerId = "507f1f77bcf86cd799439088";
const staffId = "507f1f77bcf86cd799439077";
const future1 = new Date(Date.now() + 86400000 * 14).toISOString().slice(0, 10);
const future2 = new Date(Date.now() + 86400000 * 16).toISOString().slice(0, 10);

const chain = (value) => ({
  select() { return this; },
  populate() { return this; },
  sort() { return this; },
  skip() { return this; },
  limit() { return this; },
  session() { return this; },
  lean: async () => value,
  then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); },
});

const mockRes = () => ({
  code: 200,
  body: null,
  status(c) { this.code = c; return this; },
  json(b) { this.body = b; return this; },
});

const tx = () => mock.method(mongoose.connection, "transaction", (fn) => fn({ testSession: true }));

test("SPLIT transactionCharge includes buyerGatewayFeeAmount only when splitFeeBearer is 'account' (venue & event)", async () => {
  let capturedVenueInit;
  const mockGateway = {
    initializePayment: async (args) => {
      capturedVenueInit = args;
      return { access_code: "AC_1", authorization_url: "https://paystack.test/1" };
    },
  };
  const venueBooking = {
    _id: oid1,
    eventCenter: oid2,
    organiser: hostId,
    buyer: buyerId,
    status: "ACTIVE",
    paymentStatus: "PENDING",
    bookingMode: "INSTANT",
    settlementModel: "SPLIT",
    checkoutSubaccount: "ACCT_SPLIT",
    checkoutSnapshotVersion: 1,
    paymentReference: "MNS-SPLIT-TEST",
    totalPrice: { amount: 11777, currency: "NGN" },
    subtotalPrice: { amount: 10000, currency: "NGN" },
    platformFeeAmount: 1500,
    buyerGatewayFeeAmount: 277,
    guestDetails: { email: "buyer@example.com" },
    reservationExpiresAt: new Date(Date.now() + 600000),
  };

  mock.method(EventCenterBooking, "findById", () => chain(venueBooking));
  mock.method(EventCenterBooking, "findOneAndUpdate", () => chain(venueBooking));
  mock.method(EventCenterBooking, "updateOne", async () => ({ modifiedCount: 1 }));
  mock.method(FinanceSettings, "getSingleton", async () => ({
    paystack: { transfersAndWebhooks: { splitFeeBearer: "account" } },
  }));

  await resumeVenueCheckout(oid1, mockGateway);
  assert.equal(capturedVenueInit.bearer, "account");
  assert.equal(capturedVenueInit.transactionCharge, 177700); // (1500 + 277) * 100

  invalidateFinanceSettingsCache();
  mock.method(FinanceSettings, "getSingleton", async () => ({
    paystack: { transfersAndWebhooks: { splitFeeBearer: "subaccount" } },
  }));
  await resumeVenueCheckout(oid1, mockGateway);
  assert.equal(capturedVenueInit.bearer, "subaccount");
  assert.equal(capturedVenueInit.transactionCharge, 150000); // platformFeeAmount * 100 only

  // Event checkout parity
  let capturedEventInit;
  const eventGateway = {
    initializePayment: async (args) => {
      capturedEventInit = args;
      return { access_code: "AC_EV", authorization_url: "https://paystack.test/ev" };
    },
  };
  mock.method(require("../services/payment"), "getPaymentGateway", () => eventGateway);
  const evBooking = {
    _id: oid3,
    eventId: oid4,
    buyer: buyerId,
    status: "ACTIVE",
    paymentStatus: "PENDING",
    settlementModel: "SPLIT",
    checkoutSubaccount: "ACCT_SPLIT",
    paymentReference: "MNB_SPLIT_1",
    totalAmount: 1177700,
    platformFeeAmount: 150000,
    buyerGatewayFeeAmount: 27700,
    currency: "NGN",
    guestDetails: { email: "buyer@example.com" },
    reservationExpiresAt: new Date(Date.now() + 600000),
    toObject() { return { ...this }; },
  };
  mock.method(EventBooking, "findById", () => chain(evBooking));
  mock.method(EventBooking, "findOneAndUpdate", () => chain(evBooking));
  mock.method(EventBooking, "updateOne", async () => ({ modifiedCount: 1 }));
  invalidateFinanceSettingsCache();
  mock.method(FinanceSettings, "getSingleton", async () => ({
    paystack: { transfersAndWebhooks: { splitFeeBearer: "account" } },
  }));
  await respondEventCheckout(oid3, mockRes());
  assert.equal(capturedEventInit.bearer, "account");
  assert.equal(capturedEventInit.transactionCharge, 177700);
});

test("createTicket sweeps an expired PENDING venue reservation instead of deadlocking with 202", async () => {
  const expiredAt = new Date(Date.now() - 60_000);
  const freshUpdatedAt = new Date("2030-01-01T00:00:00Z");
  const expiredDoc = {
    _id: oid3,
    paymentStatus: "PENDING",
    status: "ACTIVE",
    reservationExpiresAt: expiredAt,
    createdAt: new Date(Date.now() - 3600_000),
  };
  let sweptId = null;
  let resumedNewId = null;
  let reservedVersion = null;
  mock.method(require("../services/venueCheckout.service"), "expireVenueCheckout", async (id) => {
    sweptId = String(id);
    return true;
  });
  mock.method(require("../services/venueCheckoutAttempt.service"), "resumeVenueCheckout", async (id) => {
    resumedNewId = String(id);
    assert.notEqual(String(id), oid3);
    return { success: true, data: { checkoutPending: false, access_code: "AC_NEW" } };
  });
  mock.method(User, "findById", (id) =>
    chain(
      String(id) === buyerId
        ? { _id: buyerId, firstName: "Ada", surname: "Obi", email: "ada@example.com", phoneNumber: "0801" }
        : { _id: hostId, bankDetails: { accountName: "Host", accountNumber: "0123456789", bankCode: "057" } },
    ),
  );
  let findByIdCount = 0;
  mock.method(EventCenter, "findById", () => {
    findByIdCount += 1;
    if (findByIdCount === 1) {
      return chain({
        _id: oid2,
        createdBy: hostId,
        status: "LISTED",
        archivedAt: null,
        bookingSettings: "INSTANT",
        basePrice: { amount: 10000, currency: "NGN", unit: "day" },
        availability: {},
        updatedAt: new Date("2029-12-31T00:00:00Z"),
      });
    }
    return chain({ updatedAt: freshUpdatedAt });
  });
  mock.method(EventCenterBooking, "findOne", () => chain(expiredDoc));
  mock.method(EventCenterBooking, "find", () => chain([]));
  mock.method(EventCenterSettings, "getSingleton", async () => ({
    booking: { instantBookingEnabled: true, reviewBookingEnabled: true, maximumBookingWindowMonths: 12 },
    pricing: { feeCollectionMode: "PASS_TO_BUYER" },
  }));
  mock.method(PlatformFees, "findOneAndUpdate", async () => ({ eventCenterCommission: 15 }));
  mock.method(require("../services/venueCheckout.service"), "reserveVenueCheckout", async (_vid, ver, data) => {
    reservedVersion = ver;
    return { _id: oid4, ...data };
  });

  const res = mockRes();
  await createTicket(
    {
      user: { id: buyerId },
      body: { eventCenterId: oid2, bookingUnit: "day", selectedDates: [{ date: future1 }] },
    },
    res,
  );
  assert.equal(sweptId, oid3);
  assert.equal(reservedVersion.toISOString(), freshUpdatedAt.toISOString());
  assert.equal(resumedNewId, oid4);
  assert.equal(res.code, 201);
});

test("rescheduleVenueBooking syncs VenuePayout.fallbackReleaseAt and getVenueRemovalEligibility blocks HOLDING/FROZEN/FAILED payouts", async () => {
  tx();
  const booking = {
    _id: oid1,
    buyer: buyerId,
    organiser: hostId,
    eventCenter: oid2,
    status: "CONFIRMED",
    paymentStatus: "COMPLETED",
    settlementModel: "ESCROW",
    bookingUnit: "day",
    duration: 1,
    rescheduleCount: 0,
    selectedDates: [{ date: future1, toObject() { return { date: future1 }; } }],
    totalPrice: { amount: 11500, currency: "NGN" },
    subtotalPrice: { amount: 10000, currency: "NGN" },
    cancellationPolicy: { maxReschedules: 3 },
    guestDetails: { fullName: "Ada" },
    save: async function () { return this; },
  };
  const venue = {
    _id: oid2,
    createdBy: hostId,
    venueName: "Hall A",
    status: "LISTED",
    archivedAt: null,
    basePrice: { amount: 10000, currency: "NGN", unit: "day" },
    availability: { unavailableDates: [], unavailableSlots: [] },
    toObject() { return JSON.parse(JSON.stringify(this)); },
    save: async function () { return this; },
  };
  const payout = {
    _id: oid4,
    booking: oid1,
    status: "HOLDING",
    checkedInAt: null,
    fallbackReleaseAt: new Date("2028-01-01T00:00:00Z"),
    save: async function () { return this; },
  };

  mock.method(EventCenterBooking, "findById", () => chain(booking));
  mock.method(EventCenter, "findById", () => chain(venue));
  mock.method(EventCenterSettings, "getSingleton", async () => ({
    escrow: { releaseAfterCheckInHours: 12, noShowFallbackHours: 24 },
  }));
  mock.method(VenuePayout, "findOne", () => chain(payout));
  mock.method(require("../services/venueAccess.service"), "requireVenuePermission", async () => {});
  mock.method(require("../services/venueCalendarMutation.service"), "validateManualBookingWindow", async () => {});
  mock.method(require("../services/venueBookingEvents.service"), "recordVenueEvent", async () => {});
  mock.method(require("../services/eventCenterRefundNotifications.service"), "queueNotices", async () => {});

  await venueLifecycle.rescheduleVenueBooking(oid1, [{ date: future2 }], hostId);
  assert.ok(payout.fallbackReleaseAt.getTime() > new Date(`${future2}T00:00:00Z`).getTime());

  // Archival blocker includes HOLDING, FROZEN, FAILED
  let capturedFilter = null;
  mock.method(EventCenter, "findById", () => chain({ _id: oid2, createdBy: hostId, archivedAt: null, availability: {}, toObject() { return this; } }));
  mock.method(EventCenterBooking, "countDocuments", () => chain(0));
  mock.method(VenueRescheduleCheckout, "countDocuments", () => chain(0));
  mock.method(EventCenterRefund, "countDocuments", () => chain(0));
  mock.method(BookingOperations, "find", () => chain([]));
  mock.method(BookingHistory, "find", () => chain([]));
  mock.method(EventCenterBooking, "find", () => chain([{ _id: oid1 }]));
  mock.method(VenuePayout, "countDocuments", (filter) => {
    capturedFilter = filter;
    return chain(1);
  });
  mock.method(TicketTransferRequest, "countDocuments", () => chain(0));

  const elig = await venueLifecycle.getVenueRemovalEligibility(oid2, hostId);
  assert.equal(elig.canRemove, false);
  assert.ok(capturedFilter.status.$in.includes("HOLDING"));
  assert.ok(capturedFilter.status.$in.includes("FROZEN"));
  assert.ok(capturedFilter.status.$in.includes("FAILED"));
});

test("Guest cancellation with fee freezes exact retained VenuePayout, blocks active lease, waives fee cleanly, and validates retained payout eligibility", async () => {
  tx();
  const baseBooking = (pct, feeMode = "PASS_TO_BUYER", payoutMinor = 1000000, subtotal = 10000) => ({
    _id: oid1,
    buyer: buyerId,
    organiser: hostId,
    eventCenter: oid2,
    status: "CONFIRMED",
    paymentStatus: "COMPLETED",
    settlementModel: "ESCROW",
    bookingUnit: "day",
    feeMode,
    selectedDates: [{ date: future1 }],
    subtotalPrice: { amount: subtotal, currency: "NGN" },
    totalPrice: { amount: feeMode === "PASS_TO_BUYER" ? subtotal * 1.15 : subtotal, currency: "NGN" },
    organiserPayoutAmount: payoutMinor / 100,
    cancellationPolicy: { allowGuestCancellation: true, noticeHours: 24, refundDays: 7, cancellationFeePercentage: pct },
    save: async function () { return this; },
  });

  // 1) Active lease blocks cancellation
  const leasedPayout = { _id: oid4, status: "READY", amountMinor: 1000000, leaseUntil: new Date(Date.now() + 60000) };
  mock.method(EventCenterBooking, "findById", () => chain(baseBooking(25)));
  mock.method(VenuePayout, "findOne", () => chain(leasedPayout));
  await assert.rejects(
    () => venueCancellation.cancel(oid1, { actor: buyerId, guest: true }),
    { statusCode: 409 },
  );

  // 2) 25% fee on ₦10,000 PASS_TO_BUYER -> guest refund ₦7,500, retained payout frozen at ₦2,500
  mock.restoreAll();
  tx();
  const payout25 = { _id: oid4, status: "HOLDING", amountMinor: 1000000, save: async function () { return this; } };
  const booking25 = baseBooking(25, "PASS_TO_BUYER", 1000000, 10000);
  mock.method(EventCenterBooking, "findById", () => chain(booking25));
  mock.method(VenuePayout, "findOne", () => chain(payout25));
  mock.method(BookingOperations, "findById", () => chain(null));
  mock.method(EventCenter, "findById", () => chain({ _id: oid2, venueName: "Hall A", createdBy: hostId }));
  mock.method(EventCenter, "updateOne", async () => ({ modifiedCount: 1 }));
  mock.method(require("../services/recordAudit.service"), "resolveActorContext", async () => ({ actorRole: "GUEST", actorSnapshot: {} }));
  mock.method(require("../services/recordAudit.service"), "recordVenueActivity", async () => {});
  mock.method(BookingHistory, "create", async () => []);
  mock.method(EventCenterRefundOutbox, "bulkWrite", async () => ({}));

  await venueCancellation.cancel(oid1, { actor: buyerId, guest: true, reason: "Plans changed" });
  assert.equal(booking25.refund.amountMinor, 750000);
  assert.equal(payout25.status, "FROZEN");
  assert.equal(payout25.amountMinor, 250000);

  // 3) 25% fee on ₦10,000 ABSORB_BY_ORGANISER (organiserPayoutAmount = ₦8,500) -> guest refund ₦7,500, retained = ₦1,000
  mock.restoreAll();
  tx();
  const payoutAbsorb = { _id: oid4, status: "HOLDING", amountMinor: 850000, save: async function () { return this; } };
  const bookingAbsorb = baseBooking(25, "ABSORB_BY_ORGANISER", 850000, 10000);
  mock.method(EventCenterBooking, "findById", () => chain(bookingAbsorb));
  mock.method(VenuePayout, "findOne", () => chain(payoutAbsorb));
  mock.method(BookingOperations, "findById", () => chain(null));
  mock.method(EventCenter, "findById", () => chain({ _id: oid2, venueName: "Hall A", createdBy: hostId }));
  mock.method(EventCenter, "updateOne", async () => ({ modifiedCount: 1 }));
  mock.method(require("../services/recordAudit.service"), "resolveActorContext", async () => ({ actorRole: "GUEST", actorSnapshot: {} }));
  mock.method(require("../services/recordAudit.service"), "recordVenueActivity", async () => {});
  mock.method(BookingHistory, "create", async () => []);
  mock.method(EventCenterRefundOutbox, "bulkWrite", async () => ({}));

  await venueCancellation.cancel(oid1, { actor: buyerId, guest: true, reason: "Plans changed" });
  assert.equal(bookingAbsorb.refund.amountMinor, 750000);
  assert.equal(payoutAbsorb.status, "FROZEN");
  assert.equal(payoutAbsorb.amountMinor, 100000);

  // 4) 100% cancellation fee -> no refund staged, full organiserPayoutAmount frozen for review
  mock.restoreAll();
  tx();
  const payout100 = { _id: oid4, status: "HOLDING", amountMinor: 1000000, save: async function () { return this; } };
  const booking100 = baseBooking(100, "PASS_TO_BUYER", 1000000, 10000);
  mock.method(EventCenterBooking, "findById", () => chain(booking100));
  mock.method(VenuePayout, "findOne", () => chain(payout100));
  mock.method(BookingOperations, "findById", () => chain(null));
  mock.method(EventCenter, "findById", () => chain({ _id: oid2, venueName: "Hall A", createdBy: hostId }));
  mock.method(EventCenter, "updateOne", async () => ({ modifiedCount: 1 }));
  mock.method(require("../services/recordAudit.service"), "resolveActorContext", async () => ({ actorRole: "GUEST", actorSnapshot: {} }));
  mock.method(require("../services/recordAudit.service"), "recordVenueActivity", async () => {});
  mock.method(BookingHistory, "create", async () => []);
  mock.method(EventCenterRefundOutbox, "bulkWrite", async () => ({}));

  await venueCancellation.cancel(oid1, { actor: buyerId, guest: true, reason: "Last minute" });
  assert.equal(booking100.refund, undefined);
  assert.equal(payout100.status, "FROZEN");
  assert.equal(payout100.amountMinor, 1000000);

  // 5) isVenueBookingEligibleForPayout verifies conservation of money
  assert.equal(
    isVenueBookingEligibleForPayout(
      { status: "CANCELLED", paymentStatus: "REFUNDED", organiserPayoutAmount: 10000, refund: { state: "PROCESSED", amountMinor: 750000 } },
      { amountMinor: 250000 },
    ),
    true,
  );
  assert.equal(
    isVenueBookingEligibleForPayout(
      { status: "CANCELLED", paymentStatus: "REFUNDED", organiserPayoutAmount: 10000, refund: { state: "PROCESSED", amountMinor: 750000 } },
      { amountMinor: 300000 }, // exceeds retained ₦2,500
    ),
    false,
  );
  assert.equal(
    isVenueBookingEligibleForPayout(
      { status: "CANCELLED", paymentStatus: "COMPLETED", organiserPayoutAmount: 10000, refund: { state: "PENDING_APPROVAL", amountMinor: 750000 } },
      { amountMinor: 250000 }, // refund not yet processed
    ),
    false,
  );

  // 6) initializeVenueEscrowRefund fee waiver adjusts FROZEN VenuePayout down to conserve money
  mock.restoreAll();
  const frozenWaivePayout = { _id: oid4, status: "FROZEN", amountMinor: 1500, save: async function () { return this; } };
  mock.method(EventCenterBooking, "findById", () =>
    chain({
      _id: oid1,
      status: "CANCELLED",
      paymentStatus: "COMPLETED",
      settlementModel: "ESCROW",
      paymentReference: "MNS-WAIVE-1",
      subtotalPrice: { amount: 105, currency: "NGN" },
      totalPrice: { amount: 120, currency: "NGN" },
      refund: { state: "NEEDS_ATTENTION", amountMinor: 9000 },
    }),
  );
  mock.method(EventCenterRefund, "exists", async () => false);
  mock.method(FinanceSettings, "getSingleton", async () => ({
    eventCenterRefunds: {
      escrow: { allowFeeWaiverToMeetGatewayMinimum: true },
      gatewayMinimumMinorByCurrency: { NGN: 10000 },
    },
  }));
  mock.method(EventCenterBooking, "findOneAndUpdate", async () => ({ _id: oid1, refund: { state: "QUEUED", amountMinor: 10000 } }));
  mock.method(VenuePayout, "findOne", () => chain(frozenWaivePayout));
  mock.method(AdminAuditLog, "create", async () => ({}));

  const waiveRes = mockRes();
  await initializeVenueEscrowRefund(
    { params: { bookingId: oid1 }, body: { waiveFeeToMinimum: true }, managementStaff: { _id: staffId }, headers: {} },
    waiveRes,
  );
  assert.equal(waiveRes.code, 200);
  // Waived delta = 10000 - 9000 = 1000 minor -> frozen payout reduced from 1500 to 500
  assert.equal(frozenWaivePayout.amountMinor, 500);
});

test("paymentExceptions RETRY_PROVIDER_REFUND rejects SPLIT bookings and reads FinanceSettings auto toggle", async () => {
  tx();
  mock.method(EventBooking, "findOne", () => chain(null));
  mock.method(EventCenterBooking, "findOne", () =>
    chain({
      _id: oid1,
      status: "CANCELLED",
      settlementModel: "SPLIT",
      checkoutSubaccount: "ACCT_SPLIT",
      paymentStatus: "COMPLETED",
      paymentResolution: { owner: staffId },
      totalPrice: { amount: 10000, currency: "NGN" },
    }),
  );
  mock.method(FinanceSettings, "getSingleton", async () => ({
    eventCenterPayouts: { autoProviderSettlementsEnabled: true },
  }));

  const res = mockRes();
  await paymentExceptions.update(
    {
      params: { id: oid1 },
      body: { action: "RETRY_PROVIDER_REFUND" },
      user: { id: staffId, roles: ["finance_admin"] },
      managementStaff: { roles: ["finance_admin"] },
    },
    res,
  );
  assert.equal(res.code, 409);
  assert.match(res.body.message, /only escrow venue bookings/i);
});

test("venueFinanceSummary puts HOLDING in pendingPayouts and venueMoneyBreakdown credits retained cancellation fees", () => {
  const summary = venueFinanceSummary(
    [
      { currency: "NGN", status: "HOLDING", amountMinor: 500000 },
      { currency: "NGN", status: "FROZEN", amountMinor: 200000 },
      { currency: "NGN", status: "SUCCESS", amountMinor: 300000 },
    ],
    [],
  );
  assert.equal(summary[0].pendingPayouts, 5000);
  assert.equal(summary[0].payoutAttention, 2000);
  assert.equal(summary[0].confirmedPayouts, 3000);

  const breakdown = venueMoneyBreakdown(
    [
      {
        _id: oid1,
        bookingMode: "INSTANT",
        status: "CANCELLED",
        paymentStatus: "REFUNDED",
        totalPrice: { amount: 11500, currency: "NGN" },
        subtotalPrice: { amount: 10000, currency: "NGN" },
        organiserPayoutAmount: 10000,
        cancellation: { mode: "cancel" },
        refund: { state: "PROCESSED", amountMinor: 750000 },
      },
    ],
    [],
    [],
    [],
  );
  assert.equal(breakdown[0].instantBookingsReceived, 2500);
  assert.equal(breakdown[0].netOrganiserEarnings, 2500);
});
