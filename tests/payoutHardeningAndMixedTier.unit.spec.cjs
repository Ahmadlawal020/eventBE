process.env.QR_SIGNING_SECRET = "payout-hardening-unit-test-secret";
process.env.PAYSTACK_SECRET_KEY = "sk_test_payout_hardening";
process.env.PAYSTACK_SUPPORTED_CURRENCIES = "NGN";
process.env.CLOUDINARY_CLOUD_NAME = "demo-cloud";
process.env.CLOUDINARY_API_KEY = "123456";
process.env.CLOUDINARY_API_SECRET = "demo-secret";

const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const Event = require("../models/client/event.schema");
const EventCenter = require("../models/client/eventCenter.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const EventPayout = require("../models/client/eventPayout.schema");
const VenuePayout = require("../models/client/venuePayout.schema");
const VenueRescheduleCheckout = require("../models/client/venueRescheduleCheckout.schema");
const BookingOperations = require("../models/client/bookingOperations.schema");
const OperationalAlert = require("../models/client/operationalAlert.schema");
const IdentityVerification = require("../models/client/identityVerification.schema");
const User = require("../models/client/user.schema");
const EventSettings = require("../models/management/eventSettings.schema");
const EventCenterSettings = require("../models/management/eventCenterSettings.schema");
const EventRefund = require("../models/client/eventRefund.schema");
const EventCenterRefund = require("../models/client/eventCenterRefund.schema");
const ReferralPayout = require("../models/client/referralPayout.schema");
const AdminAuditLog = require("../models/management/adminAuditLog.schema");
const Notification = require("../models/client/notification.schema");
const FinanceSettings = require("../models/management/financeSettings.schema");
const UserEventTicket = require("../models/client/userEventTicket.schema");
const CoOrganiserInvitation = require("../models/client/coOrganiserInvitation.schema");

const {
  getEventPayoutReceiptAdmin,
} = require("../controllers/management/eventPayouts.controller");
const {
  updateVenuePayout,
} = require("../controllers/management/venuePayouts.controller");
const {
  decideVerification,
} = require("../controllers/management/munasabaVerification.controller");
const {
  reviewKyc,
} = require("../controllers/management/kyc.controller");
const {
  removeSubaccount,
  getFinanceStats,
} = require("../controllers/client/financeDashboard.controller");
const {
  confirmReviewBooking,
  applyEscrowRescheduleTopUp,
} = require("../services/venuePayout.service");
const {
  syncHoldingEventPayouts,
} = require("../services/eventPayout.service");
const {
  completePayment,
} = require("../services/checkoutSafety.service");
const {
  resolveEventCheckoutSettlement,
  resolveVenueCheckoutSettlement,
} = require("../services/settlementRouting.service");
const {
  organiserMeetsPublishingRequirements,
} = require("../services/eventSettings.service");
const clientVenueReschedule = require("../services/clientVenueReschedule.service");
const complianceSync = require("../services/listingComplianceSync.service");
const settlementReceipt = require("../services/management/settlementReceipt.service");
const paymentExceptions = require("../controllers/management/paymentExceptions.controller");
const adminAudit = require("../services/management/adminAudit.service");
const organiserFinanceCtx = require("../services/organiserFinanceContext.service");
const cloudinary = require("../utils/cloudinary");

afterEach(() => mock.restoreAll());

const oid1 = "507f1f77bcf86cd799439011";
const oid2 = "507f1f77bcf86cd799439012";
const oid3 = "507f1f77bcf86cd799439013";
const oid4 = "507f1f77bcf86cd799439014";
const oid5 = "507f1f77bcf86cd799439015";
const oid6 = "507f1f77bcf86cd799439016";
const organiserId = "507f1f77bcf86cd799439099";
const buyerId = "507f1f77bcf86cd799439088";
const staffId = "507f1f77bcf86cd799439077";
const futureDay1 = new Date(Date.now() + 86400000 * 10).toISOString().slice(0, 10);
const futureDay2 = new Date(Date.now() + 86400000 * 12).toISOString().slice(0, 10);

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
  headers: {},
  body: null,
  set(k, v) { this.headers[k] = v; return this; },
  status(c) { this.code = c; return this; },
  json(b) { this.body = b; return this; },
  send(b) { this.body = b; return this; },
});

const tx = () => mock.method(mongoose.connection, "transaction", (fn) => fn({ testSession: true }));

// ────────────────────────────────────────────────────────────────
// FIX #1: Admin event payout receipt URL returns signed URL
// ────────────────────────────────────────────────────────────────

test("Fix #1: getEventPayoutReceiptAdmin passes full receipt object and returns signed URL with no-store", async () => {
  const receiptObj = {
    publicId: "management-receipts/event-payouts/abc/receipt-1",
    format: "png",
    uploadedAt: new Date("2030-01-01T00:00:00Z"),
  };
  mock.method(EventPayout, "findById", () => chain({ _id: oid1, receipt: receiptObj }));
  mock.method(cloudinary.utils, "private_download_url", (publicId, format, opts) => {
    assert.equal(publicId, receiptObj.publicId);
    assert.equal(format, "png");
    assert.equal(opts.type, "authenticated");
    return `https://res.cloudinary.com/demo/signed/${publicId}.${format}`;
  });

  const res = mockRes();
  await getEventPayoutReceiptAdmin({ params: { id: oid1 } }, res);

  assert.equal(res.code, 200);
  assert.equal(res.headers["Cache-Control"], "no-store");
  assert.equal(res.body.success, true);
  assert.equal(
    res.body.data.url,
    "https://res.cloudinary.com/demo/signed/management-receipts/event-payouts/abc/receipt-1.png",
  );
  assert.equal(res.body.data.format, "png");
});

