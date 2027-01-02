// Isolated unit tests for Phase 2: EventPayout consolidation/hold/freeze,
// VenuePayout check-in hold & no-show fallback, dual-rail event/venue cancellations,
// batch Paystack partial refunds, and webhook auto-freeze/reconciliation.
process.env.QR_SIGNING_SECRET = "phase2-unit-test-only";
process.env.PAYSTACK_SECRET_KEY = "sk_test_phase2_only";
process.env.PAYSTACK_WEBHOOK_SECRET = "whsec_phase2_only";

const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const mongoose = require("mongoose");

const Event = require("../models/client/event.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const EventPayout = require("../models/client/eventPayout.schema");
const EventRefund = require("../models/client/eventRefund.schema");
const EventRefundBatch = require("../models/client/eventRefundBatch.schema");
const UserEventTicket = require("../models/client/userEventTicket.schema");
const TicketTransferRequest = require("../models/client/ticketTransferRequest.schema");
const Venue = require("../models/client/eventCenter.schema");
const VenueBooking = require("../models/client/eventCenterBooking.schema");
const VenuePayout = require("../models/client/venuePayout.schema");
const EventCenterRefund = require("../models/client/eventCenterRefund.schema");
const EventCenterSettings = require("../models/management/eventCenterSettings.schema");
const EventSettings = require("../models/management/eventSettings.schema");
const User = require("../models/client/user.schema");
const OperationalAlert = require("../models/client/operationalAlert.schema");
const Adapter = require("../services/payment/adapters/paystack.adapter");

const {
  computeEventReleaseEligibleAt,
  buildEventPayoutReference,
  syncHoldingEventPayouts,
  setEventPayoutReleaseDelay,
  processEventPayout,
  initiateEventPayoutTransfer,
  finalizeEventPayoutTransfer,
} = require("../services/eventPayout.service");
const {
  confirmReviewBooking,
  markVenuePayoutCheckedIn,
  promoteEligibleHoldingVenuePayouts,
} = require("../services/venuePayout.service");
const {
  computeEscrowBookingRefundMinor,
  stageEscrowEventRefunds,
  triggerEventRefundBatch,
  processEventEscrowRefund,
} = require("../services/eventEscrowRefund.service");
const { cancelEvent } = require("../controllers/client/eventCancellation.controller");
const venueCancellation = require("../services/venueCancellation.service");
const { processVenueRefund } = require("../services/venueRefund.service");
const { handlePaymentWebhook } = require("../controllers/client/paymentWebhook.controller");

const oid = "507f1f77bcf86cd799439011";
const oid2 = "507f1f77bcf86cd799439012";
const futureDay = new Date(Date.now() + 86400000 * 3).toISOString().slice(0, 10);

const query = (val) => ({
  select() { return this; },
  sort() { return this; },
  limit() { return this; },
  populate() { return this; },
  lean: async () => val,
  session() { return this; },
  then(resolve, reject) { return Promise.resolve(val).then(resolve, reject); },
});

const tx = () => mock.method(mongoose.connection, "transaction", (fn) => fn({ s: true }));

const signV1 = (raw, secret, ts) => {
  const sig = crypto.createHmac("sha512", secret).update(`${ts}.${raw}`).digest("hex");
  return `t=${ts},v1=whk_p2:${sig}`;
};

afterEach(() => mock.restoreAll());

// ────────────────────────────────────────────────────────────────
// EVENT PAYOUT RELEASE TIMING & REFUND MATH
// ────────────────────────────────────────────────────────────────

test("EventPayout reference is Paystack-safe and release time adds configured hours", () => {
  const ref = buildEventPayoutReference(oid, 0, "NGN");
  assert.match(ref, /^[a-z0-9_-]{16,50}$/);

  const end = new Date("2030-01-10T22:00:00.000Z");
  const eligible = computeEventReleaseEligibleAt({ schedule: { to: end } }, 24);
  assert.equal(eligible.toISOString(), "2030-01-11T22:00:00.000Z");
  assert.equal(
    computeEventReleaseEligibleAt({ schedule: { to: end } }, 12).toISOString(),
    "2030-01-11T10:00:00.000Z",
  );
});

test("computeEscrowBookingRefundMinor refunds ticket price minus platform fee and scales partial tickets", () => {
  assert.equal(
    computeEscrowBookingRefundMinor({
      totalAmount: 1100000,
      platformFeeAmount: 100000,
      organiserPayoutAmount: 1000000,
    }),
    1000000,
  );
  assert.equal(
    computeEscrowBookingRefundMinor({
      totalAmount: 1000000,
      platformFeeAmount: 150000,
      organiserPayoutAmount: 850000,
    }),
    850000,
  );
  // 1 of 2 tickets eligible -> half of ticket price minus platform fee
  assert.equal(
    computeEscrowBookingRefundMinor(
      { totalAmount: 2200000, platformFeeAmount: 200000, organiserPayoutAmount: 2000000 },
      1,
      2,
    ),
    1000000,
  );
});

// ────────────────────────────────────────────────────────────────
// VENUE PAYOUT CHECK-IN HOLD & NO-SHOW FALLBACK
// ────────────────────────────────────────────────────────────────

test("confirmReviewBooking holds Standard KYC payouts until check-in while Verified releases READY", async () => {
  tx();
  const baseBooking = (tier) => ({
    _id: oid,
    buyer: "buyer",
    organiser: "owner",
    eventCenter: oid,
    status: "PENDING_REVIEW",
    paymentStatus: "COMPLETED",
    bookingUnit: "day",
    bookingMode: "REVIEW",
    verificationTierSnapshot: tier,
    selectedDates: [{ date: futureDay }],
    totalPrice: { amount: 11500, currency: "NGN" },
    organiserPayoutAmount: 10000,
    reviewDeadline: new Date(Date.now() + 3600000),
    payoutDestination: { accountName: "Host", accountNumber: "0123456789", bankCode: "057" },
    save: async function () { return this; },
  });

  mock.method(EventCenterSettings, "getSingleton", async () => ({
    escrow: { releaseAfterCheckInHours: 12, noShowFallbackHours: 24 },
  }));
  mock.method(Venue, "findById", () =>
    query({ availability: { unavailableDates: [{ date: futureDay, bookingId: oid }] } }),
  );
  mock.method(require("../services/venueBookingEvents.service"), "recordVenueEvent", async () => {});

  const createdPayouts = [];
  mock.method(VenuePayout, "create", async (docs) => {
    createdPayouts.push(...docs);
    return docs;
  });

  mock.method(VenueBooking, "findById", () => query(baseBooking("STANDARD_KYC")));
  await confirmReviewBooking(oid, "owner");
  assert.equal(createdPayouts[0].status, "HOLDING");
  assert.equal(createdPayouts[0].holdReason, "AWAITING_CHECKIN");
  assert.ok(createdPayouts[0].fallbackReleaseAt instanceof Date);

  mock.restoreAll();
  tx();
  mock.method(Venue, "findById", () =>
    query({ availability: { unavailableDates: [{ date: futureDay, bookingId: oid }] } }),
  );
  mock.method(require("../services/venueBookingEvents.service"), "recordVenueEvent", async () => {});
  const createdVerified = [];
  mock.method(VenuePayout, "create", async (docs) => {
    createdVerified.push(...docs);
    return docs;
  });
  mock.method(VenueBooking, "findById", () => query(baseBooking("MUNASABA_VERIFIED")));
  await confirmReviewBooking(oid, "owner");
  assert.equal(createdVerified[0].status, "READY");
});

test("markVenuePayoutCheckedIn sets post-check-in buffer and promoteEligibleHoldingVenuePayouts skips cancelled bookings", async () => {
  mock.method(EventCenterSettings, "getSingleton", async () => ({
    escrow: { releaseAfterCheckInHours: 12, noShowFallbackHours: 24 },
  }));

  let capturedUpdate;
  mock.method(VenuePayout, "findOneAndUpdate", async (filter, update) => {
    capturedUpdate = { filter, update };
    return update.$set;
  });

  const checkInAt = new Date("2030-06-01T10:00:00.000Z");
  await markVenuePayoutCheckedIn(oid, checkInAt);
  assert.equal(capturedUpdate.filter.status, "HOLDING");
  assert.equal(capturedUpdate.update.$set.holdReason, "POST_CHECKIN_BUFFER");
  assert.equal(
    capturedUpdate.update.$set.releaseEligibleAt.toISOString(),
    "2030-06-01T22:00:00.000Z",
  );

  const promotedIds = [];
  mock.method(VenuePayout, "find", () =>
    query([
      { _id: "p-ok", booking: "b-ok" },
      { _id: "p-cancelled", booking: "b-cancelled" },
    ]),
  );
  mock.method(VenueBooking, "findById", (bid) =>
    query(
      bid === "b-ok"
        ? { status: "ACTIVE", paymentStatus: "COMPLETED", paymentResolutionRequired: false }
        : { status: "CANCELLED", paymentStatus: "COMPLETED", refund: { state: "QUEUED" } },
    ),
  );
  mock.method(VenuePayout, "updateOne", async (filter, update) => {
    promotedIds.push({ id: filter._id, status: update.$set.status });
    return { modifiedCount: 1 };
  });

  const result = await promoteEligibleHoldingVenuePayouts();
  assert.equal(result.promoted, 1);
  assert.deepEqual(promotedIds, [{ id: "p-ok", status: "READY" }]);
});

// ────────────────────────────────────────────────────────────────
// DUAL-RAIL EVENT CANCELLATION & BATCH PARTIAL REFUNDS
// ────────────────────────────────────────────────────────────────

test("cancelEvent splits ESCROW bookings into refund batch and SPLIT bookings into manual EventRefund", async () => {
  tx();
  const eventDoc = {
    _id: oid,
    title: "Mixed Event",
    createdBy: "host",
    status: "LISTED",
    occurrence: 0,
    async save() { return this; },
  };
  const escrowBooking = {
    _id: "b-escrow",
    buyer: "u1",
    paymentStatus: "COMPLETED",
    settlementModel: "ESCROW",
    totalAmount: 110000,
    platformFeeAmount: 10000,
    organiserPayoutAmount: 100000,
    currency: "NGN",
    items: [{ ticketId: "t-type", quantity: 1, pricePerUnit: 100000 }],
    async save() { return this; },
  };
  const splitBooking = {
    _id: "b-split",
    buyer: "u2",
    paymentStatus: "COMPLETED",
    settlementModel: "SPLIT",
    totalAmount: 110000,
    subtotalAmount: 100000,
    currency: "NGN",
    items: [{ ticketId: "t-type", quantity: 1, pricePerUnit: 100000 }],
  };
  const tickets = [
    { _id: "tk1", bookingId: "b-escrow", ticketTypeId: "t-type", owner: "u1", status: "UNREDEEMED", occurrence: 0 },
    { _id: "tk2", bookingId: "b-split", ticketTypeId: "t-type", owner: "u2", status: "UNREDEEMED", occurrence: 0 },
  ];
  const holdingPayout = { _id: "ep1", status: "HOLDING", currency: "NGN", async save() { return this; } };

  mock.method(Event, "findById", () => query(eventDoc));
  mock.method(EventBooking, "find", () => query([escrowBooking, splitBooking]));
  mock.method(UserEventTicket, "find", () => query(tickets));
  mock.method(UserEventTicket, "updateMany", async () => ({}));
  mock.method(UserEventTicket, "distinct", () => query(["u1", "u2"]));
  mock.method(TicketTransferRequest, "updateMany", async () => ({}));
  mock.method(EventPayout, "find", () => query([holdingPayout]));

  let createdBatch;
  mock.method(EventRefundBatch, "findOne", () => query(null));
  mock.method(EventRefundBatch, "create", async (docs) => {
    createdBatch = { ...docs[0], _id: oid2 };
    return [createdBatch];
  });

  let manualRefunds = [];
  mock.method(EventRefund, "insertMany", async (docs) => {
    manualRefunds = docs;
  });
  mock.method(require("../models/client/notificationOutbox.schema"), "bulkWrite", async () => ({ upsertedCount: 1 }));

  const res = {
    code: 200,
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
  };
  await cancelEvent(
    { params: { id: oid }, user: { id: "host" }, body: { message: "Cancelled", confirm: true } },
    res,
  );

  assert.equal(res.code, 200);
  assert.equal(holdingPayout.status, "CANCELLED");
  assert.equal(createdBatch.totalBookings, 1);
  assert.equal(createdBatch.totalRefundMinor, 100000);
  assert.equal(escrowBooking.refund.state, "PENDING_APPROVAL");
  assert.equal(escrowBooking.refund.amountMinor, 100000);
  assert.equal(manualRefunds.length, 1);
  assert.equal(manualRefunds[0].bookingId, "b-split");
});

test("triggerEventRefundBatch queues bookings and processEventEscrowRefund calls partial Paystack refund", async () => {
  mock.method(EventRefundBatch, "findOneAndUpdate", async () => ({
    _id: oid2,
    status: "PROCESSING",
  }));
  let queuedUpdate;
  mock.method(EventBooking, "updateMany", async (filter, update) => {
    queuedUpdate = { filter, update };
    return { modifiedCount: 2 };
  });

  const trig = await triggerEventRefundBatch(oid2, "staff1", { notes: "Approved" });
  assert.equal(trig.queuedBookings, 2);
  assert.equal(queuedUpdate.update.$set["refund.state"], "QUEUED");

  mock.restoreAll();
  tx();
  const booking = {
    _id: oid,
    eventId: oid,
    buyer: "u1",
    paymentReference: "MNB_ORD_ESCROW_1",
    settlementModel: "ESCROW",
    status: "CANCELLED",
    totalAmount: 110000,
    currency: "NGN",
    refund: { state: "QUEUED", amountMinor: 100000, batchId: oid2 },
  };
  mock.method(EventBooking, "findOneAndUpdate", async () => booking);
  mock.method(EventBooking, "updateOne", async () => ({ modifiedCount: 1 }));
  mock.method(EventBooking, "find", () => query([{ refund: { state: "PROCESSED" } }]));
  mock.method(UserEventTicket, "find", () => query([]));
  mock.method(EventRefundBatch, "updateOne", async () => ({ modifiedCount: 1 }));
  mock.method(require("../models/client/notificationOutbox.schema"), "bulkWrite", async () => ({ upsertedCount: 1 }));

  let refundCall;
  mock.method(Adapter.prototype, "refundPayment", async (ref, opts) => {
    refundCall = { ref, opts };
    return { id: 555, amount: 100000, currency: "NGN", status: "processed" };
  });

  await processEventEscrowRefund(oid);
  assert.equal(refundCall.ref, "MNB_ORD_ESCROW_1");
  assert.equal(refundCall.opts.amountMinor, 100000);
});

// ────────────────────────────────────────────────────────────────
// DUAL-RAIL VENUE CANCELLATION & PARTIAL PAYSTACK REFUND
// ────────────────────────────────────────────────────────────────

test("venue cancel cancels HOLDING payout and queues Paystack refund for ESCROW booking", async () => {
  tx();
  const booking = {
    _id: oid,
    buyer: "guest",
    organiser: "host",
    eventCenter: oid,
    status: "ACTIVE",
    paymentStatus: "COMPLETED",
    settlementModel: "ESCROW",
    bookingUnit: "day",
    selectedDates: [{ date: futureDay }],
    subtotalPrice: { amount: 10000, currency: "NGN" },
    totalPrice: { amount: 11500, currency: "NGN" },
    cancellationPolicy: { allowGuestCancellation: true, noticeHours: 24, refundDays: 7 },
    async save() { return this; },
  };
  const payout = { _id: "vp1", status: "HOLDING", async save() { return this; } };

  mock.method(VenueBooking, "findById", () => query(booking));
  mock.method(VenuePayout, "findOne", () => query(payout));
  mock.method(Venue, "findById", () => query({ _id: oid, venueName: "Grand Hall", coOrganisers: [] }));
  mock.method(Venue, "updateOne", async () => ({ modifiedCount: 1 }));
  mock.method(require("../models/client/bookingOperations.schema"), "findById", () => query(null));
  mock.method(require("../models/client/bookingHistory.schema"), "create", async () => []);
  mock.method(require("../services/recordAudit.service"), "resolveActorContext", async () => ({ actorRole: "GUEST", actorSnapshot: {} }));
  mock.method(require("../services/recordAudit.service"), "recordVenueActivity", async () => {});
  mock.method(require("../models/client/eventCenterRefundOutbox.schema"), "bulkWrite", async () => ({ upsertedCount: 1 }));
  const manualCreate = mock.method(EventCenterRefund, "create", () => assert.fail("must not create manual refund for escrow"));

  await venueCancellation.cancel(oid, { actor: "guest", guest: true, reason: "Plans changed" });

  assert.equal(payout.status, "CANCELLED");
  assert.equal(booking.cancellation.refundMode, undefined);
  assert.equal(booking.refund.state, "PENDING_APPROVAL");
  assert.equal(booking.refund.amountMinor, 1000000);
  assert.equal(manualCreate.mock.callCount(), 0);
});

test("processVenueRefund sends partial amountMinor when refund excludes platform/cancellation fees", async () => {
  tx();
  const booking = {
    _id: oid,
    buyer: "guest",
    status: "CANCELLED",
    paymentReference: "MNS-ESCROW-1",
    totalPrice: { amount: 11500, currency: "NGN" },
    refund: { state: "QUEUED", amountMinor: 1000000 },
  };
  mock.method(VenueBooking, "findOneAndUpdate", async () => booking);
  mock.method(VenueBooking, "updateOne", async () => ({ modifiedCount: 1 }));
  mock.method(require("../models/client/eventCenterRefundOutbox.schema"), "bulkWrite", async () => ({ upsertedCount: 1 }));

  let call;
  mock.method(Adapter.prototype, "refundPayment", async (ref, opts) => {
    call = { ref, opts };
    return { id: 888, amount: 1000000, currency: "NGN", status: "processed" };
  });

  await processVenueRefund(oid);
  assert.equal(call.ref, "MNS-ESCROW-1");
  assert.equal(call.opts.amountMinor, 1000000);
});

// ────────────────────────────────────────────────────────────────
// WEBHOOK: EVENT PAYOUT RECONCILIATION & DISPUTE AUTO-FREEZE
// ────────────────────────────────────────────────────────────────

test("webhook charge.dispute.create auto-freezes matching escrow payout and transfer.success reconciles EventPayout", async () => {
  const now = Math.floor(Date.now() / 1000);
  const transferPayload = {
    event: "transfer.success",
    data: { reference: `evpay-${oid}-0`, status: "success", amount: 500000 },
  };
  const transferRaw = Buffer.from(JSON.stringify(transferPayload));
  let evPayoutUpdate;
  mock.method(VenuePayout, "updateOne", async () => ({ matchedCount: 0 }));
  mock.method(EventPayout, "updateOne", async (filter, update) => {
    evPayoutUpdate = { filter, update };
    return { matchedCount: 1 };
  });
  const res1 = { code: 200, status(c) { this.code = c; return this; }, send(b) { this.body = b; return this; } };
  await handlePaymentWebhook(
    {
      rawBody: transferRaw,
      body: transferPayload,
      headers: { "Paystack-Signature": signV1(transferRaw.toString("utf8"), "whsec_phase2_only", now) },
    },
    res1,
  );
  assert.equal(res1.code, 200);
  assert.equal(evPayoutUpdate.update.$set.status, "SUCCESS");

  mock.restoreAll();
  const disputePayload = {
    event: "charge.dispute.create",
    data: { id: 91, transaction: { reference: "MNS-DISP-91" }, amount: 1150000, currency: "NGN" },
  };
  const disputeRaw = Buffer.from(JSON.stringify(disputePayload));
  mock.method(OperationalAlert, "create", async (d) => d);
  mock.method(VenueBooking, "findOne", () => query({ _id: oid }));
  let frozenUpdate;
  mock.method(VenuePayout, "updateOne", async (filter, update) => {
    frozenUpdate = { filter, update };
    return { matchedCount: 1 };
  });
  const res2 = { code: 200, status(c) { this.code = c; return this; }, send(b) { this.body = b; return this; } };
  await handlePaymentWebhook(
    {
      rawBody: disputeRaw,
      body: disputePayload,
      headers: { "Paystack-Signature": signV1(disputeRaw.toString("utf8"), "whsec_phase2_only", now) },
    },
    res2,
  );
  assert.equal(res2.code, 200);
  assert.equal(frozenUpdate.filter.booking, oid);
  assert.equal(frozenUpdate.update.$set.status, "FROZEN");
  assert.match(frozenUpdate.update.$set.freezeReason, /91/);
});

test("EventBooking accepts FAILED_REFUND and refund webhook refreshes EventRefundBatch counters", async (t) => {
  t.after(() => mock.restoreAll());
  assert.ok(
    EventBooking.schema.path("paymentStatus").enumValues.includes("FAILED_REFUND"),
  );

  const batchId = new mongoose.Types.ObjectId();
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    event: "refund.processed",
    data: { id: 404, transaction_reference: "MNS-REF-404" },
  };
  const raw = Buffer.from(JSON.stringify(payload));
  mock.method(VenueBooking, "updateOne", async () => ({ matchedCount: 0 }));
  mock.method(EventBooking, "findOneAndUpdate", () =>
    query({ _id: new mongoose.Types.ObjectId(), refund: { batchId } }),
  );
  mock.method(EventBooking, "find", () =>
    query([{ refund: { state: "PROCESSED" } }]),
  );
  mock.method(UserEventTicket, "find", () => query([]));
  let batchUpdate;
  mock.method(EventRefundBatch, "updateOne", async (filter, update) => {
    batchUpdate = { filter, update };
    return { modifiedCount: 1 };
  });

  const res = {
    code: 200,
    status(c) { this.code = c; return this; },
    send(b) { this.body = b; return this; },
  };
  await handlePaymentWebhook(
    {
      rawBody: raw,
      body: payload,
      headers: { "Paystack-Signature": signV1(raw.toString("utf8"), "whsec_phase2_only", now) },
    },
    res,
  );
  assert.equal(res.code, 200);
  assert.equal(String(batchUpdate.filter._id), String(batchId));
  assert.equal(batchUpdate.update.$set.status, "COMPLETED");
  assert.equal(batchUpdate.update.$set.processedCount, 1);
});

