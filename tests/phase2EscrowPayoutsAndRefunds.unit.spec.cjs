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
const OperationalAlert = require("../models/client/operationalAlert.schema");
const Adapter = require("../services/payment/adapters/paystack.adapter");

const {
  computeEventReleaseEligibleAt,
  buildEventPayoutReference,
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
  assert.equal(booking.refund.state, "QUEUED");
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
