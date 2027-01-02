const crypto = require("crypto");
const mongoose = require("mongoose");
const EventPayout = require("../models/client/eventPayout.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const Event = require("../models/client/event.schema");
const User = require("../models/client/user.schema");
const EventSettings = require("../models/management/eventSettings.schema");
const { getPaymentGateway } = require("./payment");
const { bookingNetMinor } = require("./eventMoney.service");

const fail = (message, statusCode = 400) =>
  Object.assign(new Error(message), { statusCode });

const DEFAULT_EVENT_RELEASE_DELAY_HOURS = 24;
const MAX_EVENT_RELEASE_DELAY_HOURS = 336;

function computeEventReleaseEligibleAt(
  event,
  delayHours = DEFAULT_EVENT_RELEASE_DELAY_HOURS,
) {
  const endMs = require("./eventEntry.service").eventEnd(event);
  if (!Number.isFinite(endMs)) return null;
  const hours = Number.isFinite(Number(delayHours))
    ? Math.max(0, Number(delayHours))
    : DEFAULT_EVENT_RELEASE_DELAY_HOURS;
  return new Date(endMs + hours * 3600000);
}

function buildEventPayoutReference(eventId, occurrence = 0, currency = "NGN") {
  const curr = String(currency || "NGN").toLowerCase();
  const base = `evpay-${String(eventId).toLowerCase()}-${occurrence}`;
  return curr === "ngn" ? base : `${base}-${curr}`;
}

const CANCELLED_EVENT_FREEZE_REASON =
  "Event cancelled after ticket check-in; management review required before releasing retained escrow.";

async function readEventReleaseDelayHours() {
  try {
    const settings = await EventSettings.getSingleton();
    const hours = settings?.escrow?.releaseDelayHours;
    return Number.isFinite(Number(hours))
      ? Math.max(0, Number(hours))
      : DEFAULT_EVENT_RELEASE_DELAY_HOURS;
  } catch {
    return DEFAULT_EVENT_RELEASE_DELAY_HOURS;
  }
}

async function loadTicketsByBookingId(bookingIds) {
  const byBooking = new Map();
  if (!Array.isArray(bookingIds) || !bookingIds.length) return byBooking;
  const UserEventTicket = require("../models/client/userEventTicket.schema");
  const isMocked = Boolean(UserEventTicket.find?.mock);
  if (mongoose.connection.readyState !== 1 && !isMocked) return byBooking;
  const tickets = await UserEventTicket.find({ bookingId: { $in: bookingIds } })
    .select("_id bookingId ticketTypeId occurrence status checkIn invalidatedReason ticketSnapshot.price.amount")
    .lean();
  for (const t of tickets || []) {
    const key = String(t.bookingId);
    let arr = byBooking.get(key);
    if (!arr) {
      arr = [];
      byBooking.set(key, arr);
    }
    arr.push(t);
  }
  return byBooking;
}

async function computeRetainedCancelledEventEscrow(
  eventId,
  occurrence = 0,
  currency = "NGN",
) {
  const targetOccurrence = occurrence || 0;
  const targetCurrency = String(currency || "NGN").toUpperCase();
  const rows = await EventBooking.find({
    eventId,
    settlementModel: "ESCROW",
    paymentStatus: { $in: ["COMPLETED", "REFUNDED", "FAILED_REFUND"] },
  })
    .select(
      "occurrence currency totalAmount subtotalAmount platformFeeAmount organiserFeeAmount buyerGatewayFeeAmount organiserPayoutAmount status paymentStatus refund",
    )
    .lean();

  const ticketsByBooking = await loadTicketsByBookingId((rows || []).map((r) => r._id));
  const { allocateBookingTicketNetShares } = require("./eventEscrowRefund.service");

  let netMinor = 0;
  let grossMinor = 0;
  let platformFeeMinor = 0;
  const bookingIds = [];

  for (const b of rows || []) {
    if ((b.occurrence || 0) !== targetOccurrence) continue;
    if (String(b.currency || "NGN").toUpperCase() !== targetCurrency) continue;

    const gross = Math.max(0, Math.round(Number(b.totalAmount || 0)));
    const fee = Math.max(0, Math.round(Number(b.platformFeeAmount || 0)));
    const net = bookingNetMinor(b);
    const cappedNet = Math.min(net, gross);
    const refundedMinor = b.refund?.state
      ? Math.max(0, Math.round(Number(b.refund.amountMinor || 0)))
      : b.paymentStatus === "REFUNDED"
        ? cappedNet
        : 0;
    const unrefundedNet = Math.max(0, cappedNet - refundedMinor);
    let retainedBookingNet = unrefundedNet;
    const bookingTickets = ticketsByBooking.get(String(b._id));
    if (bookingTickets && bookingTickets.length > 0) {
      const shares = allocateBookingTicketNetShares(b, bookingTickets);
      const redeemedSum = bookingTickets
        .filter((t) => t.status === "REDEEMED" || Boolean(t.checkIn?.isCheckedIn))
        .reduce((sum, t) => sum + (shares.get(String(t._id)) || 0), 0);
      retainedBookingNet = Math.min(redeemedSum, unrefundedNet);
    }
    if (retainedBookingNet <= 0) continue;

    const retainedBookingFee =
      retainedBookingNet === cappedNet
        ? fee
        : cappedNet > 0
          ? Math.round((fee * retainedBookingNet) / cappedNet)
          : 0;
    const retainedBookingGross = retainedBookingNet + retainedBookingFee;

    netMinor += retainedBookingNet;
    grossMinor += retainedBookingGross;
    platformFeeMinor += retainedBookingFee;
    bookingIds.push(b._id);
  }

  return { netMinor, grossMinor, platformFeeMinor, bookingIds };
}

async function syncHoldingEventPayouts() {
  const delayHours = await readEventReleaseDelayHours();
  const now = new Date();

  const eligibleBookings = await EventBooking.find({
    settlementModel: "ESCROW",
    paymentStatus: "COMPLETED",
    status: "ACTIVE",
    paymentResolutionRequired: { $ne: true },
    "refund.state": { $exists: false },
  })
    .select(
      "_id eventId occurrence currency totalAmount subtotalAmount platformFeeAmount organiserFeeAmount buyerGatewayFeeAmount organiserPayoutAmount payoutDestination",
    )
    .select("+payoutDestination")
    .lean();

  const ticketsByBooking = await loadTicketsByBookingId(eligibleBookings.map((b) => b._id));
  const { allocateBookingTicketNetShares } = require("./eventEscrowRefund.service");

  const groups = new Map();
  for (const b of eligibleBookings) {
    const occ = b.occurrence || 0;
    const currency = String(b.currency || "NGN").toUpperCase();
    const key = `${b.eventId}:${occ}:${currency}`;
    let gross = Math.max(0, Math.round(Number(b.totalAmount || 0)));
    let fee = Math.max(0, Math.round(Number(b.platformFeeAmount || 0)));
    let net = bookingNetMinor(b);
    const bookingTickets = ticketsByBooking.get(String(b._id));
    if (bookingTickets && bookingTickets.some((t) => t.status === "CANCELLED")) {
      const shares = allocateBookingTicketNetShares(b, bookingTickets);
      const payableNet = bookingTickets
        .filter((t) => t.status !== "CANCELLED")
        .reduce((sum, t) => sum + (shares.get(String(t._id)) || 0), 0);
      if (payableNet <= 0) continue;
      fee = net > 0 ? Math.round((fee * payableNet) / net) : 0;
      gross = payableNet + fee;
      net = payableNet;
    }
    let group = groups.get(key);
    if (!group) {
      group = {
        eventId: b.eventId,
        occurrence: occ,
        currency,
        bookingIds: [],
        grossMinor: 0,
        platformFeeMinor: 0,
        amountMinor: 0,
        destination: null,
      };
      groups.set(key, group);
    }
    group.bookingIds.push(b._id);
    group.grossMinor += gross;
    group.platformFeeMinor += fee;
    group.amountMinor += net;
    if (!group.destination && b.payoutDestination?.accountNumber && b.payoutDestination?.bankCode) {
      group.destination = b.payoutDestination;
    }
  }

  let synced = 0;
  for (const group of groups.values()) {
    const event = await Event.findById(group.eventId)
      .select("_id createdBy status occurrence schedule")
      .lean();
    if (!event) continue;
    const isCancelled = event.status === "CANCELLED";

    let destination = group.destination;
    if (!destination?.accountNumber || !destination?.bankCode) {
      const owner = await User.findById(event.createdBy)
        .select("bankDetails")
        .lean();
      destination = owner?.bankDetails || null;
    }
    if (!destination?.accountNumber || !destination?.bankCode) continue;

    const existing = await EventPayout.findOne({
      event: event._id,
      occurrence: group.occurrence,
      currency: group.currency,
    }).lean();

    const hasOverride =
      existing &&
      existing.releaseDelayHoursOverride !== null &&
      existing.releaseDelayHoursOverride !== undefined &&
      Number.isFinite(Number(existing.releaseDelayHoursOverride));
    const effectiveDelayHours = hasOverride
      ? Math.max(0, Number(existing.releaseDelayHoursOverride))
      : delayHours;
    const releaseEligibleAt = computeEventReleaseEligibleAt(
      event,
      effectiveDelayHours,
    );
    const reference = buildEventPayoutReference(
      event._id,
      group.occurrence,
      group.currency,
    );

    if (isCancelled) {
      if (!existing && group.amountMinor > 0) {
        await EventPayout.create({
          event: event._id,
          occurrence: group.occurrence,
          organiser: event.createdBy,
          reference,
          amountMinor: group.amountMinor,
          grossMinor: group.grossMinor,
          platformFeeMinor: group.platformFeeMinor,
          bookingCount: group.bookingIds.length,
          bookingIds: group.bookingIds,
          currency: group.currency,
          destination,
          status: "FROZEN",
          frozenAt: now,
          freezeReason: CANCELLED_EVENT_FREEZE_REASON,
          releaseEligibleAt,
        });
        synced += 1;
      } else if (
        existing &&
        existing.status === "CANCELLED" &&
        group.amountMinor > 0 &&
        !String(existing.lastError || "").startsWith("Cancelled by management:")
      ) {
        await EventPayout.updateOne(
          { _id: existing._id, status: "CANCELLED" },
          {
            $set: {
              amountMinor: group.amountMinor,
              grossMinor: group.grossMinor,
              platformFeeMinor: group.platformFeeMinor,
              bookingCount: group.bookingIds.length,
              bookingIds: group.bookingIds,
              destination,
              status: "FROZEN",
              frozenAt: now,
              freezeReason: CANCELLED_EVENT_FREEZE_REASON,
              lastError: "",
              releaseEligibleAt,
            },
            $push: {
              attemptHistory: {
                reference: existing.reference,
                status: "CANCELLED",
                providerStatus: existing.providerStatus,
                lastError: existing.lastError,
                recordedAt: now,
              },
            },
          },
        );
        synced += 1;
      }
      continue;
    }

    if (!existing) {
      await EventPayout.create({
        event: event._id,
        occurrence: group.occurrence,
        organiser: event.createdBy,
        reference,
        amountMinor: group.amountMinor,
        grossMinor: group.grossMinor,
        platformFeeMinor: group.platformFeeMinor,
        bookingCount: group.bookingIds.length,
        bookingIds: group.bookingIds,
        currency: group.currency,
        destination,
        status: "HOLDING",
        releaseEligibleAt,
      });
      synced += 1;
    } else if (existing.status === "HOLDING" || existing.status === "FROZEN") {
      await EventPayout.updateOne(
        { _id: existing._id, status: existing.status },
        {
          $set: {
            amountMinor: group.amountMinor,
            grossMinor: group.grossMinor,
            platformFeeMinor: group.platformFeeMinor,
            bookingCount: group.bookingIds.length,
            bookingIds: group.bookingIds,
            destination,
            releaseEligibleAt,
          },
        },
      );
      synced += 1;
    }
  }

  let promoted = 0;
  const due = await EventPayout.find({
    status: "HOLDING",
    releaseEligibleAt: { $ne: null, $lte: now },
  })
    .select("_id event occurrence currency amountMinor")
    .lean();

  for (const row of due) {
    const event = await Event.findById(row.event).select("status").lean();
    if (!event) continue;
    if (event.status === "CANCELLED") {
      const retained = await computeRetainedCancelledEventEscrow(
        row.event,
        row.occurrence || 0,
        row.currency || "NGN",
      );
      if (retained.netMinor <= 0) {
        await EventPayout.updateOne(
          { _id: row._id, status: "HOLDING" },
          {
            $set: {
              status: "CANCELLED",
              lastError: "Event is cancelled with no retained escrow",
            },
          },
        );
        continue;
      }
      const updateFields = { status: "READY" };
      if (row.amountMinor > retained.netMinor) {
        updateFields.amountMinor = retained.netMinor;
        updateFields.grossMinor = retained.grossMinor;
        updateFields.platformFeeMinor = retained.platformFeeMinor;
        updateFields.bookingCount = retained.bookingIds.length;
        updateFields.bookingIds = retained.bookingIds;
      }
      const res = await EventPayout.updateOne(
        { _id: row._id, status: "HOLDING" },
        { $set: updateFields },
      );
      if (res?.modifiedCount) promoted += 1;
      continue;
    }
    const res = await EventPayout.updateOne(
      { _id: row._id, status: "HOLDING" },
      { $set: { status: "READY" } },
    );
    if (res?.modifiedCount) promoted += 1;
  }

  return { synced, promoted };
}

async function processEventPayout(id) {
  const token = crypto.randomUUID();
  const payout = await EventPayout.findOneAndUpdate(
    {
      _id: id,
      status: { $in: ["READY", "PREPARING", "SUBMITTING", "PENDING"] },
      $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: null }, { leaseUntil: { $lt: new Date() } }],
    },
    { $set: { leaseUntil: new Date(Date.now() + 120000), leaseToken: token } },
    { new: true },
  ).select("+destination");

  if (!payout || payout.status === "FROZEN") return;
  const filter = { _id: id, leaseToken: token };
  const gateway = getPaymentGateway();
  const write = async (values) =>
    (await EventPayout.updateOne(filter, { $set: values })).modifiedCount;

  try {
    if (["READY", "PREPARING"].includes(payout.status)) {
      const claimed = await EventPayout.updateOne(
        {
          ...filter,
          status: { $in: ["READY", "PREPARING"] },
          leaseUntil: { $gt: new Date() },
        },
        { $set: { status: "PREPARING" } },
      );
      if (!claimed.matchedCount) return;

      const event = await Event.findById(payout.event).select("status").lean();
      if (!event) {
        await write({
          status: "CANCELLED",
          lastError: "Event is cancelled; payout aborted",
        });
        return;
      }
      if (event.status === "CANCELLED") {
        const retained = await computeRetainedCancelledEventEscrow(
          payout.event,
          payout.occurrence,
          payout.currency,
        );
        if (retained.netMinor <= 0) {
          await write({
            status: "CANCELLED",
            lastError: "Event is cancelled; payout aborted",
          });
          return;
        }
        if (payout.amountMinor > retained.netMinor) {
          payout.amountMinor = retained.netMinor;
          await write({
            amountMinor: retained.netMinor,
            grossMinor: retained.grossMinor,
            platformFeeMinor: retained.platformFeeMinor,
            bookingCount: retained.bookingIds.length,
            bookingIds: retained.bookingIds,
          });
        }
      }

      let recipientCode = payout.recipientCode;
      if (!recipientCode) {
        const recipient = await gateway.createTransferRecipient({
          ...payout.destination,
          currency: payout.currency,
        });
        recipientCode = recipient.recipient_code;
        if (!(await write({ recipientCode }))) return;
      }

      const submitting = await EventPayout.updateOne(
        { ...filter, status: "PREPARING", leaseUntil: { $gt: new Date() } },
        { $set: { status: "SUBMITTING" } },
      );
      if (!submitting.modifiedCount) return;

      const transfer = await gateway.transferToOrganiser({
        amount: payout.amountMinor,
        currency: payout.currency,
        recipient: recipientCode,
        reference: payout.reference,
        reason: "Munasaba event escrow payout",
      });
      await write({
        providerStatus: transfer.status,
        status:
          transfer.status === "success"
            ? "SUCCESS"
            : transfer.status === "otp"
              ? "NEEDS_ATTENTION"
              : ["failed", "reversed"].includes(transfer.status)
                ? "FAILED"
                : "PENDING",
        ...(transfer.status === "success" ? { settledAt: new Date() } : {}),
        lastError: "",
      });
    } else {
      const current = await gateway.verifyTransfer(payout.reference);
      await write({
        providerStatus: current.status,
        status:
          current.status === "success"
            ? "SUCCESS"
            : ["failed", "reversed"].includes(current.status)
              ? "FAILED"
              : current.status === "otp"
                ? "NEEDS_ATTENTION"
                : "PENDING",
        ...(current.status === "success" ? { settledAt: new Date() } : {}),
        lastError: "",
      });
    }
  } catch (error) {
    await write({
      lastError: error.response?.data?.message || error.message,
      ...(error.response?.status >= 400 && error.response.status < 500
        ? { status: "NEEDS_ATTENTION" }
        : {}),
    });
  } finally {
    await write({ leaseUntil: new Date(Date.now() + 60000) });
  }
}