// ────────────────────────────────────────────────────────────────
// FIX #2: Escrow venue reschedule top-ups update/create VenuePayout or alert
// ────────────────────────────────────────────────────────────────

test("Fix #2a: clientVenueReschedule.complete credits ESCROW top-up to HOLDING VenuePayout and updates fallbackReleaseAt", async () => {
  tx();
  const attempt = {
    _id: oid3,
    booking: oid1,
    buyer: buyerId,
    organiser: organiserId,
    eventCenter: oid2,
    paymentReference: "MNS-RS-ESCROW-1",
    status: "ACTIVE",
    paymentStatus: "PENDING",
    settlementModel: "ESCROW",
    totalPrice: { amount: 11500, currency: "NGN" },
    platformFeeAmount: 1500,
    payoutDestination: { accountName: "Host", accountNumber: "0123456789", bankCode: "057" },
    reservationExpiresAt: new Date(Date.now() + 600000),
    originalCount: 0,
    ledgerRevision: 0,
    review: {
      dates: [{ date: futureDay2 }],
      newPriceMinor: 12650000,
      previousPriceMinor: 11500000,
      additionalFeeMinor: 150000,
      currency: "NGN",
      refundMinor: 0,
    },
    save: async function () { return this; },
  };
  const booking = {
    _id: oid1,
    buyer: buyerId,
    organiser: organiserId,
    eventCenter: oid2,
    status: "CONFIRMED",
    paymentStatus: "COMPLETED",
    settlementModel: "ESCROW",
    bookingUnit: "day",
    rescheduleCheckoutId: oid3,
    rescheduleCount: 0,
    selectedDates: [{ date: futureDay1, toObject() { return this; } }],
    totalPrice: { amount: 115000, currency: "NGN" },
    save: async function () { return this; },
  };
  const venue = {
    _id: oid2,
    status: "LISTED",
    archivedAt: null,
    availability: { unavailableDates: [], unavailableSlots: [] },
    toObject() { return JSON.parse(JSON.stringify(this)); },
    save: async function () { return this; },
  };
  let savedPayout = false;
  const payout = {
    _id: oid4,
    booking: oid1,
    status: "HOLDING",
    checkedInAt: null,
    amountMinor: 10000000,
    currency: "NGN",
    fallbackReleaseAt: new Date("2030-01-01T00:00:00Z"),
    notes: "",
    save: async function () { savedPayout = true; return this; },
  };

  mock.method(VenueRescheduleCheckout, "findOne", () => chain(attempt));
  mock.method(EventCenterBooking, "findById", () => chain(booking));
  mock.method(EventCenter, "findById", () => chain(venue));
  mock.method(BookingOperations, "findById", () => chain(null));
  mock.method(BookingOperations, "updateOne", async () => ({ modifiedCount: 1 }));
  mock.method(EventCenterSettings, "getSingleton", async () => ({
    escrow: { releaseAfterCheckInHours: 12, noShowFallbackHours: 24 },
  }));
  mock.method(VenuePayout, "findOne", () => chain(payout));
  mock.method(require("../services/venueBookingEvents.service"), "recordVenueEvent", async () => {});

  const result = await clientVenueReschedule.complete("MNS-RS-ESCROW-1", {
    status: "success",
    reference: "MNS-RS-ESCROW-1",
    amount: 1150000,
    currency: "NGN",
    paid_at: new Date().toISOString(),
  });

  assert.equal(result.completed, true);
  assert.equal(savedPayout, true);
  // +10,000 NGN net (11,500 gross - 1,500 fee = 1,000,000 minor)
  assert.equal(payout.amountMinor, 11000000);
  assert.match(payout.notes, /MNS-RS-ESCROW-1/);
  assert.ok(payout.fallbackReleaseAt.getTime() > new Date(`${futureDay2}T00:00:00Z`).getTime());
});

test("Fix #2b: applyEscrowRescheduleTopUp creates HOLDING VenuePayout when original booking was SPLIT before revocation", async () => {
  mock.method(EventCenterSettings, "getSingleton", async () => ({
    escrow: { releaseAfterCheckInHours: 12, noShowFallbackHours: 24 },
  }));
  mock.method(VenuePayout, "findOne", () => chain(null));
  const createdDocs = [];
  mock.method(VenuePayout, "create", async (docs) => {
    createdDocs.push(...docs);
    return docs;
  });

  const outcome = await applyEscrowRescheduleTopUp({
    booking: {
      _id: oid1,
      organiser: organiserId,
      bookingUnit: "day",
      selectedDates: [{ date: futureDay2 }],
      totalPrice: { amount: 115000, currency: "NGN" },
      settlementModel: "SPLIT",
    },
    attempt: {
      paymentReference: "MNS-RS-POST-REVOKE",
      settlementModel: "ESCROW",
      totalPrice: { amount: 23000, currency: "NGN" },
      platformFeeAmount: 3000,
      review: { additionalFeeMinor: 300000 },
      payoutDestination: { accountName: "Host", accountNumber: "0123456789", bankCode: "057" },
    },
  });

  assert.equal(outcome.action, "CREATED");
  assert.equal(createdDocs.length, 1);
  assert.equal(createdDocs[0].status, "HOLDING");
  assert.equal(createdDocs[0].amountMinor, 2000000);
  assert.equal(createdDocs[0].reference, `venue-${oid1}`);
});