test("cancelEvent freezes and resizes EventPayout to retained scanned-ticket share instead of cancelling it", async () => {
  tx();
  const eventDoc = {
    _id: oid,
    title: "Partially Scanned Event",
    createdBy: "host",
    status: "LISTED",
    occurrence: 0,
    async save() { return this; },
  };
  const scannedBooking = {
    _id: "b-scanned",
    buyer: "u-scanned",
    paymentStatus: "COMPLETED",
    settlementModel: "ESCROW",
    totalAmount: 115000,
    platformFeeAmount: 15000,
    organiserPayoutAmount: 100000,
    currency: "NGN",
    items: [{ ticketId: "t-type", quantity: 1, pricePerUnit: 100000 }],
    async save() { return this; },
  };
  const unscannedBooking = {
    _id: "b-unscanned",
    buyer: "u-unscanned",
    paymentStatus: "COMPLETED",
    settlementModel: "ESCROW",
    totalAmount: 115000,
    platformFeeAmount: 15000,
    organiserPayoutAmount: 100000,
    currency: "NGN",
    items: [{ ticketId: "t-type", quantity: 1, pricePerUnit: 100000 }],
    async save() { return this; },
  };
  const tickets = [
    { _id: "tk-scanned", bookingId: "b-scanned", ticketTypeId: "t-type", owner: "u-scanned", status: "REDEEMED", occurrence: 0 },
    { _id: "tk-unscanned", bookingId: "b-unscanned", ticketTypeId: "t-type", owner: "u-unscanned", status: "UNREDEEMED", occurrence: 0 },
  ];
  const holdingPayout = {
    _id: "ep-mixed",
    status: "HOLDING",
    currency: "NGN",
    amountMinor: 200000,
    grossMinor: 230000,
    platformFeeMinor: 30000,
    bookingCount: 2,
    bookingIds: ["b-scanned", "b-unscanned"],
    async save() { return this; },
  };

  mock.method(Event, "findById", () => query(eventDoc));
  mock.method(EventBooking, "find", () => query([scannedBooking, unscannedBooking]));
  mock.method(UserEventTicket, "find", () => query(tickets));
  mock.method(UserEventTicket, "updateMany", async () => ({}));
  mock.method(UserEventTicket, "distinct", () => query(["u-scanned", "u-unscanned"]));
  mock.method(TicketTransferRequest, "updateMany", async () => ({}));
  mock.method(EventPayout, "find", () => query([holdingPayout]));

  let createdBatch;
  mock.method(EventRefundBatch, "findOne", () => query(null));
  mock.method(EventRefundBatch, "create", async (docs) => {
    createdBatch = { ...docs[0], _id: oid2 };
    return [createdBatch];
  });
  mock.method(EventRefund, "insertMany", async () => {});
  mock.method(require("../models/client/notificationOutbox.schema"), "bulkWrite", async () => ({ upsertedCount: 1 }));

  const res = {
    code: 200,
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
  };
  await cancelEvent(
    { params: { id: oid }, user: { id: "host" }, body: { message: "Cancelled", confirm: true } },
    res,
  );

  assert.equal(res.code, 200);
  assert.equal(createdBatch.totalBookings, 1);
  assert.equal(createdBatch.totalRefundMinor, 100000);
  assert.equal(scannedBooking.refund, undefined);
  assert.equal(unscannedBooking.refund.state, "PENDING_APPROVAL");
  assert.equal(unscannedBooking.refund.amountMinor, 100000);
  assert.equal(holdingPayout.status, "FROZEN");
  assert.equal(holdingPayout.amountMinor, 100000);
  assert.equal(holdingPayout.grossMinor, 115000);
  assert.equal(holdingPayout.platformFeeMinor, 15000);
  assert.equal(holdingPayout.bookingCount, 1);
  assert.deepEqual(holdingPayout.bookingIds, ["b-scanned"]);
  assert.match(holdingPayout.freezeReason, /management review/i);
});