async function freezeEventPayout(id, { actorId = null, reason } = {}) {
  const cleanReason = typeof reason === "string" ? reason.trim() : "";
  if (!cleanReason) throw fail("A reason is required to freeze a payout.", 400);
  const updated = await EventPayout.findOneAndUpdate(
    {
      _id: id,
      status: { $in: ["HOLDING", "READY", "FAILED", "NEEDS_ATTENTION"] },
    },
    {
      $set: {
        status: "FROZEN",
        frozenAt: new Date(),
        frozenBy: actorId,
        freezeReason: cleanReason.slice(0, 1000),
      },
    },
    { new: true },
  );
  if (!updated) {
    throw fail("Only holding, ready, failed, or needs-attention payouts can be frozen.", 409);
  }
  return updated;
}

async function unfreezeEventPayout(id, { actorId = null, reason } = {}) {
  const payout = await EventPayout.findById(id);
  if (!payout) throw fail("Event payout not found.", 404);
  if (payout.status !== "FROZEN") {
    throw fail("Only frozen payouts can be unfrozen.", 409);
  }
  const now = new Date();
  const nextStatus =
    payout.releaseEligibleAt && new Date(payout.releaseEligibleAt) <= now
      ? "READY"
      : "HOLDING";
  payout.attemptHistory = payout.attemptHistory || [];
  payout.attemptHistory.push({
    reference: payout.reference,
    status: "FROZEN",
    providerStatus: payout.providerStatus,
    lastError: typeof reason === "string" && reason.trim() ? `Unfrozen: ${reason.trim()}` : "Unfrozen by management",
    recordedAt: now,
    actor: actorId,
  });
  payout.status = nextStatus;
  payout.frozenAt = undefined;
  payout.frozenBy = undefined;
  payout.freezeReason = undefined;
  await payout.save();
  return payout;
}

