const { randomUUID } = require("crypto");
const mongoose = require("mongoose");
const EventBooking = require("../models/client/eventBooking.schema");
const EventPayout = require("../models/client/eventPayout.schema");
const EventRefundBatch = require("../models/client/eventRefundBatch.schema");
const UserEventTicket = require("../models/client/userEventTicket.schema");
const User = require("../models/client/user.schema");
const { getPaymentGateway } = require("./payment");
const {
  isBelowProviderRefundMinimum,
  minProviderRefundMinor,
  extractProviderErrorMessage,
} = require("./payment/refundLimits");
const {
  readFinanceSettings,
  shouldAutoApproveEscrowRefund,
} = require("./financeSettings.service");

const CANCELLED_EVENT_FREEZE_REASON =
  "Event cancelled after ticket check-in; management review required before releasing retained escrow.";

function isTransferredEventTicket(ticket, booking) {
  if (Array.isArray(ticket?.transferHistory) && ticket.transferHistory.length > 0) {
    return true;
  }
  if (
    ticket?.owner &&
    booking?.buyer &&
    String(ticket.owner) !== String(booking.buyer)
  ) {
    return true;
  }
  return false;
}

function allocateBookingTicketNetShares(booking, bookingTickets = []) {
  const shares = new Map();
  if (!Array.isArray(bookingTickets) || !bookingTickets.length) return shares;

  const sorted = [...bookingTickets].sort((a, b) =>
    String(a._id).localeCompare(String(b._id)),
  );
  const bookingNetMinor = computeEscrowBookingRefundMinor(booking);
  if (bookingNetMinor <= 0) {
    for (const t of sorted) shares.set(String(t._id), 0);
    return shares;
  }

  const itemUnitByType = new Map();
  for (const item of booking?.items || []) {
    const typeKey = String(item.ticketId);
    const qty = Math.max(1, Number(item.quantity || 1));
    const lineGross =
      item.subtotalAmount ??
      item.totalPrice ??
      Number(item.pricePerUnit || 0) * qty;
    const unitGross = Math.round(Number(lineGross || 0) / qty);
    if (Number.isFinite(unitGross) && unitGross > 0) {
      itemUnitByType.set(typeKey, unitGross);
    }
  }

  const weights = sorted.map((t) => {
    const fromItem = itemUnitByType.get(String(t.ticketTypeId));
    if (fromItem && fromItem > 0) return fromItem;
    const fromSnap = Math.round(Number(t.ticketSnapshot?.price?.amount || 0) * 100);
    if (Number.isFinite(fromSnap) && fromSnap > 0) return fromSnap;
    return 1;
  });

  const totalWeight = weights.reduce((sum, w) => sum + w, 0);
  if (totalWeight <= 0) {
    for (const t of sorted) shares.set(String(t._id), 0);
    return shares;
  }

  let runningWeight = 0;
  let previousAllocated = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    runningWeight += weights[i];
    const cumulativeAllocated =
      i === sorted.length - 1
        ? bookingNetMinor
        : Math.round((bookingNetMinor * runningWeight) / totalWeight);
    const share = Math.max(0, cumulativeAllocated - previousAllocated);
    previousAllocated = cumulativeAllocated;
    shares.set(String(sorted[i]._id), share);
  }
  return shares;
}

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
  const buyerGatewayFee = Math.max(
    0,
    Math.round(Number(booking.buyerGatewayFeeAmount || 0)),
  );
  // Confirmed rule: refund ticket price minus platform fee (and excluding non-refundable Paystack processing fee).
  // organiserPayoutAmount already equals ticket price minus platform fee when present;
  // otherwise derive totalAmount - platformFeeAmount - buyerGatewayFeeAmount (clamped to [0, totalAmount]).
  const baseNet = Number.isFinite(booking.organiserPayoutAmount)
    ? Math.max(0, Math.round(booking.organiserPayoutAmount))
    : Math.max(0, totalAmount - platformFee - buyerGatewayFee);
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
  const existingPayoutByCurrency = new Map();
  for (const p of existingPayouts || []) {
    const curr = String(p.currency || "NGN").toUpperCase();
    existingPayoutByCurrency.set(curr, p);
    if (["SUBMITTING", "PENDING", "SUCCESS"].includes(p.status)) {
      alreadyDisbursedCurrencies.add(curr);
    }
  }

  const now = new Date();
  const stagedBookings = [];
  const fallbackManualBookings = [];
  const batchGroups = new Map();
  const retainedGroups = new Map();

  for (const booking of bookings) {
    if ((booking.occurrence || 0) !== occurrence) continue;
    const currency = String(booking.currency || "NGN").toUpperCase();
    if (alreadyDisbursedCurrencies.has(currency)) {
      fallbackManualBookings.push(booking);
      continue;
    }

    const bookingFeeMinor = Math.max(
      0,
      Math.round(Number(booking.platformFeeAmount || 0)),
    );
    const bookingNetMinor = computeEscrowBookingRefundMinor(booking);

    const bookingTickets = tickets.filter(
      (t) =>
        String(t.bookingId) === String(booking._id) &&
        (t.occurrence || 0) === occurrence,
    );
    const eligibleTickets = bookingTickets.filter(
      (t) => t.status === "UNREDEEMED" && !t.refundHold,
    );

    const hasTicketRecords = bookingTickets.length > 0;
    let originalChannelTickets = [];
    let transferredEntries = [];
    let originalChannelRefundMinor = 0;
    let transferredRefundMinor = 0;
    let shareByTicketId = null;

    if (hasTicketRecords) {
      shareByTicketId = allocateBookingTicketNetShares(
        booking,
        bookingTickets,
      );
      originalChannelTickets = eligibleTickets.filter(
        (t) => !isTransferredEventTicket(t, booking),
      );
      const transferredTickets = eligibleTickets.filter((t) =>
        isTransferredEventTicket(t, booking),
      );
      originalChannelRefundMinor = originalChannelTickets.reduce(
        (sum, t) => sum + (shareByTicketId.get(String(t._id)) || 0),
        0,
      );
      transferredEntries = transferredTickets
        .map((t) => ({
          ticket: t,
          originalBuyer: booking.buyer,
          amountMinor: shareByTicketId.get(String(t._id)) || 0,
        }))
        .filter((e) => e.amountMinor > 0);
      transferredRefundMinor = transferredEntries.reduce(
        (sum, e) => sum + e.amountMinor,
        0,
      );
    } else {
      originalChannelRefundMinor = computeEscrowBookingRefundMinor(booking);
    }

    const totalRefundForBooking =
      originalChannelRefundMinor + transferredRefundMinor;
    const redeemedTickets = hasTicketRecords
      ? bookingTickets.filter(
          (t) => t.status === "REDEEMED" || Boolean(t.checkIn?.isCheckedIn),
        )
      : [];
    const retainedNetMinor = hasTicketRecords
      ? redeemedTickets.reduce(
          (sum, t) => sum + (shareByTicketId.get(String(t._id)) || 0),
          0,
        )
      : Math.max(0, bookingNetMinor - totalRefundForBooking);
    if (retainedNetMinor > 0) {
      const retainedFeeMinor =
        retainedNetMinor === bookingNetMinor
          ? bookingFeeMinor
          : bookingNetMinor > 0
            ? Math.round((bookingFeeMinor * retainedNetMinor) / bookingNetMinor)
            : 0;
      const retainedGrossMinor = retainedNetMinor + retainedFeeMinor;
      let retainedGroup = retainedGroups.get(currency);
      if (!retainedGroup) {
        retainedGroup = {
          netMinor: 0,
          grossMinor: 0,
          feeMinor: 0,
          bookingIds: [],
          sampleDestination: null,
        };
        retainedGroups.set(currency, retainedGroup);
      }
      retainedGroup.netMinor += retainedNetMinor;
      retainedGroup.grossMinor += retainedGrossMinor;
      retainedGroup.feeMinor += retainedFeeMinor;
      retainedGroup.bookingIds.push(booking._id);
      if (
        !retainedGroup.sampleDestination &&
        booking.payoutDestination?.accountNumber &&
        booking.payoutDestination?.bankCode
      ) {
        retainedGroup.sampleDestination = booking.payoutDestination;
      }
    }

    if (originalChannelRefundMinor <= 0 && transferredEntries.length === 0) {
      continue;
    }

    let group = batchGroups.get(currency);
    if (!group) {
      group = {
        currency,
        bookings: [],
        transferredOnlyBookings: [],
        totalTickets: 0,
        totalRefundMinor: 0,
        transferredTickets: [],
        transferredTicketsCount: 0,
        transferredRefundMinor: 0,
      };
      batchGroups.set(currency, group);
    }

    if (originalChannelRefundMinor > 0) {
      group.bookings.push({ booking, refundMinor: originalChannelRefundMinor });
      group.totalTickets += hasTicketRecords
        ? originalChannelTickets.length
        : (booking.items || []).reduce(
            (sum, i) => sum + Number(i.quantity || 0),
            0,
          );
      group.totalRefundMinor += originalChannelRefundMinor;
    } else if (transferredEntries.length > 0 && retainedNetMinor <= 0) {
      group.transferredOnlyBookings.push(booking);
    }

    if (transferredEntries.length > 0) {
      group.transferredTickets.push(...transferredEntries);
      group.transferredTicketsCount += transferredEntries.length;
      group.transferredRefundMinor += transferredRefundMinor;
    }
  }

  for (const p of existingPayouts || []) {
    if (!["HOLDING", "READY", "FROZEN"].includes(p.status)) continue;
    const curr = String(p.currency || "NGN").toUpperCase();
    const retained = retainedGroups.get(curr);
    if (!retained || retained.netMinor <= 0) {
      p.status = "CANCELLED";
      await p.save(session ? { session } : {});
    } else {
      p.amountMinor = retained.netMinor;
      p.grossMinor = retained.grossMinor;
      p.platformFeeMinor = retained.feeMinor;
      p.bookingCount = retained.bookingIds.length;
      p.bookingIds = retained.bookingIds;
      if (p.status !== "FROZEN") {
        p.status = "FROZEN";
        p.frozenAt = now;
        p.freezeReason = CANCELLED_EVENT_FREEZE_REASON;
      } else if (!p.freezeReason) {
        p.freezeReason = CANCELLED_EVENT_FREEZE_REASON;
      }
      await p.save(session ? { session } : {});
    }
  }

  for (const [curr, retained] of retainedGroups.entries()) {
    if (
      retained.netMinor <= 0 ||
      existingPayoutByCurrency.has(curr) ||
      alreadyDisbursedCurrencies.has(curr)
    ) {
      continue;
    }

    let destination = retained.sampleDestination;
    if (!destination?.accountNumber || !destination?.bankCode) {
      const bookingQuery = EventBooking.findOne({
        _id: { $in: retained.bookingIds },
      }).select("+payoutDestination");
      const bookingWithDest =
        session && bookingQuery?.session
          ? await bookingQuery.session(session)
          : await bookingQuery;
      destination = bookingWithDest?.payoutDestination || null;
    }
    if (!destination?.accountNumber || !destination?.bankCode) {
      const ownerQuery = User.findById(event.createdBy).select("bankDetails");
      const owner =
        session && ownerQuery?.session
          ? await ownerQuery.session(session)
          : await ownerQuery;
      destination = owner?.bankDetails || null;
    }
    if (destination?.accountNumber && destination?.bankCode) {
      const {
        computeEventReleaseEligibleAt,
        buildEventPayoutReference,
        readEventReleaseDelayHours,
      } = require("./eventPayout.service");
      const delayHours = await readEventReleaseDelayHours();
      const releaseEligibleAt = computeEventReleaseEligibleAt(event, delayHours);
      const reference = buildEventPayoutReference(event._id, occurrence, curr);
      await EventPayout.create(
        [
          {
            event: event._id,
            occurrence,
            organiser: event.createdBy,
            reference,
            amountMinor: retained.netMinor,
            grossMinor: retained.grossMinor,
            platformFeeMinor: retained.feeMinor,
            bookingCount: retained.bookingIds.length,
            bookingIds: retained.bookingIds,
            currency: curr,
            destination,
            status: "FROZEN",
            frozenAt: now,
            freezeReason: CANCELLED_EVENT_FREEZE_REASON,
            releaseEligibleAt,
          },
        ],
        session ? { session } : {},
      );
    }
  }

  const financeSettings = await readFinanceSettings();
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

    let batchAlreadyApproved = false;
    if (!batch) {
      const shouldAutoApprove = shouldAutoApproveEscrowRefund(
        financeSettings,
        "event",
        group.totalRefundMinor,
      );
      const [created] = await EventRefundBatch.create(
        [
          {
            eventId: event._id,
            occurrence,
            organiser: event.createdBy,
            status:
              group.bookings.length > 0 && !shouldAutoApprove
                ? "PENDING_APPROVAL"
                : "PROCESSING",
            ...(shouldAutoApprove ? { triggeredAt: now } : {}),
            currency: group.currency,
            totalBookings: group.bookings.length,
            totalTickets: group.totalTickets,
            totalRefundMinor: group.totalRefundMinor,
            transferredTicketsCount: group.transferredTicketsCount,
            transferredRefundMinor: group.transferredRefundMinor,
          },
        ],
        session ? { session } : {},
      );
      batch = created;
      batchAlreadyApproved = shouldAutoApprove;
    } else {
      batchAlreadyApproved = batch.status !== "PENDING_APPROVAL";
      if (batchAlreadyApproved && (group.bookings.length > 0 || group.transferredTickets.length > 0)) {
        batch.status = "PROCESSING";
        batch.completedAt = undefined;
      }
      batch.totalBookings = (batch.totalBookings || 0) + group.bookings.length;
      batch.totalTickets = (batch.totalTickets || 0) + group.totalTickets;
      batch.totalRefundMinor =
        (batch.totalRefundMinor || 0) + group.totalRefundMinor;
      batch.transferredTicketsCount =
        (batch.transferredTicketsCount || 0) + group.transferredTicketsCount;
      batch.transferredRefundMinor =
        (batch.transferredRefundMinor || 0) + group.transferredRefundMinor;
      await batch.save(session ? { session } : {});
    }
    batches.push(batch);

    for (const entry of group.transferredTickets) {
      await UserEventTicket.updateOne(
        { _id: entry.ticket._id },
        {
          $set: {
            escrowRefund: {
              required: true,
              batchId: batch._id,
              originalBuyer: entry.originalBuyer,
              amountMinor: entry.amountMinor,
              currency: group.currency,
              status: "AWAITING_HOLDER_BANK_DETAILS",
            },
          },
        },
        session ? { session } : {},
      );
    }

    for (const b of group.transferredOnlyBookings) {
      b.status = "CANCELLED";
      b.paymentResolutionRequired = false;
      if (typeof b.save === "function") {
        await b.save(session ? { session } : {});
      } else {
        await EventBooking.updateOne(
          { _id: b._id },
          {
            $set: {
              status: "CANCELLED",
              paymentResolutionRequired: false,
            },
          },
          session ? { session } : {},
        );
      }
      stagedBookings.push(b);
    }

    for (const { booking, refundMinor } of group.bookings) {
      booking.status = "CANCELLED";
      booking.paymentResolutionRequired = true;
      booking.refund = {
        state: batchAlreadyApproved ? "QUEUED" : "PENDING_APPROVAL",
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
  const [rows, ticketRows] = await Promise.all([
    EventBooking.find({ "refund.batchId": batchId })
      .select("refund.state")
      .lean(),
    UserEventTicket.find({ "escrowRefund.batchId": batchId })
      .select("escrowRefund.status")
      .lean(),
  ]);
  if (!rows.length && !ticketRows.length) return;
  const processedCount = rows.filter((r) => r.refund?.state === "PROCESSED").length;
  const needsAttentionCount = rows.filter(
    (r) => r.refund?.state === "NEEDS_ATTENTION",
  ).length;
  const inFlightCount = rows.filter((r) =>
    ["PENDING_APPROVAL", "QUEUED", "SUBMITTING", "PENDING"].includes(r.refund?.state),
  ).length;
  const transferredSettledCount = ticketRows.filter(
    (t) => t.escrowRefund?.status === "SETTLED",
  ).length;
  const transferredPendingCount = ticketRows.length - transferredSettledCount;

  const update = { processedCount, needsAttentionCount, transferredSettledCount };
  if (inFlightCount === 0 && transferredPendingCount === 0) {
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
      await readFinanceSettings();
      const currency = booking.currency || "NGN";
      if (isBelowProviderRefundMinimum(booking.refund.amountMinor, currency, "event")) {
        state = "NEEDS_ATTENTION";
        lastError = `Refund amount (${currency} ${(booking.refund.amountMinor / 100).toFixed(2)}) is below Paystack's minimum accepted amount (${currency} ${(minProviderRefundMinor(currency, "event") / 100).toFixed(2)}). Settle via manual bank transfer.`;
      } else {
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
          currency,
          customerNote: "Event cancelled refund",
          merchantNote: booking.refund.batchId ? `Batch ${booking.refund.batchId}` : "Escrow cancellation refund",
        };
        if (booking.refund.amountMinor > 0 && booking.refund.amountMinor < totalMinor) {
          refundOpts.amountMinor = booking.refund.amountMinor;
        }
        response = await gateway.refundPayment(booking.paymentReference, refundOpts);
      }
    } else if (providerId) {
      response = await gateway.verifyRefund(providerId);
    } else {
      const transaction = await gateway.verifyPayment(booking.paymentReference);
      const refunds = await gateway.listRefunds(transaction.id);
      if (refunds.length === 1) response = refunds[0];
    }

    if (state !== "NEEDS_ATTENTION" || !lastError) {
      if (response?.id) providerId = String(response.id);
      state = refundOutcome(response, booking);
      if (state === "NEEDS_ATTENTION") {
        lastError =
          booking.refund.lastError ||
          "Refund outcome needs provider reconciliation. No additional refund was submitted.";
      }
    }
  } catch (error) {
    lastError = extractProviderErrorMessage(error);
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
  isTransferredEventTicket,
  allocateBookingTicketNetShares,
  stageEscrowEventRefunds,
  triggerEventRefundBatch,
  refreshBatchCounters,
  processEventEscrowRefund,
  processEventEscrowRefunds,
  refundOutcome,
};