test("stageEscrowEventRefunds creates FROZEN EventPayout for scanned escrow order when payout sync has not run yet", async () => {
  const eventDoc = {
    _id: oid,
    createdBy: "host",
    occurrence: 0,
    schedule: { to: new Date("2030-05-01T18:00:00.000Z") },
  };
  const scannedBooking = {
    _id: "b-scanned-nosync",
    paymentStatus: "COMPLETED",
    settlementModel: "ESCROW",
    totalAmount: 115000,
    platformFeeAmount: 15000,
    organiserPayoutAmount: 100000,
    currency: "NGN",
    items: [{ ticketId: "t-type", quantity: 1, pricePerUnit: 100000 }],
    async save() { return this; },
  };
  const tickets = [
    { _id: "tk-s", bookingId: "b-scanned-nosync", status: "REDEEMED", occurrence: 0 },
  ];

  mock.method(EventPayout, "find", () => query([]));
  mock.method(EventBooking, "findOne", () => query(null));
  mock.method(User, "findById", () =>
    query({
      bankDetails: {
        accountName: "Host Name",
        accountNumber: "0123456789",
        bankCode: "057",
      },
    }),
  );
  mock.method(EventSettings, "getSingleton", async () => ({
    escrow: { releaseDelayHours: 24 },
  }));

  const createdPayouts = [];
  mock.method(EventPayout, "create", async (docs) => {
    createdPayouts.push(...docs);
    return docs;
  });

  const result = await stageEscrowEventRefunds({
    event: eventDoc,
    bookings: [scannedBooking],
    tickets,
    session: { s: true },
  });

  assert.equal(result.stagedBookings.length, 0);
  assert.equal(result.batches.length, 0);
  assert.equal(createdPayouts.length, 1);
  assert.equal(createdPayouts[0].status, "FROZEN");
  assert.equal(createdPayouts[0].amountMinor, 100000);
  assert.equal(createdPayouts[0].grossMinor, 115000);
  assert.equal(createdPayouts[0].platformFeeMinor, 15000);
  assert.equal(createdPayouts[0].bookingCount, 1);
  assert.deepEqual(createdPayouts[0].bookingIds, ["b-scanned-nosync"]);
  assert.equal(
    createdPayouts[0].releaseEligibleAt.toISOString(),
    "2030-05-02T18:00:00.000Z",
  );
  assert.match(createdPayouts[0].freezeReason, /management review/i);
});