async function initiateEventPayoutTransfer(
  id,
  { actorId = null, notes, gateway = getPaymentGateway() } = {},
) {
  const payout = await EventPayout.findById(id).select("+destination");
  if (!payout) throw fail("Event payout not found.", 404);
  if (!["READY", "FAILED", "NEEDS_ATTENTION"].includes(payout.status)) {
    throw fail(
      `Cannot initiate Paystack transfer from ${payout.status} status. Unfreeze or wait until READY first.`,
      409,
    );
  }

  const event = await Event.findById(payout.event).select("status").lean();
  if (!event) throw fail("Event not found; payout cannot be transferred.", 409);

  if (event.status === "CANCELLED") {
    const retained = await computeRetainedCancelledEventEscrow(
      payout.event,
      payout.occurrence,
      payout.currency,
    );
    if (retained.netMinor <= 0) {
      throw fail("Event is cancelled with no retained escrow to transfer.", 409);
    }
    if (payout.amountMinor > retained.netMinor) {
      payout.amountMinor = retained.netMinor;
      payout.grossMinor = retained.grossMinor;
      payout.platformFeeMinor = retained.platformFeeMinor;
      payout.bookingCount = retained.bookingIds.length;
      payout.bookingIds = retained.bookingIds;
    }
  }

  let destination = payout.destination;
  if (!destination?.accountNumber || !destination?.bankCode) {
    const owner = await User.findById(payout.organiser).select("bankDetails").lean();
    destination = owner?.bankDetails || null;
  }
  if (!destination?.accountNumber || !destination?.bankCode) {
    throw fail("Organiser has no valid bank account connected for transfer.", 400);
  }

  try {
    let recipientCode = payout.recipientCode;
    if (!recipientCode) {
      const recipient = await gateway.createTransferRecipient({
        accountName: destination.accountName || "Organiser",
        accountNumber: destination.accountNumber,
        bankCode: destination.bankCode,
        currency: payout.currency,
      });
      recipientCode = recipient.recipient_code;
      payout.recipientCode = recipientCode;
    }

    const previousStatus = payout.status;
    const previousReference = payout.reference;
    const transferRef = `evpay_${String(payout._id).slice(-12).toLowerCase()}_${Date.now().toString(36)}`;

    if (["FAILED", "NEEDS_ATTENTION"].includes(previousStatus)) {
      payout.attemptHistory = payout.attemptHistory || [];
      payout.attemptHistory.push({
        reference: previousReference,
        status: previousStatus,
        providerStatus: payout.providerStatus,
        lastError: payout.lastError,
        recordedAt: new Date(),
        actor: actorId,
      });
    }

    const transfer = await gateway.transferToOrganiser({
      amount: payout.amountMinor,
      currency: payout.currency,
      recipient: recipientCode,
      reference: transferRef,
      reason: "Munasaba event escrow payout",
    });

    const transferStatus = String(transfer?.status || "").toLowerCase();
    payout.reference = transferRef;
    payout.providerTransferCode = transfer?.transfer_code || payout.providerTransferCode;
    payout.providerStatus = transferStatus || "pending";
    payout.lastError = "";
    if (typeof notes === "string" && notes.trim()) {
      payout.notes = notes.trim().slice(0, 2000);
    }

    if (transferStatus === "success") {
      payout.status = "SUCCESS";
      payout.settledAt = new Date();
      payout.settledBy = actorId;
      payout.settlementReference = transferRef;
    } else if (transferStatus === "otp") {
      payout.status = "PENDING";
      payout.providerStatus = "otp";
    } else if (["failed", "reversed"].includes(transferStatus)) {
      payout.status = "FAILED";
    } else {
      payout.status = "PENDING";
    }

    await payout.save();
    if (payout.status === "SUCCESS") {
      await require("./management/financialLedger.service")
        .recordOrganiserPayoutLedger({ payout, kind: "event", settlementMethod: "PAYSTACK_TRANSFER", actorId })
        .catch((err) => console.warn("[LEDGER EVENT PAYOUT]", err?.message || err));
    }
    return {
      payout,
      requiresOtp: transferStatus === "otp",
      transferCode: transfer?.transfer_code || null,
    };
  } catch (error) {
    const message = error.response?.data?.message || error.message || "Paystack transfer failed.";
    payout.lastError = message;
    await payout.save();
    const status = error.response?.status;
    throw Object.assign(new Error(message), {
      statusCode: status && status >= 400 && status < 500 ? 400 : 502,
    });
  }
}

