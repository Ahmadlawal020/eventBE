const crypto = require("crypto");
const EventPayout = require("../models/client/eventPayout.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const Event = require("../models/client/event.schema");
const User = require("../models/client/user.schema");
const EventSettings = require("../models/management/eventSettings.schema");
const { getPaymentGateway } = require("./payment");

const fail = (message, statusCode = 400) =>
  Object.assign(new Error(message), { statusCode });

function computeEventReleaseEligibleAt(event, delayHours = 24) {
  const endMs = require("./eventEntry.service").eventEnd(event);
  if (!Number.isFinite(endMs)) return null;
  const hours = Number.isFinite(Number(delayHours))
    ? Math.max(0, Number(delayHours))
    : 24;
  return new Date(endMs + hours * 3600000);
}

function buildEventPayoutReference(eventId, occurrence = 0, currency = "NGN") {
  const curr = String(currency || "NGN").toLowerCase();
  const base = `evpay-${String(eventId).toLowerCase()}-${occurrence}`;
  return curr === "ngn" ? base : `${base}-${curr}`;
}

async function readEventReleaseDelayHours() {
  try {
    const settings = await EventSettings.getSingleton();
    const hours = settings?.escrow?.releaseDelayHours;
    return Number.isFinite(Number(hours)) ? Math.max(0, Number(hours)) : 24;
  } catch {
    return 24;
  }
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
      "_id eventId occurrence currency totalAmount platformFeeAmount organiserPayoutAmount payoutDestination",
    )
    .select("+payoutDestination")
    .lean();

  const groups = new Map();
  for (const b of eligibleBookings) {
    const occ = b.occurrence || 0;
    const currency = String(b.currency || "NGN").toUpperCase();
    const key = `${b.eventId}:${occ}:${currency}`;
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
    const gross = Math.max(0, Math.round(Number(b.totalAmount || 0)));
    const fee = Math.max(0, Math.round(Number(b.platformFeeAmount || 0)));
    const net = Number.isFinite(b.organiserPayoutAmount)
      ? Math.max(0, Math.round(b.organiserPayoutAmount))
      : Math.max(0, gross - fee);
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
    if (!event || event.status === "CANCELLED") continue;

    let destination = group.destination;
    if (!destination?.accountNumber || !destination?.bankCode) {
      const owner = await User.findById(event.createdBy)
        .select("bankDetails")
        .lean();
      destination = owner?.bankDetails || null;
    }
    if (!destination?.accountNumber || !destination?.bankCode) continue;

    const releaseEligibleAt = computeEventReleaseEligibleAt(event, delayHours);
    const reference = buildEventPayoutReference(
      event._id,
      group.occurrence,
      group.currency,
    );

    const existing = await EventPayout.findOne({
      event: event._id,
      occurrence: group.occurrence,
      currency: group.currency,
    }).lean();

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
    } else if (existing.status === "HOLDING") {
      await EventPayout.updateOne(
        { _id: existing._id, status: "HOLDING" },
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
    .select("_id event")
    .lean();

  for (const row of due) {
    const event = await Event.findById(row.event).select("status").lean();
    if (!event || event.status === "CANCELLED") continue;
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
      if (!event || event.status === "CANCELLED") {
        await write({
          status: "CANCELLED",
          lastError: "Event is cancelled; payout aborted",
        });
        return;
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

module.exports = {
  computeEventReleaseEligibleAt,
  buildEventPayoutReference,
  syncHoldingEventPayouts,
  processEventPayout,
  freezeEventPayout,
  unfreezeEventPayout,
};
