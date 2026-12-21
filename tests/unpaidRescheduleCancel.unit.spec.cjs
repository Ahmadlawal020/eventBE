process.env.QR_SIGNING_SECRET = "isolated-unpaid-reschedule-cancel-test-key";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Venue = require("../models/client/eventCenter.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const BookingOperations = require("../models/client/bookingOperations.schema");
const refundNotifications = require("../services/eventCenterRefundNotifications.service");
const manualRefundSettlement = require("../services/manualRefundSettlement.service");
const { venueMoneyBreakdown } = require("../services/venueMoney.service");
const { adjustedRefund } = require("../services/venueCancellation.service");
const { applyOperation } = require("../services/bookingOperations.service");

const baseBooking = {
  _id: "507f1f77bcf86cd799439011",
  eventCenter: "507f1f77bcf86cd799439012",
  status: "ACTIVE",
  paymentStatus: "COMPLETED",
  subtotalPrice: { amount: 100 },
  totalPrice: { amount: 110 },
};

function withStubbedOpsRecord(record, fn) {
  const originalFindById = BookingOperations.findById;
  BookingOperations.findById = () => ({
    session() {
      return this;
    },
    lean: async () => record,
  });
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      BookingOperations.findById = originalFindById;
    });
}

test("adjustedRefund allows cancellation when record.refunds only has an unprepared APPROVED refund", async () => {
  const amount = await withStubbedOpsRecord(
    {
      rescheduleAdjustment: true,
      payments: [],
      refunds: [{ id: "ref-1", amountMinor: 2000, status: "APPROVED" }],
    },
    () => adjustedRefund(baseBooking),
  );
  assert.equal(amount, 10000);
});

test("adjustedRefund allows cancellation when record.refunds has a CANCELLED refund", async () => {
  const amount = await withStubbedOpsRecord(
    {
      rescheduleAdjustment: true,
      payments: [],
      refunds: [
        {
          id: "ref-1",
          amountMinor: 2000,
          status: "CANCELLED",
          cancellationReason: "Unpaid refund approval cancelled",
        },
      ],
    },
    () => adjustedRefund(baseBooking),
  );
  assert.equal(amount, 10000);
});

test("adjustedRefund blocks cancellation with 409 when an APPROVED refund is prepared (settlement.id without receipt)", async () => {
  await assert.rejects(
    () =>
      withStubbedOpsRecord(
        {
          rescheduleAdjustment: true,
          payments: [],
          refunds: [
            {
              id: "ref-1",
              amountMinor: 2000,
              status: "APPROVED",
              settlement: { id: "settle-1", method: "BANK_TRANSFER" },
            },
          ],
        },
        () => adjustedRefund(baseBooking),
      ),
    (err) =>
      err?.statusCode === 409 &&
      err.message === "Finish or cancel the prepared reschedule refund before cancelling.",
  );
});

test("adjustedRefund blocks cancellation with 409 when a refund has an uploaded receipt or status SENT", async () => {
  for (const refund of [
    {
      id: "ref-proof",
      amountMinor: 2000,
      status: "APPROVED",
      settlement: { id: "settle-1", method: "BANK_TRANSFER" },
      receipt: { uploadedAt: new Date("2030-05-01"), publicId: "pub-1", settlementId: "settle-1" },
    },
    {
      id: "ref-sent",
      amountMinor: 2000,
      status: "SENT",
      settlement: { id: "settle-2", method: "BANK_TRANSFER" },
    },
  ]) {
    await assert.rejects(
      () =>
        withStubbedOpsRecord(
          {
            rescheduleAdjustment: true,
            payments: [],
            refunds: [refund],
          },
          () => adjustedRefund(baseBooking),
        ),
      (err) =>
        err?.statusCode === 409 &&
        err.message === "Complete the outstanding reschedule refund before cancelling.",
    );
  }
});