test("Fix #2c: applyEscrowRescheduleTopUp records OperationalAlert on post-settlement SUCCESS payout", async () => {
  mock.method(EventCenterSettings, "getSingleton", async () => ({
    escrow: { releaseAfterCheckInHours: 12, noShowFallbackHours: 24 },
  }));
  const payout = {
    _id: oid4,
    booking: oid1,
    status: "SUCCESS",
    amountMinor: 10000000,
    currency: "NGN",
    notes: "",
    save: async function () { return this; },
  };
  mock.method(VenuePayout, "findOne", () => chain(payout));
  const alerts = [];
  mock.method(OperationalAlert, "create", async (doc) => {
    alerts.push(doc);
    return doc;
  });

  const outcome = await applyEscrowRescheduleTopUp({
    booking: {
      _id: oid1,
      organiser: organiserId,
      bookingUnit: "day",
      selectedDates: [{ date: futureDay2 }],
      totalPrice: { amount: 115000, currency: "NGN" },
    },
    attempt: {
      paymentReference: "MNS-RS-LATE",
      settlementModel: "ESCROW",
      totalPrice: { amount: 11500, currency: "NGN" },
      platformFeeAmount: 1500,
      review: { additionalFeeMinor: 150000 },
    },
  });

  assert.equal(outcome.action, "ALERTED_POST_SETTLEMENT");
  assert.equal(payout.amountMinor, 10000000); // untouched after settlement
  assert.match(payout.notes, /manual treasury reconciliation/i);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].signature, "escrow-reschedule-post-settlement:MNS-RS-LATE");
});

test("Fix #2d: applyEscrowRescheduleTopUp creates native supplemental VenuePayout on post-settlement SUCCESS payout when bank details exist", async () => {
  mock.method(EventCenterSettings, "getSingleton", async () => ({
    escrow: { releaseAfterCheckInHours: 12, noShowFallbackHours: 24 },
  }));
  const basePayout = {
    _id: oid4,
    booking: oid1,
    payoutSequence: 0,
    status: "SUCCESS",
    checkedInAt: new Date("2030-01-01T10:00:00Z"),
    amountMinor: 10000000,
    currency: "NGN",
    destination: { accountName: "Host", accountNumber: "0123456789", bankCode: "057" },
    notes: "",
    save: async function () { return this; },
  };
  const createdSuppDocs = [];
  mock.method(VenuePayout, "findOne", () => chain(basePayout));
  mock.method(VenuePayout, "create", async (docs) => {
    createdSuppDocs.push(...docs);
    return docs.map((d) => ({ _id: new mongoose.Types.ObjectId(), ...d }));
  });

  const outcome = await applyEscrowRescheduleTopUp({
    booking: {
      _id: oid1,
      organiser: organiserId,
      bookingUnit: "day",
      selectedDates: [{ date: futureDay2 }],
      totalPrice: { amount: 115000, currency: "NGN" },
    },
    attempt: {
      _id: oid3,
      paymentReference: "MNS-RS-SUPP",
      settlementModel: "ESCROW",
      totalPrice: { amount: 11500, currency: "NGN" },
      platformFeeAmount: 1500,
      review: { additionalFeeMinor: 150000 },
      payoutDestination: { accountName: "Host", accountNumber: "0123456789", bankCode: "057" },
    },
  });

  assert.equal(outcome.action, "CREATED_SUPPLEMENTAL");
  assert.equal(basePayout.amountMinor, 10000000);
  assert.match(basePayout.notes, /supplemental payout/i);
  assert.equal(createdSuppDocs.length, 1);
  assert.equal(createdSuppDocs[0].isSupplemental, true);
  assert.equal(createdSuppDocs[0].payoutSequence, 1);
  assert.equal(createdSuppDocs[0].status, "READY");
  assert.equal(createdSuppDocs[0].amountMinor, 1000000);
  assert.equal(createdSuppDocs[0].reference, `venue-${oid1}-rs-${String(oid3).slice(-8)}`);
});

// ────────────────────────────────────────────────────────────────
// FIX #3: Instant-Escrow venue conflict stages escrow refund
// ────────────────────────────────────────────────────────────────

