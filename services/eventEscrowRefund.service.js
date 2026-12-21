const { randomUUID } = require("crypto");
const mongoose = require("mongoose");
const EventBooking = require("../models/client/eventBooking.schema");
const EventPayout = require("../models/client/eventPayout.schema");
const EventRefundBatch = require("../models/client/eventRefundBatch.schema");
const { getPaymentGateway } = require("./payment");

const fail = (message, statusCode = 400) =>
  Object.assign(new Error(message), { statusCode });

function computeEscrowBookingRefundMinor(
  booking,
  eligibleTicketCount = null,
  totalTicketCount = null,
) {
  const totalAmount = Math.max(0, Math.round(Number(booking.totalAmount || 0)));
  const platformFee = Math.max(
    0,
    Math.round(Number(booking.platformFeeAmount || 0)),
  );
  // Confirmed rule: refund ticket price minus platform fee.
  // organiserPayoutAmount already equals ticket price minus platform fee when present;
  // otherwise derive totalAmount - platformFeeAmount (clamped to [0, totalAmount]).
  const baseNet = Number.isFinite(booking.organiserPayoutAmount)
    ? Math.max(0, Math.round(booking.organiserPayoutAmount))
    : Math.max(0, totalAmount - platformFee);
  const capped = Math.min(baseNet, totalAmount);

  if (
    eligibleTicketCount !== null &&
    totalTicketCount !== null &&
    totalTicketCount > 0 &&
    eligibleTicketCount < totalTicketCount
  ) {
    if (eligibleTicketCount <= 0) return 0;
    return Math.round((capped * eligibleTicketCount) / totalTicketCount);
  }
  return capped;
}

async function stageEscrowEventRefunds({ event, bookings, tickets = [], session = null }) {
  if (!Array.isArray(bookings) || !bookings.length) {
    return { stagedBookings: [], batches: [], fallbackManualBookings: [] };
  }

  const occurrence = event.occurrence || 0;
  const payoutQuery = EventPayout.find({ event: event._id, occurrence });
  const existingPayouts = session && payoutQuery.session
    ? await payoutQuery.session(session)
    : await payoutQuery;

  const alreadyDisbursedCurrencies = new Set();
  for (const p of existingPayouts || []) {
    if (["HOLDING", "READY", "FROZEN"].includes(p.status)) {
      p.status = "CANCELLED";
      await p.save(session ? { session } : {});
    } else if (["SUBMITTING", "PENDING", "SUCCESS"].includes(p.status)) {
      alreadyDisbursedCurrencies.add(String(p.currency || "NGN").toUpperCase());
    }
  }

  const now = new Date();
  const stagedBookings = [];
  const fallbackManualBookings = [];
  const batchGroups = new Map();

  for (const booking of bookings) {
    const currency = String(booking.currency || "NGN").toUpperCase();
    if (alreadyDisbursedCurrencies.has(currency)) {
      fallbackManualBookings.push(booking);
      continue;
    }

    const bookingTickets = tickets.filter(
      (t) =>
        String(t.bookingId) === String(booking._id) &&
        (t.occurrence || 0) === occurrence,
    );
    const eligibleTickets = bookingTickets.filter(
      (t) => t.status === "UNREDEEMED" && !t.refundHold,
    );

    const hasTicketRecords = bookingTickets.length > 0;
    if (hasTicketRecords && eligibleTickets.length === 0) continue;

    const refundMinor = computeEscrowBookingRefundMinor(
      booking,
      hasTicketRecords ? eligibleTickets.length : null,
      hasTicketRecords ? bookingTickets.length : null,
    );
    if (refundMinor <= 0) continue;

    let group = batchGroups.get(currency);
    if (!group) {
      group = {
        currency,
        bookings: [],
        totalTickets: 0,
        totalRefundMinor: 0,
      };
      batchGroups.set(currency, group);
    }
    group.bookings.push({ booking, refundMinor });
    group.totalTickets += hasTicketRecords
      ? eligibleTickets.length
      : (booking.items || []).reduce((sum, i) => sum + Number(i.quantity || 0), 0);
    group.totalRefundMinor += refundMinor;
  }

  const batches = [];
  for (const group of batchGroups.values()) {
    const existingBatchQuery = EventRefundBatch.findOne({
      eventId: event._id,
      occurrence,
      currency: group.currency,
    });
    let batch = session && existingBatchQuery.session
      ? await existingBatchQuery.session(session)
      : await existingBatchQuery;

    if (!batch) {
      const [created] = await EventRefundBatch.create(
        [
          {
            eventId: event._id,
            occurrence,
            organiser: event.createdBy,
            status: "PENDING_APPROVAL",
            currency: group.currency,
            totalBookings: group.bookings.length,
            totalTickets: group.totalTickets,
            totalRefundMinor: group.totalRefundMinor,
          },
        ],
        session ? { session } : {},
      );
      batch = created;
    } else {
      batch.totalBookings = (batch.totalBookings || 0) + group.bookings.length;
      batch.totalTickets = (batch.totalTickets || 0) + group.totalTickets;
      batch.totalRefundMinor =
        (batch.totalRefundMinor || 0) + group.totalRefundMinor;
      await batch.save(session ? { session } : {});
    }
    batches.push(batch);

    for (const { booking, refundMinor } of group.bookings) {
      booking.status = "CANCELLED";
      booking.paymentResolutionRequired = true;
      booking.refund = {
        state: "PENDING_APPROVAL",
        requestedAt: now,
        amountMinor: refundMinor,
        attempts: 0,
        batchId: batch._id,
      };
      if (typeof booking.save === "function") {
        await booking.save(session ? { session } : {});
      } else {
        await EventBooking.updateOne(
          { _id: booking._id },
          {
            $set: {
              status: "CANCELLED",
              paymentResolutionRequired: true,
              refund: booking.refund,
            },
          },
          session ? { session } : {},
        );
      }
      stagedBookings.push(booking);
    }
  }

  return { stagedBookings, batches, fallbackManualBookings };
}