test("syncHoldingEventPayouts and processEventPayout allow unfrozen retained escrow on cancelled events but abort when retained net is zero", async () => {
  mock.method(EventSettings, "getSingleton", async () => ({
    escrow: { releaseDelayHours: 24 },
  }));

  // 1) syncHoldingEventPayouts: promotes retained cancelled HOLDING payout and cancels zero-retained one
  const holdingCalls = [];
  mock.method(EventBooking, "find", (filter) => {
    if (filter.status === "ACTIVE") return query([]);
    if (String(filter.eventId) === oid) {
      return query([
        {
          _id: "b-keep",
          occurrence: 0,
          currency: "NGN",
          totalAmount: 115000,
          platformFeeAmount: 15000,
          organiserPayoutAmount: 100000,
          paymentStatus: "COMPLETED",
        },
        {
          _id: "b-ref",
          occurrence: 0,
          currency: "NGN",
          totalAmount: 115000,
          platformFeeAmount: 15000,
          organiserPayoutAmount: 100000,
          paymentStatus: "COMPLETED",
          refund: { state: "PENDING", amountMinor: 100000 },
        },
      ]);
    }
    return query([
      {
        _id: "b-only-ref",
        occurrence: 0,
        currency: "NGN",
        totalAmount: 115000,
        platformFeeAmount: 15000,
        organiserPayoutAmount: 100000,
        paymentStatus: "COMPLETED",
        refund: { state: "PENDING", amountMinor: 100000 },
      },
    ]);
  });
  mock.method(EventPayout, "find", () =>
    query([
      { _id: "ep-keep", event: oid, occurrence: 0, currency: "NGN", amountMinor: 200000 },
      { _id: "ep-zero", event: oid2, occurrence: 0, currency: "NGN", amountMinor: 100000 },
    ]),
  );
  mock.method(Event, "findById", () => query({ status: "CANCELLED" }));
  mock.method(EventPayout, "updateOne", async (filter, update) => {
    holdingCalls.push({ id: filter._id, set: update.$set });
    return { modifiedCount: 1 };
  });

  const syncRes = await syncHoldingEventPayouts();
  assert.equal(syncRes.promoted, 1);
  assert.deepEqual(holdingCalls, [
    {
      id: "ep-keep",
      set: {
        status: "READY",
        amountMinor: 100000,
        grossMinor: 115000,
        platformFeeMinor: 15000,
        bookingCount: 1,
        bookingIds: ["b-keep"],
      },
    },
    {
      id: "ep-zero",
      set: {
        status: "CANCELLED",
        lastError: "Event is cancelled with no retained escrow",
      },
    },
  ]);

  // 2) processEventPayout: clamps and transfers retained escrow when event is CANCELLED
  mock.restoreAll();
  const payoutKeep = {
    _id: "ep-proc-keep",
    event: oid,
    occurrence: 0,
    currency: "NGN",
    status: "READY",
    reference: `evpay-${oid}-0`,
    amountMinor: 200000,
    recipientCode: "RCP_TEST",
    destination: { accountName: "Host", accountNumber: "0123456789", bankCode: "057" },
  };
  const procWrites = [];
  let transferArgs = null;
  mock.method(EventPayout, "findOneAndUpdate", () => query(payoutKeep));
  mock.method(EventPayout, "updateOne", async (filter, update) => {
    procWrites.push(update.$set);
    return { matchedCount: 1, modifiedCount: 1 };
  });
  mock.method(Event, "findById", () => query({ status: "CANCELLED" }));
  mock.method(EventBooking, "find", () =>
    query([
      {
        _id: "b-keep",
        occurrence: 0,
        currency: "NGN",
        totalAmount: 115000,
        platformFeeAmount: 15000,
        organiserPayoutAmount: 100000,
        paymentStatus: "COMPLETED",
      },
    ]),
  );
  mock.method(Adapter.prototype, "transferToOrganiser", async (args) => {
    transferArgs = args;
    return { status: "success" };
  });

  await processEventPayout("ep-proc-keep");
  assert.equal(transferArgs.amount, 100000);
  assert.ok(procWrites.some((w) => w.amountMinor === 100000 && w.bookingCount === 1));
  assert.ok(procWrites.some((w) => w.status === "SUCCESS"));

  // 3) processEventPayout: aborts to CANCELLED when retained net is zero
  mock.restoreAll();
  const payoutZero = {
    _id: "ep-proc-zero",
    event: oid2,
    occurrence: 0,
    currency: "NGN",
    status: "READY",
    reference: `evpay-${oid2}-0`,
    amountMinor: 100000,
    recipientCode: "RCP_TEST",
    destination: { accountName: "Host", accountNumber: "0123456789", bankCode: "057" },
  };
  const zeroWrites = [];
  mock.method(EventPayout, "findOneAndUpdate", () => query(payoutZero));
  mock.method(EventPayout, "updateOne", async (filter, update) => {
    zeroWrites.push(update.$set);
    return { matchedCount: 1, modifiedCount: 1 };
  });
  mock.method(Event, "findById", () => query({ status: "CANCELLED" }));
  mock.method(EventBooking, "find", () =>
    query([
      {
        _id: "b-only-ref",
        occurrence: 0,
        currency: "NGN",
        totalAmount: 115000,
        platformFeeAmount: 15000,
        organiserPayoutAmount: 100000,
        paymentStatus: "COMPLETED",
        refund: { state: "PENDING", amountMinor: 100000 },
      },
    ]),
  );
  const transferSpy = mock.method(Adapter.prototype, "transferToOrganiser", async () => {
    assert.fail("must not transfer when retained escrow is zero");
  });

  await processEventPayout("ep-proc-zero");
  assert.equal(transferSpy.mock.callCount(), 0);
  assert.ok(
    zeroWrites.some((w) => w.status === "CANCELLED" && /aborted/i.test(w.lastError || "")),
  );
});