async function finalizeEventPayoutTransfer(
  id,
  { otp, actorId = null, gateway = getPaymentGateway() } = {},
) {
  const cleanOtp = typeof otp === "string" ? otp.trim() : "";
  if (!/^\S{4,10}$/.test(cleanOtp)) {
    throw fail("Enter the valid OTP code sent by Paystack.", 400);
  }
  const payout = await EventPayout.findById(id).select("+destination");
  if (!payout) throw fail("Event payout not found.", 404);
  if (!payout.providerTransferCode) {
    throw fail("No Paystack transfer code is awaiting OTP for this payout.", 409);
  }
  if (payout.status !== "PENDING" && payout.providerStatus !== "otp") {
    throw fail("This payout is not awaiting OTP confirmation.", 409);
  }

  try {
    const transfer = await gateway.finalizeTransfer({
      transferCode: payout.providerTransferCode,
      otp: cleanOtp,
    });
    const transferStatus = String(transfer?.status || "").toLowerCase();
    payout.providerStatus = transferStatus || "pending";
    payout.lastError = "";
    if (transferStatus === "success") {
      payout.status = "SUCCESS";
      payout.settledAt = new Date();
      payout.settledBy = actorId;
      payout.settlementReference = payout.reference;
    } else if (["failed", "reversed"].includes(transferStatus)) {
      payout.status = "FAILED";
    } else {
      payout.status = "PENDING";
    }
    await payout.save();
    if (payout.status === "SUCCESS") {
      await require("./management/financialLedger.service")
        .recordOrganiserPayoutLedger({ payout, kind: "event", settlementMethod: "PAYSTACK_TRANSFER", actorId })
        .catch((err) => console.warn("[LEDGER EVENT PAYOUT]", err?.message || err));
    }
    return { payout };
  } catch (error) {
    const message = error.response?.data?.message || error.message || "Could not finalize transfer.";
    payout.lastError = message;
    await payout.save();
    const status = error.response?.status;
    throw Object.assign(new Error(message), {
      statusCode: status && status >= 400 && status < 500 ? 400 : 502,
    });
  }
}