async function triggerEventRefundBatch(batchId, staffId, { notes } = {}) {
  const cleanNotes =
    typeof notes === "string" ? notes.trim().slice(0, 2000) : undefined;
  const batch = await EventRefundBatch.findOneAndUpdate(
    { _id: batchId, status: "PENDING_APPROVAL" },
    {
      $set: {
        status: "PROCESSING",
        triggeredAt: new Date(),
        triggeredBy: staffId,
        ...(cleanNotes !== undefined ? { notes: cleanNotes } : {}),
      },
    },
    { new: true },
  );
  if (!batch) {
    throw fail(
      "Refund batch not found or has already been triggered.",
      409,
    );
  }
  const updateRes = await EventBooking.updateMany(
    {
      "refund.batchId": batch._id,
      "refund.state": "PENDING_APPROVAL",
    },
    {
      $set: { "refund.state": "QUEUED" },
    },
  );
  return { batch, queuedBookings: updateRes?.modifiedCount ?? 0 };
}

function refundOutcome(refund, booking) {
  if (
    !refund ||
    Number(refund.amount) !== booking.refund.amountMinor ||
    refund.currency !== (booking.currency || "NGN")
  ) {
    return "NEEDS_ATTENTION";
  }
  if (refund.status === "processed") return "PROCESSED";
  if (["pending", "processing"].includes(refund.status)) return "PENDING";
  return "NEEDS_ATTENTION";
}

async function refreshBatchCounters(batchId) {
  if (!batchId) return;
  const rows = await EventBooking.find({ "refund.batchId": batchId })
    .select("refund.state")
    .lean();
  if (!rows.length) return;
  const processedCount = rows.filter((r) => r.refund?.state === "PROCESSED").length;
  const needsAttentionCount = rows.filter(
    (r) => r.refund?.state === "NEEDS_ATTENTION",
  ).length;
  const inFlightCount = rows.filter((r) =>
    ["PENDING_APPROVAL", "QUEUED", "SUBMITTING", "PENDING"].includes(r.refund?.state),
  ).length;

  const update = { processedCount, needsAttentionCount };
  if (inFlightCount === 0) {
    update.status =
      needsAttentionCount > 0 ? "COMPLETED_WITH_ISSUES" : "COMPLETED";
    update.completedAt = new Date();
  }
  await EventRefundBatch.updateOne({ _id: batchId }, { $set: update });
}