test("paymentExceptions.list excludes active Paystack escrow refunds and surfaces net refund amount for NEEDS_ATTENTION", async () => {
  const paymentExceptions = require("../controllers/management/paymentExceptions.controller");
  const VenueRescheduleCheckout = require("../models/client/venueRescheduleCheckout.schema");

  let capturedEventFilter = null;
  mock.method(EventBooking, "find", (filter) => {
    capturedEventFilter = filter;
    return query([
      {
        _id: oid,
        paymentReference: "MNB_ORD_NEEDS_ATTN",
        totalAmount: 115000,
        currency: "NGN",
        refund: { state: "NEEDS_ATTENTION", amountMinor: 100000, lastError: "Reconcile" },
        createdAt: new Date("2026-12-27T09:00:00.000Z"),
      },
    ]);
  });
  mock.method(EventBooking, "countDocuments", async () => 1);
  mock.method(EventBooking, "findOne", () => query({ createdAt: new Date("2026-12-27T09:00:00.000Z") }));
  mock.method(VenueBooking, "find", () => query([]));
  mock.method(VenueBooking, "countDocuments", async () => 0);
  mock.method(VenueBooking, "findOne", () => query(null));
  mock.method(VenueRescheduleCheckout, "find", () => query([]));
  mock.method(VenueRescheduleCheckout, "countDocuments", async () => 0);
  mock.method(VenueRescheduleCheckout, "findOne", () => query(null));

  const res = {
    code: 200,
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
  };
  await paymentExceptions.list(
    { query: { page: "1" }, managementStaff: { roles: ["finance_admin"] } },
    res,
  );

  assert.equal(res.code, 200);
  assert.deepEqual(capturedEventFilter["refund.state"], {
    $nin: ["PENDING_APPROVAL", "QUEUED", "SUBMITTING", "PENDING", "PROCESSED"],
  });
  assert.equal(res.body.data.items.length, 1);
  assert.equal(res.body.data.items[0].totalAmount, 100000);
  assert.equal(res.body.data.items[0].paidAmount, 115000);
});

test("getEventPayoutDetail and getEventRefundBatchDetail cross-link payout, batch, and scanned tickets", async () => {
  const eventPayoutsController = require("../controllers/management/eventPayouts.controller");
  const escrowRefundBatchesController = require("../controllers/management/escrowRefundBatches.controller");

  const payoutDoc = {
    _id: oid,
    event: { _id: oid2, title: "Cancelled Gala", status: "CANCELLED", occurrence: 0 },
    occurrence: 0,
    organiser: { _id: "org-1", firstName: "Ali", surname: "Host", email: "ali@example.test" },
    currency: "NGN",
    amountMinor: 100000,
    grossMinor: 115000,
    platformFeeMinor: 15000,
    bookingCount: 1,
    bookingIds: ["b-scan"],
    status: "FROZEN",
    freezeReason: "Event cancelled after ticket check-in; management review required before releasing retained escrow.",
  };
  const batchDoc = {
    _id: "batch-1",
    eventId: { _id: oid2, title: "Cancelled Gala", status: "CANCELLED", occurrence: 0 },
    occurrence: 0,
    status: "PROCESSING",
    currency: "NGN",
    totalBookings: 1,
    totalTickets: 1,
    totalRefundMinor: 100000,
    processedCount: 0,
    needsAttentionCount: 0,
  };

  mock.method(EventPayout, "findById", () => query(payoutDoc));
  mock.method(EventRefund, "find", () => query([]));
  mock.method(EventCenterRefund, "find", () => query([]));
  mock.method(EventBooking, "find", () =>
    query([
      {
        _id: "b-scan",
        paymentReference: "MNB_SCAN_1",
        totalAmount: 115000,
        platformFeeAmount: 15000,
        organiserPayoutAmount: 100000,
        currency: "NGN",
        status: "ACTIVE",
        paymentStatus: "COMPLETED",
      },
    ]),
  );
  mock.method(UserEventTicket, "find", () =>
    query([
      { bookingId: "b-scan", status: "REDEEMED", ticketName: "VIP", ticketNumber: "T1" },
    ]),
  );
  mock.method(EventRefundBatch, "findOne", () => query(batchDoc));

  const res1 = {
    code: 200,
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
  };
  await eventPayoutsController.getEventPayoutDetail(
    { params: { id: oid }, managementStaff: { roles: ["finance_admin"] } },
    res1,
  );
  assert.equal(res1.code, 200);
  assert.equal(res1.body.data.relatedRefundBatch._id, "batch-1");
  assert.equal(res1.body.data.includedBookings[0].ticketCounts.redeemed, 1);

  mock.restoreAll();
  mock.method(EventRefundBatch, "findById", () => query(batchDoc));
  mock.method(EventBooking, "find", () =>
    query([
      {
        _id: "b-ref",
        paymentReference: "MNB_REF_1",
        totalAmount: 115000,
        platformFeeAmount: 15000,
        currency: "NGN",
        refund: { state: "PENDING", amountMinor: 100000 },
      },
    ]),
  );
  mock.method(EventPayout, "findOne", () => query(payoutDoc));
  mock.method(UserEventTicket, "find", () =>
    query([
      { bookingId: "b-scan", status: "REDEEMED" },
      { bookingId: "b-ref", status: "CANCELLED" },
    ]),
  );

  const res2 = {
    code: 200,
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
  };
  await escrowRefundBatchesController.getEventRefundBatchDetail(
    { params: { id: oid } },
    res2,
  );
  assert.equal(res2.code, 200);
  assert.equal(res2.body.data.relatedPayout._id, oid);
  assert.equal(res2.body.data.eventTicketSummary.redeemedTickets, 1);
  assert.equal(res2.body.data.eventTicketSummary.unscannedCancelledTickets, 1);
  assert.equal(res2.body.data.bookings[0].ticketCounts.refunded, 1);
});

