process.env.NODE_ENV = "test";
const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const {
  applyCancellationFeeWithMinimumFloor,
  evaluatePaystackRefundEligibility,
  extractProviderErrorMessage,
} = require("../services/payment/refundLimits");
const VenueBooking = require("../models/client/eventCenterBooking.schema");
const Venue = require("../models/client/eventCenter.schema");
const VenuePayout = require("../models/client/venuePayout.schema");
const EventCenterRefund = require("../models/client/eventCenterRefund.schema");
const BookingOperations = require("../models/client/bookingOperations.schema");
const AdminAuditLog = require("../models/management/adminAuditLog.schema");
const Adapter = require("../services/payment/adapters/paystack.adapter");
const venueCancellation = require("../services/venueCancellation.service");
const { processVenueRefund } = require("../services/venueRefund.service");
const {
  initializeVenueEscrowRefund,
} = require("../controllers/management/escrowRefundBatches.controller");

afterEach(() => mock.restoreAll());

const chainQuery = (value) => ({
  session() { return this; },
  select() { return this; },
  populate() { return this; },
  sort() { return this; },
  skip() { return this; },
  limit() { return this; },
  lean: async () => value,
  exec: async () => value,
  then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
});

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

test("applyCancellationFeeWithMinimumFloor waives/reduces fee so non-zero NGN refunds stay >= ₦100", () => {
  // ₦100 subtotal with 10% fee -> raw ₦90 is below ₦100 minimum -> fee waived, refund ₦100
  const r1 = applyCancellationFeeWithMinimumFloor(10000, 10, { currency: "NGN" });
  assert.equal(r1.refundMinor, 10000);
  assert.equal(r1.cancellationFeeMinor, 0);
  assert.equal(r1.rawFeeMinor, 1000);
  assert.equal(r1.feeAdjustedForMinimum, true);

  // ₦120 subtotal with 25% fee -> raw ₦90 is below ₦100 minimum -> fee reduced to ₦20, refund ₦100
  const r2 = applyCancellationFeeWithMinimumFloor(12000, 25, { currency: "NGN" });
  assert.equal(r2.refundMinor, 10000);
  assert.equal(r2.cancellationFeeMinor, 2000);
  assert.equal(r2.feeAdjustedForMinimum, true);

  // ₦1,000 subtotal with 25% fee -> ₦750 is already >= ₦100 -> untouched
  const r3 = applyCancellationFeeWithMinimumFloor(100000, 25, { currency: "NGN" });
  assert.equal(r3.refundMinor, 75000);
  assert.equal(r3.cancellationFeeMinor, 25000);
  assert.equal(r3.feeAdjustedForMinimum, false);

  // 100% cancellation fee -> ₦0 refund (never forced back up to ₦100)
  const r4 = applyCancellationFeeWithMinimumFloor(10000, 100, { currency: "NGN" });
  assert.equal(r4.refundMinor, 0);
  assert.equal(r4.cancellationFeeMinor, 10000);
  assert.equal(r4.feeAdjustedForMinimum, false);

  // ₦50 subtotal with 10% fee -> capped at base ₦50 (still below minimum, flagged by eligibility)
  const r5 = applyCancellationFeeWithMinimumFloor(5000, 10, { currency: "NGN" });
  assert.equal(r5.refundMinor, 5000);
  assert.equal(r5.cancellationFeeMinor, 0);
  assert.equal(r5.feeAdjustedForMinimum, true);
});

test("evaluatePaystackRefundEligibility flags below-minimum refunds and offers fee waiver only when subtotal covers minimum", () => {
  const waivable = evaluatePaystackRefundEligibility({
    amountMinor: 9000,
    currency: "NGN",
    subtotalMinor: 10000,
    totalPaidMinor: 11676,
    settlementModel: "ESCROW",
    refundState: "NEEDS_ATTENTION",
  });
  assert.equal(waivable.belowMinimum, true);
  assert.equal(waivable.canInitialize, true);
  assert.equal(waivable.eligibleForPaystackRefund, false);
  assert.equal(waivable.canWaiveFeeToMinimum, true);
  assert.equal(waivable.waivedTargetMinor, 10000);

  const nonWaivable = evaluatePaystackRefundEligibility({
    amountMinor: 5000,
    currency: "NGN",
    subtotalMinor: 5000,
    totalPaidMinor: 5800,
    settlementModel: "ESCROW",
    refundState: "PENDING_APPROVAL",
  });
  assert.equal(nonWaivable.belowMinimum, true);
  assert.equal(nonWaivable.canWaiveFeeToMinimum, false);
  assert.equal(nonWaivable.waivedTargetMinor, null);

  const retryOnly = evaluatePaystackRefundEligibility({
    amountMinor: 50000,
    currency: "NGN",
    subtotalMinor: 50000,
    totalPaidMinor: 57500,
    settlementModel: "ESCROW",
    refundState: "NEEDS_ATTENTION",
    providerId: "123456",
  });
  assert.equal(retryOnly.canInitialize, false);
  assert.equal(retryOnly.canRetryWithCustomerDetails, true);
});