test("applyOperation returns CANCELLED refund amount back to available REFUND_APPROVE balance and blocks REFUND_CONFIRM and REFUND payment on CANCELLED refunds", () => {
  const manualBooking = {
    _id: "manual-1",
    bookingId: "manual-1",
    bookingType: "MANUAL",
    status: "CANCELLED",
    paymentStatus: "COMPLETED",
    totalPrice: { amount: 100, currency: "NGN" },
  };
  const record = {
    openingPaidMinor: 10000,
    payments: [],
    refunds: [
      {
        id: "ref-cancelled",
        amountMinor: 3000,
        reason: "Reschedule",
        status: "CANCELLED",
        settlement: undefined,
      },
    ],
    handovers: [],
    audit: [],
  };

  // Full 100.00 (10000 minor) is available because ref-cancelled is CANCELLED
  const next = applyOperation(
    manualBooking,
    record,
    { action: "REFUND_APPROVE", id: "refund-combined-1", amount: 100, reason: "Combined cancellation refund" },
    "actor-1",
  );
  assert.equal(next.refunds.length, 2);
  assert.equal(next.refunds[1].amountMinor, 10000);
  assert.equal(next.refunds[1].status, "APPROVED");

  assert.throws(
    () =>
      applyOperation(
        manualBooking,
        record,
        { action: "REFUND_CONFIRM", refundId: "ref-cancelled" },
        "actor-1",
      ),
    (err) => err?.status === 409 && err.message === "This refund was cancelled.",
  );

  assert.throws(
    () =>
      applyOperation(
        manualBooking,
        record,
        {
          action: "PAYMENT",
          id: "refund-pay-1",
          refundId: "ref-cancelled",
          kind: "REFUND",
          amount: 30,
          method: "BANK_TRANSFER",
          reason: "Reschedule",
        },
        "actor-1",
      ),
    (err) => err?.status === 409,
  );
});

function withStubbedSettlementEnv(record, fn, bookingDoc = null) {
  const venueId = "507f1f77bcf86cd799439012";
  const actorId = "507f1f77bcf86cd799439099";
  const venue = {
    _id: venueId,
    venueName: "Grand Hall",
    createdBy: actorId,
    coOrganisers: [],
  };
  const origTransaction = mongoose.connection.transaction;
  const origVenueFindById = Venue.findById;
  const origVenueUpdateOne = Venue.updateOne;
  const origOpsFindById = BookingOperations.findById;
  const origQueueNotices = refundNotifications.queueNotices;
  const origBookingFindOne = EventCenterBooking.findOne;
  const origBookingExists = EventCenterBooking.exists;

  record.save = async () => record;
  mongoose.connection.transaction = async (work) => work({});
  Venue.findById = () => ({
    session() { return this; },
    lean: async () => venue,
  });
  Venue.updateOne = async () => ({ acknowledged: true });
  BookingOperations.findById = () => ({
    session: async () => record,
  });
  EventCenterBooking.findOne = () => ({
    lean: async () => bookingDoc,
  });
  EventCenterBooking.exists = () => ({
    session: async () => false,
  });
  refundNotifications.queueNotices = async () => {};

  return Promise.resolve()
    .then(() => fn({ venueId, actorId }))
    .finally(() => {
      mongoose.connection.transaction = origTransaction;
      Venue.findById = origVenueFindById;
      Venue.updateOne = origVenueUpdateOne;
      BookingOperations.findById = origOpsFindById;
      EventCenterBooking.findOne = origBookingFindOne;
      EventCenterBooking.exists = origBookingExists;
      refundNotifications.queueNotices = origQueueNotices;
    });
}

test("manualRefundSettlement CANCEL_REFUND cancels unprepared APPROVED refund with default reason and records audit metadata", async () => {
  const record = {
    _id: "507f1f77bcf86cd799439012:manual-1",
    eventCenter: "507f1f77bcf86cd799439012",
    bookingId: "manual-1",
    revision: 2,
    refunds: [{ id: "ref-1", amountMinor: 5000, reason: "Reschedule", status: "APPROVED" }],
    audit: [],
  };

  await withStubbedSettlementEnv(record, async ({ venueId, actorId }) => {
    const details = await manualRefundSettlement.update(venueId, "manual-1", actorId, {
      action: "CANCEL_REFUND",
      refundId: "ref-1",
      confirmNoPayment: true,
      expectedRevision: 2,
    });
    assert.equal(details.refunds[0].status, "CANCELLED");
    assert.equal(details.refunds[0].cancellationReason, "Unpaid refund approval cancelled");
    assert.ok(details.refunds[0].cancelledAt);
    assert.equal(record.refunds[0].cancelledBy, actorId);
    assert.equal(record.revision, 3);
  });
});