test("stageEscrowEventRefunds routes non-transferred tickets to Paystack and transferred tickets to holder bank details", async () => {
  const eventDoc = { _id: oid, createdBy: "host", occurrence: 0 };
  const mixedBooking = {
    _id: "b-mixed-xfer",
    buyer: "orig-buyer",
    paymentStatus: "COMPLETED",
    settlementModel: "ESCROW",
    totalAmount: 230000,
    platformFeeAmount: 30000,
    organiserPayoutAmount: 200000,
    currency: "NGN",
    items: [{ ticketId: "t-tier", quantity: 2, pricePerUnit: 100000 }],
    async save() { return this; },
  };
  const keptTicket = {
    _id: "507f1f77bcf86cd799439021",
    bookingId: "b-mixed-xfer",
    ticketTypeId: "t-tier",
    owner: "orig-buyer",
    status: "UNREDEEMED",
    occurrence: 0,
    transferHistory: [],
  };
  const transferredTicket = {
    _id: "507f1f77bcf86cd799439022",
    bookingId: "b-mixed-xfer",
    ticketTypeId: "t-tier",
    owner: "new-holder",
    status: "UNREDEEMED",
    occurrence: 0,
    transferHistory: [{ fromUser: "orig-buyer", toUser: "new-holder" }],
  };

  mock.method(EventPayout, "find", () => query([]));
  mock.method(EventRefundBatch, "findOne", () => query(null));
  let createdBatch;
  mock.method(EventRefundBatch, "create", async (docs) => {
    createdBatch = { ...docs[0], _id: "batch-mixed" };
    return [createdBatch];
  });
  const ticketUpdates = [];
  mock.method(UserEventTicket, "updateOne", async (filter, update) => {
    ticketUpdates.push({ filter, update });
    return { modifiedCount: 1 };
  });

  const result = await stageEscrowEventRefunds({
    event: eventDoc,
    bookings: [mixedBooking],
    tickets: [keptTicket, transferredTicket],
    session: { s: true },
  });

  assert.equal(result.stagedBookings.length, 1);
  assert.equal(createdBatch.status, "PENDING_APPROVAL");
  assert.equal(createdBatch.totalBookings, 1);
  assert.equal(createdBatch.totalTickets, 1);
  assert.equal(createdBatch.totalRefundMinor, 100000);
  assert.equal(createdBatch.transferredTicketsCount, 1);
  assert.equal(createdBatch.transferredRefundMinor, 100000);
  assert.equal(mixedBooking.refund.state, "PENDING_APPROVAL");
  assert.equal(mixedBooking.refund.amountMinor, 100000);
  assert.equal(ticketUpdates.length, 1);
  assert.equal(ticketUpdates[0].filter._id, "507f1f77bcf86cd799439022");
  assert.equal(ticketUpdates[0].update.$set.escrowRefund.required, true);
  assert.equal(ticketUpdates[0].update.$set.escrowRefund.amountMinor, 100000);
  assert.equal(ticketUpdates[0].update.$set.escrowRefund.originalBuyer, "orig-buyer");
  assert.equal(
    ticketUpdates[0].update.$set.escrowRefund.status,
    "AWAITING_HOLDER_BANK_DETAILS",
  );
});

test("transferred-only escrow booking skips Paystack reversal, collects holder bank details, and completes batch after settlement", async () => {
  const userEventTicketController = require("../controllers/client/userEventTicket.controller");
  const escrowRefundBatchesController = require("../controllers/management/escrowRefundBatches.controller");
  const settlementReceipt = require("../services/management/settlementReceipt.service");

  const eventDoc = { _id: oid, createdBy: "host", occurrence: 0 };
  const booking = {
    _id: "b-xfer-only",
    buyer: "orig-buyer",
    paymentStatus: "COMPLETED",
    settlementModel: "ESCROW",
    totalAmount: 115000,
    platformFeeAmount: 15000,
    organiserPayoutAmount: 100000,
    currency: "NGN",
    items: [{ ticketId: "t-tier", quantity: 1, pricePerUnit: 100000 }],
    async save() { return this; },
  };
  const ticketDoc = {
    _id: oid2,
    eventId: oid,
    bookingId: "b-xfer-only",
    ticketTypeId: "t-tier",
    ticketNumber: "MNB-XFER-1",
    owner: "new-holder",
    status: "UNREDEEMED",
    occurrence: 0,
    transferHistory: [{ fromUser: "orig-buyer", toUser: "new-holder" }],
    escrowRefund: {},
    async save() { return this; },
  };

  mock.method(EventPayout, "find", () => query([]));
  mock.method(EventRefundBatch, "findOne", () => query(null));
  let createdBatch;
  mock.method(EventRefundBatch, "create", async (docs) => {
    createdBatch = { ...docs[0], _id: "batch-xfer-only" };
    return [createdBatch];
  });
  mock.method(UserEventTicket, "updateOne", async (_f, u) => {
    ticketDoc.escrowRefund = u.$set.escrowRefund;
    return { modifiedCount: 1 };
  });

  await stageEscrowEventRefunds({
    event: eventDoc,
    bookings: [booking],
    tickets: [ticketDoc],
    session: { s: true },
  });

  assert.equal(booking.status, "CANCELLED");
  assert.equal(booking.paymentResolutionRequired, false);
  assert.equal(booking.refund, undefined);
  assert.equal(createdBatch.status, "PROCESSING");
  assert.equal(createdBatch.totalBookings, 0);
  assert.equal(createdBatch.transferredTicketsCount, 1);

  // Holder submits bank details
  mock.method(UserEventTicket, "findOne", () => query(ticketDoc));
  mock.method(Adapter.prototype, "resolveBankAccount", async () => ({
    account_name: "New Holder",
    account_number: "0123456789",
  }));
  const bankRes = {
    code: 200,
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
  };
  await userEventTicketController.submitTransferredEscrowBankDetails(
    {
      params: { id: oid2 },
      user: { id: "new-holder" },
      body: { bankCode: "057", bankName: "Zenith Bank", accountNumber: "0123456789" },
    },
    bankRes,
  );
  assert.equal(bankRes.code, 200);
  assert.equal(ticketDoc.escrowRefund.status, "PENDING_MANAGEMENT_TRANSFER");
  assert.equal(ticketDoc.escrowRefund.bankDetails.accountName, "New Holder");

  // Management settles transferred ticket refund with receipt
  const cloudinary = require("../utils/cloudinary");
  mock.method(UserEventTicket, "findById", () => query(ticketDoc));
  mock.method(cloudinary, "config", () => ({
    cloud_name: "test-cloud",
    api_key: "test-key",
    api_secret: "test-secret",
  }));
  mock.method(cloudinary.uploader, "upload", async () => ({
    public_id: "management-receipts/escrow-transferred-tickets/test",
    format: "png",
  }));
  mock.method(settlementReceipt, "uploadManagementReceipt", async () => ({
    publicId: "management-receipts/escrow-transferred-tickets/test",
    format: "png",
    uploadedAt: new Date(),
  }));
  mock.method(require("../models/client/notificationOutbox.schema"), "bulkWrite", async () => ({ upsertedCount: 1 }));
  mock.method(require("../models/management/adminAuditLog.schema"), "create", async () => ({}));
  mock.method(EventBooking, "find", () => query([]));
  mock.method(UserEventTicket, "find", () => query([{ escrowRefund: { status: "SETTLED" } }]));
  let batchUpdate;
  mock.method(EventRefundBatch, "updateOne", async (_f, u) => {
    batchUpdate = u.$set;
    return { modifiedCount: 1 };
  });

  const settleRes = {
    code: 200,
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
  };
  await escrowRefundBatchesController.settleTransferredEscrowTicketRefund(
    {
      params: { ticketId: oid2 },
      managementStaff: { _id: "staff-1" },
      user: { id: "staff-1" },
      body: {
        settlementReference: "NIP-XFER-9999",
        notes: "Paid holder",
        receiptBase64: "data:image/png;base64,iVBORw0KGgo=",
      },
    },
    settleRes,
  );
  assert.equal(settleRes.code, 200);
  assert.equal(ticketDoc.escrowRefund.status, "SETTLED");
  assert.equal(batchUpdate.transferredSettledCount, 1);
  assert.equal(batchUpdate.status, "COMPLETED");
});