async function processEventEscrowRefund(bookingId) {
  const token = randomUUID();
  const booking = await EventBooking.findOneAndUpdate(
    {
      _id: bookingId,
      settlementModel: "ESCROW",
      status: "CANCELLED",
      "refund.state": { $in: ["QUEUED", "SUBMITTING", "PENDING", "NEEDS_ATTENTION"] },
      $or: [
        { "refund.leaseUntil": { $exists: false } },
        { "refund.leaseUntil": null },
        { "refund.leaseUntil": { $lte: new Date() } },
      ],
    },
    {
      $set: {
        "refund.leaseUntil": new Date(Date.now() + 120000),
        "refund.leaseToken": token,
      },
    },
    { new: true },
  );
  if (!booking) return;

  const filter = { _id: bookingId, "refund.leaseToken": token };
  const gateway = getPaymentGateway();
  let state = booking.refund.state;
  let providerId = booking.refund.providerId;
  let lastError;

  try {
    let response;
    if (state === "QUEUED") {
      const claimed = await EventBooking.updateOne(
        {
          ...filter,
          "refund.state": "QUEUED",
          "refund.leaseUntil": { $gt: new Date() },
        },
        {
          $set: { "refund.state": "SUBMITTING" },
          $inc: { "refund.attempts": 1 },
        },
      );
      if (!claimed.modifiedCount) return;
      state = "SUBMITTING";
      const totalMinor = Math.round(Number(booking.totalAmount || 0));
      const refundOpts = {
        currency: booking.currency || "NGN",
        customerNote: "Event cancelled refund",
        merchantNote: booking.refund.batchId ? `Batch ${booking.refund.batchId}` : "Escrow cancellation refund",
      };
      if (booking.refund.amountMinor > 0 && booking.refund.amountMinor < totalMinor) {
        refundOpts.amountMinor = booking.refund.amountMinor;
      }
      response = await gateway.refundPayment(booking.paymentReference, refundOpts);
    } else if (providerId) {
      response = await gateway.verifyRefund(providerId);
    } else {
      const transaction = await gateway.verifyPayment(booking.paymentReference);
      const refunds = await gateway.listRefunds(transaction.id);
      if (refunds.length === 1) response = refunds[0];
    }

    if (response?.id) providerId = String(response.id);
    state = refundOutcome(response, booking);
    if (state === "NEEDS_ATTENTION") {
      lastError =
        "Refund outcome needs provider reconciliation. No additional refund was submitted.";
    }
  } catch (error) {
    lastError =
      "Provider reconciliation unavailable: " +
      (error.response?.status || error.code || "network error");
    state = state === "QUEUED" ? "QUEUED" : "NEEDS_ATTENTION";
  }

  await mongoose.connection.transaction(async (session) => {
    const result = await EventBooking.updateOne(
      filter,
      {
        $set: {
          "refund.state": state,
          "refund.providerId": providerId,
          "refund.lastError": lastError || "",
          "refund.leaseUntil": new Date(
            Date.now() + (state === "NEEDS_ATTENTION" ? 15 : 1) * 60000,
          ),
          paymentStatus:
            state === "PROCESSED"
              ? "REFUNDED"
              : state === "NEEDS_ATTENTION"
                ? "FAILED_REFUND"
                : "COMPLETED",
          paymentResolutionRequired: state !== "PROCESSED",
        },
      },
      { session },
    );
    if (result.modifiedCount && state === "PROCESSED") {
      await require("./refundNotifications.service").queueNotices(
        [
          {
            key: `event-escrow-refunded:${bookingId}`,
            recipient: booking.buyer,
            type: "SYSTEM",
            title: "Refund completed",
            message:
              "Paystack confirmed your refund for the cancelled event (ticket price minus platform fee).",
            data: {
              screen: "Tickets",
              eventId: String(booking.eventId),
              bookingId: String(bookingId),
            },
          },
        ],
        session,
      );
    }
  });

  if (booking.refund.batchId) {
    await refreshBatchCounters(booking.refund.batchId).catch(() => {});
  }
}

async function processEventEscrowRefunds() {
  const due = await EventBooking.find({
    settlementModel: "ESCROW",
    status: "CANCELLED",
    "refund.state": { $in: ["QUEUED", "SUBMITTING", "PENDING", "NEEDS_ATTENTION"] },
    $or: [
      { "refund.leaseUntil": { $exists: false } },
      { "refund.leaseUntil": null },
      { "refund.leaseUntil": { $lte: new Date() } },
    ],
  })
    .select("_id")
    .limit(50)
    .lean();

  let failed = 0;
  for (const row of due) {
    try {
      await processEventEscrowRefund(row._id);
    } catch (error) {
      failed += 1;
      console.error("[EVENT ESCROW REFUND]", String(row._id), error.message);
    }
  }
  const awaitingApproval = await EventRefundBatch.countDocuments({
    status: "PENDING_APPROVAL",
  });
  return { processed: due.length, failed, awaitingApproval };
}

module.exports = {
  computeEscrowBookingRefundMinor,
  stageEscrowEventRefunds,
  triggerEventRefundBatch,
  refreshBatchCounters,
  processEventEscrowRefund,
  processEventEscrowRefunds,
  refundOutcome,
};