test("Fix #3: completePayment stages PENDING_APPROVAL refund for Instant ESCROW conflicts but leaves SPLIT manual", async () => {
  tx();
  const makeBooking = (overrides) => ({
    _id: oid1,
    buyer: buyerId,
    organiser: organiserId,
    eventCenter: oid2,
    bookingMode: "INSTANT",
    bookingUnit: "day",
    status: "ACTIVE",
    paymentStatus: "PENDING",
    paymentReference: "MNS-INSTANT-CONFLICT",
    totalPrice: { amount: 11500, currency: "NGN" },
    selectedDates: [{ date: futureDay1 }],
    reservationExpiresAt: new Date(Date.now() + 600000),
    save: async function () { return this; },
    ...overrides,
  });

  const recordedEvents = [];
  mock.method(require("../services/venueBookingEvents.service"), "recordVenueEvent", async (_b, _a, _u, _s, meta) => {
    recordedEvents.push(meta);
  });
  mock.method(EventCenter, "findById", () =>
    chain({
      _id: oid2,
      status: "LISTED",
      availability: { unavailableDates: [{ date: futureDay1, bookingId: "other-booking" }] },
    }),
  );
  mock.method(EventCenter, "updateOne", async () => ({ modifiedCount: 1 }));

  const escrowBooking = makeBooking({ settlementModel: "ESCROW" });
  mock.method(EventCenterBooking, "findOne", () => chain(escrowBooking));
  const escrowRes = await completePayment(
    "MNS-INSTANT-CONFLICT",
    { reference: "MNS-INSTANT-CONFLICT", status: "success", amount: 1150000, currency: "NGN" },
    { kind: "EVENT_CENTER" },
  );
  assert.equal(escrowRes.conflict, true);
  assert.equal(escrowBooking.refund?.state, "PENDING_APPROVAL");
  assert.equal(escrowBooking.refund?.amountMinor, 1150000);
  assert.match(recordedEvents[0].reason, /escrow refund/i);

  mock.restoreAll();
  tx();
  const splitEvents = [];
  mock.method(require("../services/venueBookingEvents.service"), "recordVenueEvent", async (_b, _a, _u, _s, meta) => {
    splitEvents.push(meta);
  });
  mock.method(EventCenter, "findById", () =>
    chain({
      _id: oid2,
      status: "LISTED",
      availability: { unavailableDates: [{ date: futureDay1, bookingId: "other-booking" }] },
    }),
  );
  mock.method(EventCenter, "updateOne", async () => ({ modifiedCount: 1 }));
  const splitBooking = makeBooking({ settlementModel: "SPLIT", checkoutSubaccount: "ACCT_SPLIT" });
  mock.method(EventCenterBooking, "findOne", () => chain(splitBooking));
  const splitRes = await completePayment(
    "MNS-INSTANT-CONFLICT",
    { reference: "MNS-INSTANT-CONFLICT", status: "success", amount: 1150000, currency: "NGN" },
    { kind: "EVENT_CENTER" },
  );
  assert.equal(splitRes.conflict, true);
  assert.equal(splitBooking.refund, undefined);
  assert.match(splitEvents[0].reason, /manual refund/i);
});

// ────────────────────────────────────────────────────────────────
// FIX #4: Revocation check-in hold + compliance sync
// ────────────────────────────────────────────────────────────────

test("Fix #4a: confirmReviewBooking holds payout when venue verification was REVOKED after booking payment", async () => {
  tx();
  const booking = {
    _id: oid1,
    buyer: buyerId,
    organiser: organiserId,
    eventCenter: oid2,
    status: "PENDING_REVIEW",
    paymentStatus: "COMPLETED",
    bookingUnit: "day",
    bookingMode: "REVIEW",
    verificationTierSnapshot: "MUNASABA_VERIFIED",
    selectedDates: [{ date: futureDay1 }],
    totalPrice: { amount: 11500, currency: "NGN" },
    organiserPayoutAmount: 10000,
    reviewDeadline: new Date(Date.now() + 3600000),
    payoutDestination: { accountName: "Host", accountNumber: "0123456789", bankCode: "057" },
    save: async function () { return this; },
  };
  mock.method(EventCenterSettings, "getSingleton", async () => ({
    escrow: { releaseAfterCheckInHours: 12, noShowFallbackHours: 24 },
  }));
  mock.method(EventCenterBooking, "findById", () => chain(booking));
  mock.method(EventCenter, "findById", () =>
    chain({
      _id: oid2,
      munasabaVerification: { status: "REVOKED" },
      availability: { unavailableDates: [{ date: futureDay1, bookingId: oid1 }] },
    }),
  );
  mock.method(require("../services/venueBookingEvents.service"), "recordVenueEvent", async () => {});
  const created = [];
  mock.method(VenuePayout, "create", async (docs) => { created.push(...docs); return docs; });

  await confirmReviewBooking(oid1, organiserId);
  assert.equal(created.length, 1);
  assert.equal(created[0].status, "HOLDING");
  assert.equal(created[0].holdReason, "AWAITING_CHECKIN");
});

const geoService = require("../services/management/geography.service");