test("transferred escrow ticket Paystack transfer supports OTP initiate + finalize flow", async () => {
  const escrowRefundBatchesController = require("../controllers/management/escrowRefundBatches.controller");
  const oid2 = new mongoose.Types.ObjectId().toString();
  const batchId = new mongoose.Types.ObjectId().toString();
  const ticketDoc = {
    _id: oid2,
    ticketNumber: "EVT-XFER-OTP-1",
    eventId: new mongoose.Types.ObjectId().toString(),
    owner: "holder-otp-1",
    escrowRefund: {
      required: true,
      batchId,
      amountMinor: 10000,
      currency: "NGN",
      status: "PENDING_MANAGEMENT_TRANSFER",
      bankDetails: {
        bankName: "GTBank",
        bankCode: "058",
        accountName: "Holder One",
        accountNumber: "0123456789",
      },
      paystackTransfer: {},
    },
    save: async () => ticketDoc,
  };

  mock.method(UserEventTicket, "findById", () => query(ticketDoc));
  mock.method(Adapter.prototype, "createTransferRecipient", async () => ({
    recipient_code: "RCP_otp_test_1",
  }));
  mock.method(Adapter.prototype, "transferToOrganiser", async ({ amount, recipient, reference }) => {
    assert.equal(amount, 10000);
    assert.equal(recipient, "RCP_otp_test_1");
    assert.match(reference, /^evtxref-[a-f0-9]{24}$/);
    return { status: "otp", transfer_code: "TRF_otp_test_1", reference };
  });
  mock.method(Adapter.prototype, "finalizeTransfer", async ({ transferCode, otp }) => {
    assert.equal(transferCode, "TRF_otp_test_1");
    assert.equal(otp, "123456");
    return { status: "success", transfer_code: "TRF_otp_test_1" };
  });
  mock.method(require("../models/client/notificationOutbox.schema"), "bulkWrite", async () => ({ upsertedCount: 1 }));
  mock.method(require("../models/management/adminAuditLog.schema"), "create", async () => ({}));
  mock.method(EventBooking, "find", () => query([]));
  mock.method(UserEventTicket, "find", () => query([{ escrowRefund: { status: "SETTLED" } }]));
  let batchUpdate;
  mock.method(EventRefundBatch, "updateOne", async (_f, u) => {
    batchUpdate = u.$set;
    return { modifiedCount: 1 };
  });

  const makeRes = () => ({
    code: 200,
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
  });

  const initRes = makeRes();
  await escrowRefundBatchesController.initiateTransferredEscrowPaystackTransfer(
    { params: { ticketId: oid2 }, managementStaff: { _id: "staff-1" }, user: { id: "staff-1" } },
    initRes,
  );
  assert.equal(initRes.code, 200);
  assert.equal(initRes.body.data.requiresOtp, true);
  assert.equal(ticketDoc.escrowRefund.status, "TRANSFER_OTP_REQUIRED");
  assert.equal(ticketDoc.escrowRefund.paystackTransfer.transferCode, "TRF_otp_test_1");

  const finalRes = makeRes();
  await escrowRefundBatchesController.finalizeTransferredEscrowPaystackTransferOtp(
    {
      params: { ticketId: oid2 },
      managementStaff: { _id: "staff-1" },
      user: { id: "staff-1" },
      body: { otp: "123456" },
    },
    finalRes,
  );
  assert.equal(finalRes.code, 200);
  assert.equal(ticketDoc.escrowRefund.status, "SETTLED");
  assert.equal(ticketDoc.escrowRefund.settlementReference, `evtxref-${oid2.toLowerCase()}`);
  assert.equal(batchUpdate.transferredSettledCount, 1);
  assert.equal(batchUpdate.status, "COMPLETED");
});

test("transfer.success webhook settles TRANSFER_PENDING transferred escrow ticket", async () => {
  const oid2 = new mongoose.Types.ObjectId().toString();
  const batchId = new mongoose.Types.ObjectId().toString();
  const ref = `evtxref-${oid2.toLowerCase()}`;
  const ticketDoc = {
    _id: oid2,
    ticketNumber: "EVT-XFER-WH-1",
    eventId: new mongoose.Types.ObjectId().toString(),
    owner: "holder-wh-1",
    escrowRefund: {
      required: true,
      batchId,
      amountMinor: 10000,
      currency: "NGN",
      status: "TRANSFER_PENDING",
      paystackTransfer: { reference: ref, status: "pending" },
    },
    save: async () => ticketDoc,
  };

  const VenuePayout = require("../models/client/venuePayout.schema");
  const EventPayout = require("../models/client/eventPayout.schema");
  mock.method(VenuePayout, "updateOne", async () => ({ matchedCount: 0 }));
  mock.method(EventPayout, "updateOne", async () => ({ matchedCount: 0 }));
  mock.method(UserEventTicket, "findOne", () => query(ticketDoc));
  mock.method(require("../models/client/notificationOutbox.schema"), "bulkWrite", async () => ({ upsertedCount: 1 }));
  mock.method(EventBooking, "find", () => query([]));
  mock.method(UserEventTicket, "find", () => query([{ escrowRefund: { status: "SETTLED" } }]));
  let batchUpdate;
  mock.method(EventRefundBatch, "updateOne", async (_f, u) => {
    batchUpdate = u.$set;
    return { modifiedCount: 1 };
  });
  mock.method(Adapter.prototype, "validateWebhookSignature", () => true);

  const webhookController = require("../controllers/client/paymentWebhook.controller");
  const res = {
    code: 200,
    status(c) { this.code = c; return this; },
    send(b) { this.body = b; return this; },
  };
  await webhookController.handlePaymentWebhook(
    {
      rawBody: Buffer.from("{}"),
      headers: { "x-paystack-signature": "sig" },
      body: { event: "transfer.success", data: { reference: ref, status: "success" } },
    },
    res,
  );
  assert.equal(res.code, 200);
  assert.equal(ticketDoc.escrowRefund.status, "SETTLED");
  assert.equal(ticketDoc.escrowRefund.settlementReference, ref);
  assert.equal(batchUpdate.status, "COMPLETED");
});

test("syncHoldingEventPayouts re-opens legacy auto-CANCELLED payout into FROZEN when retained escrow remains, but respects management cancellations", async () => {
  const eventAutoId = new mongoose.Types.ObjectId().toString();
  const eventAdminId = new mongoose.Types.ObjectId().toString();
  const booking1 = {
    _id: new mongoose.Types.ObjectId().toString(),
    eventId: eventAutoId,
    occurrence: 0,
    currency: "NGN",
    totalAmount: 115000,
    platformFeeAmount: 15000,
    organiserPayoutAmount: 100000,
    payoutDestination: {
      bankName: "GTBank",
      bankCode: "058",
      accountName: "Host One",
      accountNumber: "0123456789",
    },
  };
  const booking2 = {
    _id: new mongoose.Types.ObjectId().toString(),
    eventId: eventAdminId,
    occurrence: 0,
    currency: "NGN",
    totalAmount: 115000,
    platformFeeAmount: 15000,
    organiserPayoutAmount: 100000,
    payoutDestination: {
      bankName: "GTBank",
      bankCode: "058",
      accountName: "Host Two",
      accountNumber: "0987654321",
    },
  };

  mock.method(EventSettings, "getSingleton", async () => ({
    escrow: { releaseDelayHours: 24 },
  }));
  mock.method(EventBooking, "find", () => query([booking1, booking2]));
  mock.method(Event, "findById", (id) =>
    query({
      _id: id,
      createdBy: "org-1",
      status: "CANCELLED",
      occurrence: 0,
      schedule: { start: new Date(Date.now() - 86400000), end: new Date(Date.now() - 3600000) },
    }),
  );
  mock.method(EventPayout, "findOne", ({ event }) => {
    if (String(event) === eventAutoId) {
      return query({
        _id: "ep-auto",
        reference: `evpay-${eventAutoId}-0`,
        status: "CANCELLED",
        lastError: "",
      });
    }
    return query({
      _id: "ep-admin",
      reference: `evpay-${eventAdminId}-0`,
      status: "CANCELLED",
      lastError: "Cancelled by management: duplicate payout",
    });
  });
  const updates = [];
  mock.method(EventPayout, "updateOne", async (filter, update) => {
    updates.push({ filter, update });
    return { modifiedCount: 1 };
  });
  mock.method(EventPayout, "find", () => query([]));

  const res = await syncHoldingEventPayouts();
  assert.equal(res.synced, 1);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].filter._id, "ep-auto");
  assert.equal(updates[0].update.$set.status, "FROZEN");
  assert.equal(updates[0].update.$set.amountMinor, 100000);
});