test("manualRefundSettlement CANCEL_REFUND on prepared APPROVED refund requires reason, clears settlement, and unlocks BANK_DETAILS", async () => {
  const record = {
    _id: "507f1f77bcf86cd799439012:manual-2",
    eventCenter: "507f1f77bcf86cd799439012",
    bookingId: "manual-2",
    revision: 1,
    refundAccount: { accountName: "Old Name", accountNumber: "0123456789", bankCode: "058" },
    refunds: [
      {
        id: "ref-2",
        amountMinor: 5000,
        reason: "Reschedule",
        status: "APPROVED",
        settlement: { id: "settle-1", method: "BANK_TRANSFER" },
      },
    ],
    audit: [],
  };

  await withStubbedSettlementEnv(record, async ({ venueId, actorId }) => {
    await assert.rejects(
      () =>
        manualRefundSettlement.update(venueId, "manual-2", actorId, {
          action: "CANCEL_REFUND",
          refundId: "ref-2",
          confirmNoPayment: true,
          reason: "   ",
          expectedRevision: 1,
        }),
      (err) => err?.status === 409 && /Record a reason/.test(err.message),
    );

    const details = await manualRefundSettlement.update(venueId, "manual-2", actorId, {
      action: "CANCEL_REFUND",
      refundId: "ref-2",
      confirmNoPayment: true,
      reason: "Combining with cancellation refund",
      expectedRevision: 1,
    });
    assert.equal(details.refunds[0].status, "CANCELLED");
    assert.equal(details.refunds[0].settlement, undefined);
    assert.equal(details.refunds[0].cancellationReason, "Combining with cancellation refund");

    // Bank details can now be updated because the refund is CANCELLED
    const updated = await manualRefundSettlement.update(venueId, "manual-2", actorId, {
      action: "BANK_DETAILS",
      accountName: "New Name",
      accountNumber: "9876543210",
      bankCode: "058",
      expectedRevision: 2,
    });
    assert.equal(updated.account.accountName, "New Name");
  });
});

test("manualRefundSettlement CANCEL_REFUND allows cancelling an unpaid APPROVED refund with uploaded proof when reason is given, and still rejects SENT or CANCELLED", async () => {
  const withProof = {
    _id: "507f1f77bcf86cd799439012:manual-3p",
    eventCenter: "507f1f77bcf86cd799439012",
    bookingId: "manual-3p",
    revision: 1,
    refunds: [
      {
        id: "ref-proof",
        amountMinor: 5000,
        status: "APPROVED",
        settlement: { id: "s1", method: "BANK_TRANSFER" },
        receipt: { uploadedAt: new Date("2030-05-01"), publicId: "pub-1", settlementId: "s1" },
      },
    ],
    audit: [],
  };
  await withStubbedSettlementEnv(withProof, async ({ venueId, actorId }) => {
    await assert.rejects(
      () =>
        manualRefundSettlement.update(venueId, "manual-3p", actorId, {
          action: "CANCEL_REFUND",
          refundId: "ref-proof",
          confirmNoPayment: true,
          reason: "   ",
          expectedRevision: 1,
        }),
      (err) => err?.status === 409,
    );
    const details = await manualRefundSettlement.update(venueId, "manual-3p", actorId, {
      action: "CANCEL_REFUND",
      refundId: "ref-proof",
      confirmNoPayment: true,
      reason: "Transfer bounced",
      expectedRevision: 1,
    });
    assert.equal(details.refunds[0].status, "CANCELLED");
    assert.equal(details.refunds[0].settlement, undefined);
    assert.equal(details.refunds[0].receipt, undefined);
  });

  for (const refund of [
    { id: "ref-sent", amountMinor: 5000, status: "SENT" },
    { id: "ref-cancelled", amountMinor: 5000, status: "CANCELLED" },
  ]) {
    const record = {
      _id: "507f1f77bcf86cd799439012:manual-3",
      eventCenter: "507f1f77bcf86cd799439012",
      bookingId: "manual-3",
      revision: 1,
      refunds: [refund],
      audit: [],
    };
    await withStubbedSettlementEnv(record, async ({ venueId, actorId }) => {
      await assert.rejects(
        () =>
          manualRefundSettlement.update(venueId, "manual-3", actorId, {
            action: "CANCEL_REFUND",
            refundId: refund.id,
            confirmNoPayment: true,
            reason: "Attempt cancel",
            expectedRevision: 1,
          }),
        (err) => err?.status === 409,
      );
    });
  }
});