test("Fix #4b: decideVerification REVOKE triggers syncUserListingsCompliance", async () => {
  mock.method(geoService, "recordFilter", async () => ({}));
  mock.method(EventCenter, "findOne", () =>
    chain({
      _id: oid2,
      venueName: "Grand Hall",
      createdBy: organiserId,
      munasabaVerification: { status: "VERIFIED" },
    }),
  );
  mock.method(EventCenter, "findByIdAndUpdate", () =>
    chain({ munasabaVerification: { status: "REVOKED" } }),
  );
  mock.method(AdminAuditLog, "create", async () => ({}));
  mock.method(require("../services/notification"), "dispatchNotification", async () => {});
  const syncCalls = [];
  mock.method(complianceSync, "syncUserListingsCompliance", async (uid, opts) => {
    syncCalls.push({ uid, opts });
  });

  const res = mockRes();
  await decideVerification(
    {
      params: { type: "event-center", id: oid2 },
      body: { decision: "REVOKE", reason: "Compliance review" },
      managementStaff: { _id: staffId, role: "SUPER_ADMIN" },
      query: {},
      headers: {},
    },
    res,
  );

  assert.equal(res.code, 200);
  assert.equal(syncCalls.length, 1);
  assert.equal(String(syncCalls[0].uid), organiserId);
});

// ────────────────────────────────────────────────────────────────
// FIX #5: VenuePayout RETRY allows ACTIVE booking & MARK_SETTLED blocks FROZEN
// ────────────────────────────────────────────────────────────────

test("Fix #5: updateVenuePayout RETRY accepts ACTIVE Instant-Escrow booking and MARK_SETTLED blocks FROZEN", async () => {
  mock.method(paymentExceptions, "allowed", () => true);
  mock.method(paymentExceptions, "allowedTreasury", () => true);
  mock.method(FinanceSettings, "getSingleton", async () => ({
    eventCenterPayouts: {
      autoProviderSettlementsEnabled: true,
      requireManualSettlementReceipt: false,
      refundDebtPolicy: "ALLOW",
    },
  }));
  mock.method(adminAudit, "recordAdminAction", async () => {});
  mock.method(EventRefund, "find", () => chain([]));
  mock.method(EventCenterRefund, "find", () => chain([]));

  const failedPayout = {
    _id: oid4,
    booking: oid1,
    organiser: organiserId,
    status: "FAILED",
    reference: "venue-old-ref",
    amountMinor: 1000000,
    currency: "NGN",
    providerStatus: "failed",
    lastError: "Temporary error",
    attemptHistory: [],
    save: async function () { return this; },
  };
  mock.method(VenuePayout, "findById", () => chain(failedPayout));
  mock.method(EventCenterBooking, "findById", () =>
    chain({ _id: oid1, status: "ACTIVE", paymentStatus: "COMPLETED" }),
  );
  mock.method(VenuePayout, "findOneAndUpdate", () => chain(null));

  const prevAuto = process.env.ENABLE_AUTO_PROVIDER_SETTLEMENTS;
  process.env.ENABLE_AUTO_PROVIDER_SETTLEMENTS = "true";
  try {
    const retryRes = mockRes();
    await updateVenuePayout(
      {
        params: { id: oid4 },
        body: { action: "RETRY" },
        managementStaff: { _id: staffId },
      },
      retryRes,
    );
    assert.equal(retryRes.code, 200);
    assert.equal(failedPayout.status, "READY");
  } finally {
    if (prevAuto === undefined) delete process.env.ENABLE_AUTO_PROVIDER_SETTLEMENTS;
    else process.env.ENABLE_AUTO_PROVIDER_SETTLEMENTS = prevAuto;
  }

  mock.restoreAll();
  mock.method(paymentExceptions, "allowed", () => true);
  mock.method(paymentExceptions, "allowedTreasury", () => true);
  mock.method(FinanceSettings, "getSingleton", async () => ({
    eventCenterPayouts: { requireManualSettlementReceipt: false, refundDebtPolicy: "ALLOW" },
  }));
  const frozenPayout = {
    _id: oid4,
    booking: oid1,
    organiser: organiserId,
    status: "FROZEN",
    amountMinor: 1000000,
    currency: "NGN",
  };
  mock.method(VenuePayout, "findById", () => chain(frozenPayout));

  const settleRes = mockRes();
  await updateVenuePayout(
    {
      params: { id: oid4 },
      body: { action: "MARK_SETTLED", settlementReference: "EXT-REF-12345" },
      managementStaff: { _id: staffId },
    },
    settleRes,
  );
  assert.equal(settleRes.code, 409);
  assert.match(settleRes.body.message, /FROZEN/i);
});

// ────────────────────────────────────────────────────────────────
// FIX #6: FROZEN EventPayout keeps syncing new ESCROW bookings
// ────────────────────────────────────────────────────────────────