test("initiateEventPayoutTransfer (OTP) + finalizeEventPayoutTransfer settles EventPayout to SUCCESS", async () => {
  const payoutId = new mongoose.Types.ObjectId().toString();
  const eventId = new mongoose.Types.ObjectId().toString();
  const payoutDoc = {
    _id: payoutId,
    event: eventId,
    occurrence: 0,
    organiser: new mongoose.Types.ObjectId().toString(),
    reference: `evpay-${eventId}-0`,
    amountMinor: 100000,
    grossMinor: 115000,
    platformFeeMinor: 15000,
    bookingCount: 1,
    bookingIds: [],
    currency: "NGN",
    destination: {
      bankName: "GTBank",
      bankCode: "058",
      accountName: "Host One",
      accountNumber: "0123456789",
    },
    status: "READY",
    attemptHistory: [],
    save: async () => payoutDoc,
  };

  mock.method(EventPayout, "findById", () => query(payoutDoc));
  mock.method(Event, "findById", () => query({ _id: eventId, status: "PUBLISHED" }));

  const mockGateway = {
    createTransferRecipient: async () => ({ recipient_code: "RCP_evp_1" }),
    transferToOrganiser: async ({ amount, recipient, reference }) => {
      assert.equal(amount, 100000);
      assert.equal(recipient, "RCP_evp_1");
      assert.match(reference, /^evpay_[a-f0-9]{12}_[a-z0-9]+$/);
      return { status: "otp", transfer_code: "TRF_evp_otp_1", reference };
    },
    finalizeTransfer: async ({ transferCode, otp }) => {
      assert.equal(transferCode, "TRF_evp_otp_1");
      assert.equal(otp, "654321");
      return { status: "success", transfer_code: "TRF_evp_otp_1" };
    },
  };

  const init = await initiateEventPayoutTransfer(payoutId, {
    actorId: "staff-1",
    gateway: mockGateway,
  });
  assert.equal(init.requiresOtp, true);
  assert.equal(payoutDoc.status, "PENDING");
  assert.equal(payoutDoc.providerStatus, "otp");
  assert.equal(payoutDoc.providerTransferCode, "TRF_evp_otp_1");

  await finalizeEventPayoutTransfer(payoutId, {
    otp: "654321",
    actorId: "staff-1",
    gateway: mockGateway,
  });
  assert.equal(payoutDoc.status, "SUCCESS");
  assert.equal(payoutDoc.settlementReference, payoutDoc.reference);
  assert.ok(payoutDoc.settledAt instanceof Date);
});

test("syncHoldingEventPayouts honors per-payout releaseDelayHoursOverride over global setting", async () => {
  const eventId = new mongoose.Types.ObjectId().toString();
  const eventIdDefault = new mongoose.Types.ObjectId().toString();
  const end = new Date("2030-05-01T18:00:00.000Z");

  mock.method(EventSettings, "getSingleton", async () => ({
    escrow: { releaseDelayHours: 24 },
  }));

  mock.method(EventBooking, "find", () =>
    query([
      {
        _id: new mongoose.Types.ObjectId().toString(),
        eventId,
        occurrence: 0,
        currency: "NGN",
        totalAmount: 100000,
        platformFeeAmount: 10000,
        organiserPayoutAmount: 90000,
        payoutDestination: { bankCode: "058", accountNumber: "0123456789" },
      },
      {
        _id: new mongoose.Types.ObjectId().toString(),
        eventId: eventIdDefault,
        occurrence: 0,
        currency: "NGN",
        totalAmount: 100000,
        platformFeeAmount: 10000,
        organiserPayoutAmount: 90000,
        payoutDestination: { bankCode: "058", accountNumber: "0123456789" },
      },
    ]),
  );

  mock.method(Event, "findById", (id) =>
    query({
      _id: id,
      createdBy: oid,
      status: "COMPLETED",
      occurrence: 0,
      schedule: { to: end },
    }),
  );

  mock.method(EventPayout, "findOne", (filter) =>
    query(
      filter.event === eventId
        ? { _id: "ep-override", status: "HOLDING", releaseDelayHoursOverride: 12 }
        : { _id: "ep-default", status: "HOLDING", releaseDelayHoursOverride: null },
    ),
  );

  const updates = [];
  mock.method(EventPayout, "updateOne", async (filter, update) => {
    updates.push({ filter, update });
    return { modifiedCount: 1 };
  });
  mock.method(EventPayout, "find", () => query([]));

  const res = await syncHoldingEventPayouts();
  assert.equal(res.synced, 2);
  const overrideUpdate = updates.find((u) => u.filter._id === "ep-override");
  const defaultUpdate = updates.find((u) => u.filter._id === "ep-default");
  assert.equal(
    overrideUpdate.update.$set.releaseEligibleAt.toISOString(),
    "2030-05-02T06:00:00.000Z",
  );
  assert.equal(
    defaultUpdate.update.$set.releaseEligibleAt.toISOString(),
    "2030-05-02T18:00:00.000Z",
  );
});

test("setEventPayoutReleaseDelay recomputes eligibility, promotes when due, resets on null, and rejects invalid states/inputs", async () => {
  const payoutId = new mongoose.Types.ObjectId().toString();
  const eventId = new mongoose.Types.ObjectId().toString();
  const endedSixHoursAgo = new Date(Date.now() - 6 * 3600000);

  mock.method(EventSettings, "getSingleton", async () => ({
    escrow: { releaseDelayHours: 24 },
  }));

  const payoutDoc = {
    _id: payoutId,
    event: eventId,
    reference: `evpay-${eventId}-0`,
    status: "HOLDING",
    releaseDelayHoursOverride: null,
    releaseEligibleAt: new Date(endedSixHoursAgo.getTime() + 24 * 3600000),
    attemptHistory: [],
    save: async () => payoutDoc,
  };

  mock.method(EventPayout, "findById", () => query(payoutDoc));
  mock.method(Event, "findById", () =>
    query({ _id: eventId, status: "COMPLETED", schedule: { to: endedSixHoursAgo } }),
  );

  // Reject invalid values
  for (const invalid of [-1, 337, "bad", "", true, undefined]) {
    await assert.rejects(
      () => setEventPayoutReleaseDelay(payoutId, { releaseDelayHours: invalid }),
      (err) => err.statusCode === 400,
    );
  }

  // Shorten to 12h -> still in the future, stays HOLDING
  const r1 = await setEventPayoutReleaseDelay(payoutId, {
    releaseDelayHours: 12,
    actorId: "staff-1",
    reason: "Half window",
  });
  assert.equal(r1.promotedToReady, false);
  assert.equal(r1.effectiveDelayHours, 12);
  assert.equal(payoutDoc.status, "HOLDING");
  assert.equal(payoutDoc.releaseDelayHoursOverride, 12);
  assert.equal(
    payoutDoc.releaseEligibleAt.getTime(),
    endedSixHoursAgo.getTime() + 12 * 3600000,
  );
  assert.equal(payoutDoc.attemptHistory.length, 1);

  // Reset to platform default (null) -> 24h
  const r2 = await setEventPayoutReleaseDelay(payoutId, {
    releaseDelayHours: null,
    actorId: "staff-1",
  });
  assert.equal(r2.promotedToReady, false);
  assert.equal(r2.effectiveDelayHours, 24);
  assert.equal(payoutDoc.releaseDelayHoursOverride, null);
  assert.equal(
    payoutDoc.releaseEligibleAt.getTime(),
    endedSixHoursAgo.getTime() + 24 * 3600000,
  );

  // Shorten to 4h (past due) -> immediately promoted to READY
  const r3 = await setEventPayoutReleaseDelay(payoutId, {
    releaseDelayHours: 4,
    actorId: "staff-1",
  });
  assert.equal(r3.promotedToReady, true);
  assert.equal(payoutDoc.status, "READY");

  // Once READY, adjusting release delay is rejected with 409
  await assert.rejects(
    () => setEventPayoutReleaseDelay(payoutId, { releaseDelayHours: 16 }),
    (err) => err.statusCode === 409,
  );
});