test("extractProviderErrorMessage preserves Paystack response status and message", () => {
  const msg = extractProviderErrorMessage({
    response: { status: 400, data: { message: "Amount cannot be less than NGN 100" } },
  });
  assert.equal(msg, "Paystack 400: Amount cannot be less than NGN 100");
  assert.equal(
    extractProviderErrorMessage({ code: "ECONNRESET" }),
    "Provider reconciliation unavailable: ECONNRESET",
  );
});

test("venueCancellation preview and cancel waive small fee to ₦100 and stage PENDING_APPROVAL", async () => {
  const oid = new mongoose.Types.ObjectId();
  mock.method(mongoose.connection, "transaction", (fn) => fn({}));
  mock.method(BookingOperations, "findById", () => chainQuery(null));
  mock.method(VenuePayout, "findOne", () => chainQuery({ status: "HOLDING", async save() { return this; } }));

  const futureDay = new Date(Date.now() + 14 * 86400000);
  const booking = {
    _id: oid,
    buyer: "guest-1",
    organiser: "host-1",
    eventCenter: oid,
    status: "CONFIRMED",
    paymentStatus: "COMPLETED",
    settlementModel: "ESCROW",
    bookingUnit: "day",
    selectedDates: [{ date: futureDay }],
    subtotalPrice: { amount: 100, currency: "NGN" },
    totalPrice: { amount: 116.76, currency: "NGN" },
    cancellationPolicy: {
      allowGuestCancellation: true,
      noticeHours: 24,
      refundDays: 7,
      cancellationFeePercentage: 10,
    },
    async save() { return this; },
  };

  const guestPreview = await venueCancellation.preview(booking, true);
  assert.equal(guestPreview.refundMinor, 10000);
  assert.equal(guestPreview.cancellationFeeMinor, 0);
  assert.equal(guestPreview.feeAdjustedForMinimum, true);
  assert.match(guestPreview.terms, /minimum refund threshold/i);
  assert.match(guestPreview.terms, /management review/i);

  mock.method(VenueBooking, "findById", () => chainQuery(booking));
  mock.method(Venue, "findById", () => chainQuery({ _id: oid, venueName: "Stadium", coOrganisers: [] }));
  mock.method(Venue, "updateOne", async () => ({ modifiedCount: 1 }));
  mock.method(require("../models/client/bookingHistory.schema"), "create", async () => []);
  mock.method(require("../services/recordAudit.service"), "resolveActorContext", async () => ({ actorRole: "GUEST", actorSnapshot: {} }));
  mock.method(require("../services/recordAudit.service"), "recordVenueActivity", async () => {});
  mock.method(require("../models/client/eventCenterRefundOutbox.schema"), "bulkWrite", async () => ({ upsertedCount: 1 }));

  await venueCancellation.cancel(oid, { actor: "guest-1", guest: true, reason: "Changed mind" });
  assert.equal(booking.refund.state, "PENDING_APPROVAL");
  assert.equal(booking.refund.amountMinor, 10000);
});