test("Fix #6: syncHoldingEventPayouts updates amountMinor and bookingIds on FROZEN non-cancelled EventPayout", async () => {
  const futureEnd = new Date(Date.now() + 86400000 * 5);
  mock.method(EventSettings, "getSingleton", async () => ({
    escrow: { releaseDelayHours: 24 },
  }));
  mock.method(EventBooking, "find", () =>
    chain([
      {
        _id: oid1,
        eventId: oid2,
        occurrence: 0,
        currency: "NGN",
        totalAmount: 11500,
        platformFeeAmount: 1500,
        organiserPayoutAmount: 10000,
        payoutDestination: { accountName: "Host", accountNumber: "0123456789", bankCode: "057" },
      },
      {
        _id: oid3,
        eventId: oid2,
        occurrence: 0,
        currency: "NGN",
        totalAmount: 23000,
        platformFeeAmount: 3000,
        organiserPayoutAmount: 20000,
        payoutDestination: { accountName: "Host", accountNumber: "0123456789", bankCode: "057" },
      },
    ]),
  );
  mock.method(UserEventTicket, "find", () => chain([]));
  mock.method(Event, "findById", () =>
    chain({
      _id: oid2,
      createdBy: organiserId,
      status: "LISTED",
      occurrence: 0,
      schedule: { to: futureEnd },
    }),
  );
  mock.method(EventPayout, "findOne", () =>
    chain({
      _id: oid4,
      event: oid2,
      occurrence: 0,
      currency: "NGN",
      status: "FROZEN",
      freezeReason: "Auto-frozen by Paystack dispute 42",
      amountMinor: 10000,
      bookingIds: [oid1],
    }),
  );
  const updates = [];
  mock.method(EventPayout, "updateOne", async (filter, update) => {
    updates.push({ filter, update });
    return { modifiedCount: 1 };
  });
  mock.method(EventPayout, "find", () => chain([]));

  const res = await syncHoldingEventPayouts();
  assert.equal(res.synced, 1);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].filter.status, "FROZEN");
  assert.equal(updates[0].update.$set.amountMinor, 30000);
  assert.equal(updates[0].update.$set.bookingCount, 2);
  assert.equal(updates[0].update.$set.status, undefined); // never alters FROZEN status
  assert.equal(updates[0].update.$set.freezeReason, undefined);
});

// ────────────────────────────────────────────────────────────────
// FIX #7: KYC rejection revocation, removeSubaccount guard, dashboard tally
// ────────────────────────────────────────────────────────────────

test("Fix #7a: reviewKyc REJECTED revokes munasabaVerification on organiser events and event centers", async () => {
  const kycId = oid5;
  mock.method(IdentityVerification, "findById", async () => ({
    _id: new mongoose.Types.ObjectId(kycId),
    userId: new mongoose.Types.ObjectId(organiserId),
    status: "pending",
    submittedIdentity: { firstName: "Ada", surname: "Obi", dob: null },
    async save() { return this; },
  }));
  mock.method(User, "findByIdAndUpdate", async () => ({}));
  mock.method(User, "findById", () => chain({ _id: organiserId, isIdentityVerified: false }));
  const evUpdates = [];
  const venueUpdates = [];
  mock.method(Event, "updateMany", async (filter, update) => {
    evUpdates.push({ filter, update });
    return { modifiedCount: 2 };
  });
  mock.method(EventCenter, "updateMany", async (filter, update) => {
    venueUpdates.push({ filter, update });
    return { modifiedCount: 1 };
  });
  mock.method(Event, "find", () => chain([]));
  mock.method(EventCenter, "find", () => chain([]));
  mock.method(EventCenterSettings, "getSingleton", async () => ({
    publishing: { autoPublishVerifiedOwners: false },
  }));
  mock.method(AdminAuditLog, "create", async () => ({}));
  mock.method(Notification, "create", async () => ({ async save() { return this; } }));

  const res = mockRes();
  await reviewKyc(
    {
      params: { id: kycId },
      body: { status: "REJECTED", rejectionReason: "Expired ID document" },
      user: { id: staffId },
      headers: {},
    },
    res,
    (err) => { throw err; },
  );

  assert.equal(res.code, 200);
  assert.equal(evUpdates.length, 1);
  assert.equal(evUpdates[0].filter["munasabaVerification.status"], "VERIFIED");
  assert.equal(evUpdates[0].update.$set["munasabaVerification.status"], "REVOKED");
  assert.equal(evUpdates[0].update.$set["munasabaVerification.revocationReason"], "Expired ID document");
  assert.equal(venueUpdates.length, 1);
  assert.equal(venueUpdates[0].filter["munasabaVerification.status"], "VERIFIED");
  assert.equal(venueUpdates[0].update.$set["munasabaVerification.status"], "REVOKED");
});

test("Fix #7b: removeSubaccount blocks removal while an EventBooking checkout is in flight", async () => {
  mock.method(User, "findById", () =>
    chain({
      _id: organiserId,
      authProvider: "google",
      vendorAccountCode: "ACCT_ACTIVE",
      bankDetails: { accountNumber: "0123456789", bankCode: "057" },
    }),
  );
  mock.method(EventCenterBooking, "exists", async () => false);
  mock.method(Event, "find", () => chain([{ _id: oid1 }]));
  mock.method(EventBooking, "exists", async () => ({ _id: oid2 }));
  mock.method(ReferralPayout, "exists", async () => false);

  const res = mockRes();
  await removeSubaccount({ user: { id: organiserId }, body: {} }, res);
  assert.equal(res.code, 409);
  assert.match(res.body.message, /ticket checkout/i);
});