async function resendEventPayoutTransferOtp(
  id,
  { gateway = getPaymentGateway() } = {},
) {
  const payout = await EventPayout.findById(id);
  if (!payout) throw fail("Event payout not found.", 404);
  if (!payout.providerTransferCode || payout.providerStatus !== "otp") {
    throw fail("This payout is not awaiting a Paystack OTP.", 409);
  }
  try {
    await gateway.resendTransferOtp({
      transferCode: payout.providerTransferCode,
      reason: "transfer",
    });
    return { resent: true };
  } catch (error) {
    const message = error.response?.data?.message || error.message || "Could not resend OTP.";
    const status = error.response?.status;
    throw Object.assign(new Error(message), {
      statusCode: status && status >= 400 && status < 500 ? 400 : 502,
    });
  }
}

async function setEventPayoutReleaseDelay(
  id,
  { releaseDelayHours, actorId = null, reason } = {},
) {
  let normalizedOverride;
  if (releaseDelayHours === null) {
    normalizedOverride = null;
  } else if (
    typeof releaseDelayHours === "boolean" ||
    releaseDelayHours === undefined ||
    (typeof releaseDelayHours === "string" && releaseDelayHours.trim() === "")
  ) {
    throw fail(
      `Release delay must be null or a number between 0 and ${MAX_EVENT_RELEASE_DELAY_HOURS} hours.`,
      400,
    );
  } else {
    const parsed = Number(releaseDelayHours);
    if (
      !Number.isFinite(parsed) ||
      parsed < 0 ||
      parsed > MAX_EVENT_RELEASE_DELAY_HOURS
    ) {
      throw fail(
        `Release delay must be null or a number between 0 and ${MAX_EVENT_RELEASE_DELAY_HOURS} hours.`,
        400,
      );
    }
    normalizedOverride = parsed;
  }

  const payout = await EventPayout.findById(id);
  if (!payout) throw fail("Event payout not found.", 404);
  if (!["HOLDING", "FROZEN"].includes(payout.status)) {
    throw fail(
      "Release delay can only be adjusted while a payout is HOLDING or FROZEN.",
      409,
    );
  }

  const event = await Event.findById(payout.event)
    .select("status schedule")
    .lean();
  if (!event) throw fail("Event not found for this payout.", 404);

  const defaultDelayHours = await readEventReleaseDelayHours();
  const effectiveDelayHours =
    normalizedOverride === null ? defaultDelayHours : normalizedOverride;
  const nextReleaseEligibleAt = computeEventReleaseEligibleAt(
    event,
    effectiveDelayHours,
  );

  const now = new Date();
  const previousOverride = payout.releaseDelayHoursOverride ?? null;
  payout.releaseDelayHoursOverride = normalizedOverride;
  payout.releaseEligibleAt = nextReleaseEligibleAt;

  let promotedToReady = false;
  if (
    payout.status === "HOLDING" &&
    nextReleaseEligibleAt &&
    nextReleaseEligibleAt <= now &&
    event.status !== "CANCELLED"
  ) {
    payout.status = "READY";
    promotedToReady = true;
  }

  const cleanReason = typeof reason === "string" ? reason.trim() : "";
  const summary =
    normalizedOverride === null
      ? `Release delay reset to platform default (${defaultDelayHours}h, was ${previousOverride === null ? "default" : `${previousOverride}h`})`
      : `Release delay set to ${normalizedOverride}h (was ${previousOverride === null ? `default ${defaultDelayHours}h` : `${previousOverride}h`})`;
  const auditNote = cleanReason ? `${summary} — ${cleanReason}` : summary;

  payout.attemptHistory = payout.attemptHistory || [];
  payout.attemptHistory.push({
    reference: payout.reference,
    status: payout.status,
    providerStatus: payout.providerStatus,
    lastError: auditNote.slice(0, 1000),
    recordedAt: now,
    actor: actorId,
  });

  await payout.save();
  return { payout, effectiveDelayHours, defaultDelayHours, promotedToReady };
}

module.exports = {
  DEFAULT_EVENT_RELEASE_DELAY_HOURS,
  MAX_EVENT_RELEASE_DELAY_HOURS,
  computeEventReleaseEligibleAt,
  buildEventPayoutReference,
  readEventReleaseDelayHours,
  computeRetainedCancelledEventEscrow,
  syncHoldingEventPayouts,
  setEventPayoutReleaseDelay,
  processEventPayout,
  initiateEventPayoutTransfer,
  finalizeEventPayoutTransfer,
  resendEventPayoutTransferOtp,
  freezeEventPayout,
  unfreezeEventPayout,
};