test("processVenueRefund skips Paystack for <₦100, preserves Paystack error message, and keeps lastError when listRefunds is empty", async () => {
  const oid = new mongoose.Types.ObjectId();
  mock.method(mongoose.connection, "transaction", (fn) => fn({}));

  let lastUpdate;
  mock.method(VenueBooking, "findOneAndUpdate", async () => ({
    _id: oid,
    buyer: "guest-1",
    status: "CANCELLED",
    paymentReference: "MNS-LOW-90",
    totalPrice: { amount: 116.76, currency: "NGN" },
    refund: { state: "QUEUED", amountMinor: 9000 },
  }));
  mock.method(VenueBooking, "updateOne", async (_filter, update) => {
    lastUpdate = update;
    return { modifiedCount: 1 };
  });
  const refundSpy = mock.method(Adapter.prototype, "refundPayment", async () => {
    assert.fail("Must not call Paystack when below minimum");
  });

  await processVenueRefund(oid);
  assert.equal(refundSpy.mock.callCount(), 0);
  assert.equal(lastUpdate.$set["refund.state"], "NEEDS_ATTENTION");
  assert.match(lastUpdate.$set["refund.lastError"], /below Paystack's minimum/i);

  // Subsequent NEEDS_ATTENTION reconciliation with empty listRefunds must preserve existing lastError
  mock.method(VenueBooking, "findOneAndUpdate", async () => ({
    _id: oid,
    buyer: "guest-1",
    status: "CANCELLED",
    paymentReference: "MNS-LOW-90",
    totalPrice: { amount: 116.76, currency: "NGN" },
    refund: { state: "NEEDS_ATTENTION", amountMinor: 9000, lastError: "Paystack 400: Exact reason from Paystack" },
  }));
  mock.method(Adapter.prototype, "verifyPayment", async () => ({ id: 999 }));
  mock.method(Adapter.prototype, "listRefunds", async () => []);

  await processVenueRefund(oid);
  assert.equal(lastUpdate.$set["refund.state"], "NEEDS_ATTENTION");
  assert.equal(lastUpdate.$set["refund.lastError"], "Paystack 400: Exact reason from Paystack");

  // Real Paystack 400 message is captured verbatim on QUEUED attempt
  mock.method(VenueBooking, "findOneAndUpdate", async () => ({
    _id: oid,
    buyer: "guest-1",
    status: "CANCELLED",
    paymentReference: "MNS-OK-100",
    totalPrice: { amount: 116.76, currency: "NGN" },
    refund: { state: "QUEUED", amountMinor: 10000 },
  }));
  mock.method(Adapter.prototype, "refundPayment", async () => {
    const err = new Error("Request failed");
    err.response = { status: 400, data: { message: "Transaction channel not refundable" } };
    throw err;
  });

  await processVenueRefund(oid);
  assert.equal(lastUpdate.$set["refund.lastError"], "Paystack 400: Transaction channel not refundable");
});

test("initializeVenueEscrowRefund enforces guards, waives fee to ₦100 when requested, audits, and triggers Paystack", async () => {
  const bookingId = new mongoose.Types.ObjectId();
  const staffId = new mongoose.Types.ObjectId();
  mock.method(EventCenterRefund, "exists", async () => null);
  mock.method(mongoose.connection, "transaction", (fn) => fn({}));
  mock.method(require("../models/client/eventCenterRefundOutbox.schema"), "bulkWrite", async () => ({ upsertedCount: 1 }));

  const baseBooking = {
    _id: bookingId,
    buyer: "guest-1",
    status: "CANCELLED",
    paymentStatus: "FAILED_REFUND",
    settlementModel: "ESCROW",
    paymentReference: "MNS-1798494862814-test",
    subtotalPrice: { amount: 100, currency: "NGN" },
    totalPrice: { amount: 116.76, currency: "NGN" },
    refund: { state: "NEEDS_ATTENTION", amountMinor: 9000 },
  };

  // Rejects when providerId already exists (must use retry-with-customer-details)
  mock.method(VenueBooking, "findById", () =>
    chainQuery({ ...baseBooking, refund: { state: "NEEDS_ATTENTION", amountMinor: 50000, providerId: "1234" } }),
  );
  let res = mockRes();
  await initializeVenueEscrowRefund(
    { params: { bookingId: String(bookingId) }, body: {}, user: { id: staffId } },
    res,
  );
  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /1234/);

  // Rejects < ₦100 without waiveFeeToMinimum
  mock.method(VenueBooking, "findById", () => chainQuery(baseBooking));
  res = mockRes();
  await initializeVenueEscrowRefund(
    { params: { bookingId: String(bookingId) }, body: {}, user: { id: staffId } },
    res,
  );
  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /minimum/i);

  // Succeeds with waiveFeeToMinimum: true, updates amountMinor to 10000, logs audit, calls Paystack
  const claimedUpdates = [];
  let auditDoc;
  let paystackCall;
  let callIndex = 0;
  mock.method(VenueBooking, "findById", () => {
    callIndex += 1;
    if (callIndex === 1) return chainQuery(baseBooking);
    return chainQuery({
      ...baseBooking,
      paymentStatus: "COMPLETED",
      refund: { state: "PENDING", amountMinor: 10000, providerId: "55555", lastError: "" },
    });
  });
  mock.method(VenueBooking, "findOneAndUpdate", async (_filter, update) => {
    claimedUpdates.push(update);
    return {
      ...baseBooking,
      refund: { state: "QUEUED", amountMinor: 10000 },
    };
  });
  mock.method(VenueBooking, "updateOne", async () => ({ modifiedCount: 1 }));
  mock.method(AdminAuditLog, "create", async (doc) => {
    auditDoc = Array.isArray(doc) ? doc[0] : doc;
    return auditDoc;
  });
  mock.method(Adapter.prototype, "refundPayment", async (ref, opts) => {
    paystackCall = { ref, opts };
    return { id: 55555, amount: 10000, currency: "NGN", status: "pending" };
  });

  res = mockRes();
  await initializeVenueEscrowRefund(
    {
      params: { bookingId: String(bookingId) },
      body: { waiveFeeToMinimum: true, notes: "Waived 10% fee to clear Paystack minimum" },
      user: { id: staffId },
      managementStaff: { _id: staffId, roles: ["super_admin"], email: "admin@test.com", firstName: "Admin", surname: "User" },
    },
    res,
  );
  assert.equal(res.statusCode, 200);
  assert.equal(claimedUpdates[0].$set["refund.state"], "QUEUED");
  assert.equal(claimedUpdates[0].$set["refund.amountMinor"], 10000);
  assert.equal(paystackCall.ref, "MNS-1798494862814-test");
  assert.equal(paystackCall.opts.amountMinor, 10000);
  assert.equal(res.body.data.refundState, "PENDING");
  assert.equal(res.body.data.providerId, "55555");
  assert.equal(res.body.data.feeWaived, true);
  assert.ok(auditDoc);
  assert.equal(auditDoc.action, "VENUE_ESCROW_REFUND_INITIALIZED");
});