test("Fix #7c: getFinanceStats counts FAILED and NEEDS_ATTENTION escrow payouts in totalInEscrow, not directReceived", async () => {
  mock.method(User, "findById", () =>
    chain({
      _id: organiserId,
      vendorAccountCode: "ACCT_1",
      bankDetails: { accountNumber: "0123456789", bankCode: "057" },
    }),
  );
  mock.method(Event, "find", () =>
    chain([{ _id: oid1, title: "Standard Event", status: "LISTED", createdBy: organiserId }]),
  );
  mock.method(EventCenter, "find", () => chain([]));
  mock.method(CoOrganiserInvitation, "find", () => chain([]));
  mock.method(EventBooking, "find", () =>
    chain([
      {
        _id: oid3,
        eventId: oid1,
        occurrence: 0,
        currency: "NGN",
        settlementModel: "ESCROW",
        paymentStatus: "COMPLETED",
        status: "ACTIVE",
        totalAmount: 11500,
        subtotalAmount: 10000,
        platformFeeAmount: 1500,
        organiserFeeAmount: 0,
        organiserPayoutAmount: 10000,
        createdAt: new Date(),
      },
      {
        _id: oid5,
        eventId: oid1,
        occurrence: 0,
        currency: "NGN",
        settlementModel: "ESCROW",
        paymentStatus: "COMPLETED",
        status: "ACTIVE",
        totalAmount: 23000,
        subtotalAmount: 20000,
        platformFeeAmount: 3000,
        organiserFeeAmount: 0,
        organiserPayoutAmount: 20000,
        createdAt: new Date(),
      },
    ]),
  );
  mock.method(EventCenterBooking, "find", () => chain([]));
  mock.method(EventRefund, "find", () => chain([]));
  mock.method(EventCenterRefund, "find", () => chain([]));
  mock.method(VenuePayout, "find", () => chain([]));
  mock.method(BookingOperations, "find", () => chain([]));
  mock.method(EventPayout, "find", () =>
    chain([
      {
        _id: oid2,
        event: { _id: oid1, title: "Standard Event" },
        status: "FAILED",
        amountMinor: 10000, // ₦100
        currency: "NGN",
        bookingIds: [oid3],
      },
      {
        _id: oid4,
        event: { _id: oid1, title: "Standard Event" },
        status: "NEEDS_ATTENTION",
        amountMinor: 20000, // ₦200
        currency: "NGN",
        bookingIds: [oid5],
      },
    ]),
  );

  const res = mockRes();
  await getFinanceStats({ user: { id: organiserId } }, res);
  assert.equal(res.code, 200);
  assert.equal(res.body.data.balance.totalInEscrow, 300);
  assert.equal(res.body.data.balance.pendingPayouts, 300);
  assert.equal(res.body.data.balance.directReceived, 0);
  assert.equal(res.body.data.balance.readyForRelease, 300);
});

// ────────────────────────────────────────────────────────────────
// MIXED-TIER MULTI-LISTING ISOLATION
// (2 Munasaba Verified events + 2 Standard KYC events + 2 venues)
// ────────────────────────────────────────────────────────────────