test("manualRefundSettlement blocks BANK_DETAILS and PREPARE on cancelled platform bookings while allowing CANCEL_REFUND on legacy prepared refunds", async () => {
  const platformBookingId = "507f1f77bcf86cd799439022";
  const cancelledPlatformBooking = {
    _id: platformBookingId,
    eventCenter: "507f1f77bcf86cd799439012",
    status: "CANCELLED",
    totalPrice: { amount: 200, currency: "NGN" },
  };
  const record = {
    _id: `507f1f77bcf86cd799439012:${platformBookingId}`,
    eventCenter: "507f1f77bcf86cd799439012",
    bookingId: platformBookingId,
    rescheduleAdjustment: true,
    revision: 1,
    refundAccount: { accountName: "Guest", accountNumber: "0123456789", bankCode: "058" },
    refunds: [
      {
        id: "ref-legacy-prepared",
        amountMinor: 5000,
        reason: "Reschedule",
        status: "APPROVED",
        settlement: { id: "settle-legacy", method: "BANK_TRANSFER" },
      },
    ],
    audit: [],
  };

  await withStubbedSettlementEnv(
    record,
    async ({ venueId, actorId }) => {
      await assert.rejects(
        () =>
          manualRefundSettlement.update(venueId, platformBookingId, actorId, {
            action: "PREPARE",
            refundId: "ref-legacy-prepared",
            method: "BANK_TRANSFER",
            expectedRevision: 1,
          }),
        (err) => err?.status === 409 && /cancelled/i.test(err.message),
      );

      // Cancel the legacy prepared refund -> still permitted
      const cancelled = await manualRefundSettlement.update(venueId, platformBookingId, actorId, {
        action: "CANCEL_REFUND",
        refundId: "ref-legacy-prepared",
        confirmNoPayment: true,
        reason: "Cancelling stale reschedule refund",
        expectedRevision: 1,
      });
      assert.equal(cancelled.refunds[0].status, "CANCELLED");

      // Now that no APPROVED/SENT refund remains, BANK_DETAILS is blocked for the cancelled platform booking
      await assert.rejects(
        () =>
          manualRefundSettlement.update(venueId, platformBookingId, actorId, {
            action: "BANK_DETAILS",
            accountName: "Guest",
            accountNumber: "0123456789",
            bankCode: "058",
            expectedRevision: 2,
          }),
        (err) => err?.status === 409 && /cancelled/i.test(err.message),
      );
    },
    cancelledPlatformBooking,
  );
});

test("venueMoneyBreakdown classifies cancelled manual booking refunds under cancellationRefunds rather than rescheduleRefunds", () => {
  const cancelledManualNonRescheduled = {
    _id: "manual-cancel-only",
    bookingId: "manual-cancel-only",
    bookingType: "MANUAL",
    status: "CANCELLED",
    totalPrice: { amount: 200, currency: "NGN" },
    depositAmount: 200,
    paymentStatus: "COMPLETED",
  };
  const cancelOnlyOp = {
    bookingId: "manual-cancel-only",
    openingPaidMinor: 20000,
    rescheduleAdjustment: false,
    payments: [{ kind: "REFUND", amountMinor: 5000 }],
    refunds: [{ id: "r1", status: "CONFIRMED", amountMinor: 5000 }],
  };

  const cancelledManualRescheduled = {
    _id: "manual-resched-cancel",
    bookingId: "manual-resched-cancel",
    bookingType: "MANUAL",
    status: "CANCELLED",
    totalPrice: { amount: 300, currency: "NGN" },
    depositAmount: 300,
    paymentStatus: "COMPLETED",
  };
  const reschedCancelOp = {
    bookingId: "manual-resched-cancel",
    openingPaidMinor: 30000,
    rescheduleAdjustment: true,
    agreedPrice: { amount: 220, currency: "NGN" },
    payments: [{ kind: "REFUND", amountMinor: 8000 }],
    refunds: [{ id: "r2", status: "CONFIRMED", amountMinor: 8000 }],
  };

  const [row] = venueMoneyBreakdown(
    [],
    [],
    [cancelledManualNonRescheduled, cancelledManualRescheduled],
    [cancelOnlyOp, reschedCancelOp],
  );

  // cancelOnly: 50 sent/confirmed -> cancellationRefunds; remaining 150 owed -> cancellationRefundsOwed
  // reschedCancel: 80 sent/confirmed -> rescheduleRefunds; remaining 220 owed -> cancellationRefundsOwed
  assert.equal(row.manualBookingsReceived, 500);
  assert.equal(row.cancellationRefundsSent, 50);
  assert.equal(row.cancellationRefundsConfirmed, 50);
  assert.equal(row.rescheduleRefundsSent, 80);
  assert.equal(row.rescheduleRefundsConfirmed, 80);
  assert.equal(row.cancellationRefundsOwed, 370);
  assert.equal(row.rescheduleRefundsOwed, 0);
  assert.equal(row.totalRefundsSent, 130);
  assert.equal(row.totalRefundsConfirmed, 130);
  assert.equal(row.totalRefundsOwed, 370);
  assert.equal(row.netOrganiserEarnings, 370);
});