test("Mixed-tier isolation: one organiser with Verified and Standard KYC listings keeps routing, payouts, publishing, and revocation strictly isolated", async () => {
  const organiser = {
    _id: organiserId,
    isIdentityVerified: true,
    vendorAccountCode: "ACCT_MIXED_SPLIT",
    bankDetails: { accountName: "Mixed Host", accountNumber: "0123456789", bankCode: "057" },
  };
  const verifiedEv1 = { _id: oid1, createdBy: organiserId, occurrence: 0, status: "LISTED", schedule: { to: new Date(Date.now() + 86400000 * 5) }, munasabaVerification: { status: "VERIFIED", verifiedOccurrence: 0 } };
  const verifiedEv2 = { _id: oid2, createdBy: organiserId, occurrence: 0, status: "LISTED", schedule: { to: new Date(Date.now() + 86400000 * 6) }, munasabaVerification: { status: "VERIFIED", verifiedOccurrence: 0 } };
  const kycEv1 = { _id: oid3, createdBy: organiserId, occurrence: 0, status: "LISTED", schedule: { to: new Date(Date.now() + 86400000 * 7) }, munasabaVerification: { status: "NONE" } };
  const kycEv2 = { _id: oid4, createdBy: organiserId, occurrence: 0, status: "LISTED", schedule: { to: new Date(Date.now() + 86400000 * 8) }, munasabaVerification: { status: "NONE" } };
  const verifiedVenue = { _id: oid5, bookingSettings: "INSTANT", munasabaVerification: { status: "VERIFIED" } };
  const kycVenue = { _id: oid6, bookingSettings: "INSTANT", munasabaVerification: { status: "NONE" } };

  // 1. Per-event publishing readiness: removing bankDetails blocks ONLY Standard KYC events,
  //    removing subaccount blocks ONLY Munasaba Verified events.
  const subaccountOnly = { isIdentityVerified: true, vendorAccountCode: "ACCT_ONLY" };
  const bankOnly = { isIdentityVerified: true, bankDetails: organiser.bankDetails };
  assert.equal(organiserMeetsPublishingRequirements(subaccountOnly, verifiedEv1), true);
  assert.equal(organiserMeetsPublishingRequirements(subaccountOnly, kycEv1), false);
  assert.equal(organiserMeetsPublishingRequirements(bankOnly, verifiedEv1), false);
  assert.equal(organiserMeetsPublishingRequirements(bankOnly, kycEv1), true);

  // 2. Checkout routing separates every listing independently
  const rV1 = resolveEventCheckoutSettlement({ event: verifiedEv1, organiser, amountMinor: 500000, currency: "NGN" });
  const rV2 = resolveEventCheckoutSettlement({ event: verifiedEv2, organiser, amountMinor: 500000, currency: "NGN" });
  const rK1 = resolveEventCheckoutSettlement({ event: kycEv1, organiser, amountMinor: 500000, currency: "NGN" });
  const rK2 = resolveEventCheckoutSettlement({ event: kycEv2, organiser, amountMinor: 500000, currency: "NGN" });
  assert.equal(rV1.settlementModel, "SPLIT");
  assert.equal(rV2.settlementModel, "SPLIT");
  assert.equal(rV1.checkoutSubaccount, "ACCT_MIXED_SPLIT");
  assert.equal(rK1.settlementModel, "ESCROW");
  assert.equal(rK2.settlementModel, "ESCROW");
  assert.equal(rK1.checkoutSubaccount, undefined);
  assert.equal(resolveVenueCheckoutSettlement({ venue: verifiedVenue, owner: organiser, bookingMode: "INSTANT", currency: "NGN" }).settlementModel, "SPLIT");
  assert.equal(resolveVenueCheckoutSettlement({ venue: kycVenue, owner: organiser, bookingMode: "INSTANT", currency: "NGN" }).settlementModel, "ESCROW");

  // 3. Revoking ONLY verifiedEv1 reverts ONLY verifiedEv1 to ESCROW; verifiedEv2 stays SPLIT
  const revokedEv1 = { ...verifiedEv1, munasabaVerification: { status: "REVOKED" } };
  const rV1After = resolveEventCheckoutSettlement({ event: revokedEv1, organiser, amountMinor: 500000, currency: "NGN" });
  assert.equal(rV1After.settlementModel, "ESCROW");
  assert.equal(rV1After.verificationTierSnapshot, "STANDARD_KYC");
  assert.equal(resolveEventCheckoutSettlement({ event: verifiedEv2, organiser, amountMinor: 500000, currency: "NGN" }).settlementModel, "SPLIT");

  // 4. syncHoldingEventPayouts strictly queries ESCROW bookings and creates isolated EventPayout docs
  //    per (event, occurrence, currency) without pulling bookings from verifiedEv2 (SPLIT)
  mock.method(EventSettings, "getSingleton", async () => ({ escrow: { releaseDelayHours: 24 } }));
  const allBookingsInDb = [
    { _id: "b-v2-split", eventId: oid2, occurrence: 0, currency: "NGN", settlementModel: "SPLIT", totalAmount: 50000, platformFeeAmount: 5000, organiserPayoutAmount: 45000 },
    { _id: "b-v1-escrow", eventId: oid1, occurrence: 0, currency: "NGN", settlementModel: "ESCROW", totalAmount: 23000, platformFeeAmount: 3000, organiserPayoutAmount: 20000, payoutDestination: organiser.bankDetails },
    { _id: "b-k1-escrow", eventId: oid3, occurrence: 0, currency: "NGN", settlementModel: "ESCROW", totalAmount: 11500, platformFeeAmount: 1500, organiserPayoutAmount: 10000, payoutDestination: organiser.bankDetails },
    { _id: "b-k2-escrow", eventId: oid4, occurrence: 0, currency: "NGN", settlementModel: "ESCROW", totalAmount: 34500, platformFeeAmount: 4500, organiserPayoutAmount: 30000, payoutDestination: organiser.bankDetails },
  ];
  mock.method(EventBooking, "find", (filter) => {
    assert.equal(filter.settlementModel, "ESCROW");
    return chain(allBookingsInDb.filter((b) => b.settlementModel === "ESCROW"));
  });
  mock.method(UserEventTicket, "find", () => chain([]));
  const eventMap = new Map([[oid1, revokedEv1], [oid2, verifiedEv2], [oid3, kycEv1], [oid4, kycEv2]]);
  mock.method(Event, "findById", (id) => chain(eventMap.get(String(id))));
  mock.method(EventPayout, "findOne", () => chain(null));
  const createdPayouts = [];
  mock.method(EventPayout, "create", async (doc) => { createdPayouts.push(doc); return doc; });
  mock.method(EventPayout, "find", () => chain([]));

  const syncRes = await syncHoldingEventPayouts();
  assert.equal(syncRes.synced, 3);
  const byEvent = Object.fromEntries(createdPayouts.map((p) => [String(p.event), p]));
  assert.equal(byEvent[oid2], undefined); // Verified SPLIT event never gets an EventPayout
  assert.equal(byEvent[oid1].amountMinor, 20000); // Revoked event gets its own isolated ESCROW payout
  assert.equal(byEvent[oid3].amountMinor, 10000);
  assert.equal(byEvent[oid4].amountMinor, 30000);
  assert.deepEqual(byEvent[oid1].bookingIds, ["b-v1-escrow"]);
  assert.deepEqual(byEvent[oid3].bookingIds, ["b-k1-escrow"]);
  assert.deepEqual(byEvent[oid4].bookingIds, ["b-k2-escrow"]);
});
