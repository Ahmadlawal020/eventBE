const mongoose = require("mongoose");
const Booking = require("../models/client/eventCenterBooking.schema");
const Venue = require("../models/client/eventCenter.schema");
const Refund = require("../models/client/eventCenterRefund.schema");
const Payout = require("../models/client/venuePayout.schema");
const { bookingSessions } = require("./bookingAttendance.service");
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const { queueNotices } = require("./eventCenterRefundNotifications.service");
const { resolveBookingSettlementModel } = require("./settlementRouting.service");
const { applyCancellationFeeWithMinimumFloor } = require("./payment/refundLimits");
const {
  readFinanceSettings,
  shouldAutoApproveEscrowRefund,
} = require("./financeSettings.service");

function cancellationTerms(booking, now = new Date()) {
  const policy = booking.cancellationPolicy || {};
  const sessions = bookingSessions(booking);
  const startsAt = sessions.length ? new Date(Math.min(...sessions.map(s => +new Date(s.startsAt)))) : null;
  const hasStarted = Boolean(startsAt && now >= startsAt);
  const hasUpcomingSession = sessions.some(s => new Date(s.startsAt) > now);
  const noticeHours = policy.noticeHours ?? 24;
  const deadline = startsAt ? new Date(+startsAt - noticeHours * 3600000) : null;
  const activeBase = ["ACTIVE", "CONFIRMED"].includes(booking.status) && booking.paymentStatus === "COMPLETED" &&
    !booking.paymentResolutionRequired && !booking.refund?.state;
  const canOrganiserCancel = Boolean(activeBase && hasUpcomingSession);
  return { policy, deadline, hasStarted, canOrganiserCancel,
    canGuestCancel: Boolean(activeBase && !booking.checkIn?.isCheckedIn && startsAt && now < startsAt && policy.allowGuestCancellation === true && deadline && now <= deadline) };
}
function refundAmount(booking) {
  const amount = booking.subtotalPrice?.amount;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0 ||
      amount > booking.totalPrice.amount || !Number.isSafeInteger(Math.round(amount * 100)))
    throw fail("This booking needs a price review by support before cancellation.", 409);
  return Math.round(amount * 100);
}
async function adjustedRefund(booking, session = null, options = {}) {
  if (booking.rescheduleCheckoutId) throw fail("Finish or check the pending reschedule payment before cancelling.", 409);
  const record = await require("../models/client/bookingOperations.schema").findById(`${booking.eventCenter}:${booking._id}`).session(session).lean();
  let baseRefundMinor;
  if (!record?.rescheduleAdjustment) {
    baseRefundMinor = refundAmount(booking);
  } else {
    const blocking = (record.refunds || []).filter(
      (r) =>
        r.status === "SENT" ||
        (r.status === "APPROVED" && (r.settlement?.id || r.receipt?.uploadedAt)),
    );
    if (blocking.length > 0) {
      const hasSentOrProof = blocking.some(
        (r) => r.status === "SENT" || r.receipt?.uploadedAt,
      );
      throw fail(
        hasSentOrProof
          ? "Complete the outstanding reschedule refund before cancelling."
          : "Finish or cancel the prepared reschedule refund before cancelling.",
        409,
      );
    }
    const adjustment = (record.payments || []).reduce((sum, p) => sum + (p.kind === "PAYMENT" ? p.amountMinor - (p.platformFeeMinor || 0) : p.kind === "REFUND" ? -p.amountMinor : 0), 0);
    baseRefundMinor = Math.max(0, refundAmount(booking) + adjustment);
  }
  if (options?.applyCancellationFee) {
    return applyCancellationFeeWithMinimumFloor(
      baseRefundMinor,
      booking.cancellationPolicy?.cancellationFeePercentage,
      {
        currency: booking.totalPrice?.currency || "NGN",
        enforceProviderMinimum: options?.enforceProviderMinimum ?? true,
      },
    ).refundMinor;
  }
  return baseRefundMinor;
}
async function preview(booking, guest = false) {
  const terms = cancellationTerms(booking);
  const [payout, financeSettings] = await Promise.all([
    Payout.findOne({ booking: booking._id }).lean(),
    readFinanceSettings(),
  ]);
  let grossRefundMinor = null;
  let priceError;
  try { grossRefundMinor = await adjustedRefund(booking); } catch (error) { priceError = error.message; }
  const rawPct = Number(terms.policy.cancellationFeePercentage || 0);
  const feePct = guest && Number.isFinite(rawPct) && rawPct > 0 ? Math.min(100, rawPct) : 0;
  const feeCalc = grossRefundMinor !== null
    ? applyCancellationFeeWithMinimumFloor(grossRefundMinor, feePct, {
        currency: booking.totalPrice?.currency || "NGN",
        enforceProviderMinimum: true,
        domain: "eventCenter",
      })
    : null;
  const cancellationFeeMinor = feeCalc ? feeCalc.cancellationFeeMinor : 0;
  const feeAdjustedForMinimum = feeCalc ? feeCalc.feeAdjustedForMinimum : false;
  const minProviderRefundMinor = feeCalc ? feeCalc.minProviderRefundMinor : null;
  const amount = feeCalc ? feeCalc.refundMinor : null;
  const maxDays =
    terms.policy.refundDays ||
    financeSettings?.eventCenterRefunds?.deadlines?.defaultCancellationRefundDays ||
    7;
  const minDays = terms.policy.refundMinDays != null ? Math.min(terms.policy.refundMinDays, maxDays) : maxDays;
  const deadlineText = minDays < maxDays ? `${minDays}-${maxDays} days` : `${maxDays} ${maxDays === 1 ? "day" : "days"}`;
  const settlementModel = resolveBookingSettlementModel(booking);
  const payoutLeaseActive = Boolean(
    payout &&
      payout.leaseUntil &&
      new Date(payout.leaseUntil) > new Date() &&
      payout.status !== "CANCELLED",
  );
  const canRefundFromEscrow =
    settlementModel === "ESCROW" &&
    !payoutLeaseActive &&
    (!payout || ["HOLDING", "READY", "FROZEN", "CANCELLED"].includes(payout.status));
  const escrowSettling =
    settlementModel === "ESCROW" &&
    Boolean(
      payoutLeaseActive ||
        (payout && ["PREPARING", "SUBMITTING", "PENDING", "FAILED", "NEEDS_ATTENTION"].includes(payout.status)),
    );
  const payoutReady = !escrowSettling;
  const refundRail = canRefundFromEscrow ? "PLATFORM_ESCROW" : "ORGANISER_DIRECT";
  const feeNote = cancellationFeeMinor > 0
    ? feeAdjustedForMinimum
      ? `A ${feePct}% cancellation fee was reduced so your refund meets the payment provider's minimum refund threshold. `
      : `A ${feePct}% cancellation fee applies per the policy saved at booking. `
    : feeAdjustedForMinimum
      ? "The cancellation fee was waived so your refund meets the payment provider's minimum refund threshold. "
      : "";
  return { ...terms, payoutStatus: payout?.status || null, refundRail, canCancel: (guest ? terms.canGuestCancel : terms.canOrganiserCancel) && amount !== null && payoutReady,
    refundMinor: amount, grossRefundMinor, cancellationFeeMinor, feeAdjustedForMinimum, minProviderRefundMinor, cancellationFeePercentage: Number(terms.policy.cancellationFeePercentage || 0), currency: booking.totalPrice.currency,
    terms: amount === 0 && cancellationFeeMinor > 0
      ? feeNote + "No refund is due if you cancel this booking."
      : canRefundFromEscrow
        ? feeNote + "This booking is held in platform escrow. If cancelled, Munasaba will stage a refund for management review before initiating it via Paystack (excluding platform fees)."
        : terms.hasStarted
          ? feeNote + "This booking has already started. Any refund for the remaining cancelled time is handled manually by the organiser within " + deadlineText + ". Platform fees are excluded."
          : feeNote + "The organiser refunds the " + (cancellationFeeMinor > 0 ? "remaining " : "") + "booking price manually within " + deadlineText +
            ". Platform fees are excluded. Submit bank details from your ticket, then confirm only after receiving the money.",
    unavailableReason: !payoutReady
      ? "Organiser payout is still settling. Try again once settlement completes or contact support."
      : amount === null ? priceError || "This booking needs a price review by support." : "Cancellation is unavailable or its deadline has passed." };
}
async function cancel(id, { actor, guest = false, reason = "", expectedRefundMinor, adminOverride = false } = {}) {
  if (typeof reason !== "string" || reason.length > 1000) throw fail("Keep the cancellation reason under 1000 characters.");
  return mongoose.connection.transaction(async session => {
    const booking = await Booking.findById(id).session(session);
    if (!booking) throw fail("Booking not found.", 404);
    const owner = guest ? booking.buyer : booking.organiser;
    if (!adminOverride && String(owner) !== String(actor)) {
      let permitted = false;
      if (!guest) {
        const venueForAuth = await Venue.findById(booking.eventCenter).select("_id createdBy").session(session).lean();
        permitted = await require("./venueAccess.service").hasVenuePermission(actor, venueForAuth, ["MANAGE_BOOKINGS"]);
      }
      if (!permitted) throw fail("You cannot cancel this booking.", 403);
    }
    if (booking.status === "CANCELLED") return booking;
    const settlementModel = resolveBookingSettlementModel(booking);
    const payout = await Payout.findOne({ booking: booking._id }).session(session);
    const payoutLeaseActive = Boolean(
      payout &&
        payout.leaseUntil &&
        new Date(payout.leaseUntil) > new Date() &&
        payout.status !== "CANCELLED",
    );
    const escrowSettling =
      settlementModel === "ESCROW" &&
      Boolean(
        payoutLeaseActive ||
          (payout && ["PREPARING", "SUBMITTING", "PENDING", "FAILED", "NEEDS_ATTENTION"].includes(payout.status)),
      );
    if (escrowSettling) {
      throw fail("Organiser payout is currently settling. Wait until settlement completes or contact support.", 409);
    }
    const canRefundFromEscrow =
      settlementModel === "ESCROW" &&
      !payoutLeaseActive &&
      (!payout || ["HOLDING", "READY", "FROZEN", "CANCELLED"].includes(payout.status));
    const terms = cancellationTerms(booking);
    if (!adminOverride && !(guest ? terms.canGuestCancel : terms.canOrganiserCancel))
      throw fail(guest ? "Cancellation is not allowed or the cancellation deadline has passed." : "Only paid bookings that have not started can be cancelled.", 409);
    if (adminOverride && (!["ACTIVE", "CONFIRMED"].includes(booking.status) || booking.paymentStatus !== "COMPLETED"))
      throw fail("Only active or confirmed paid bookings can be cancelled.", 409);
    const grossRefundMinor = await adjustedRefund(booking, session, { applyCancellationFee: false });
    const amountMinor = guest
      ? applyCancellationFeeWithMinimumFloor(
          grossRefundMinor,
          booking.cancellationPolicy?.cancellationFeePercentage,
          {
            currency: booking.totalPrice?.currency || "NGN",
            enforceProviderMinimum: true,
            domain: "eventCenter",
          },
        ).refundMinor
      : grossRefundMinor;
    if (expectedRefundMinor !== undefined && expectedRefundMinor !== amountMinor) throw fail("The refund amount changed. Refresh before cancelling.", 409);
    const venue = await Venue.findById(booking.eventCenter).session(session);
    if (!venue) throw fail("Venue not found.", 404);
    const now = new Date();
    booking.status = "CANCELLED";
    require("./venueReschedulePolicy.service").closeCancelledBookingRequest(booking, actor, now);
    const financeSettings = await readFinanceSettings();
    const autoApproveVenueRefund = shouldAutoApproveEscrowRefund(
      financeSettings,
      "eventCenter",
      amountMinor,
    );
    const defaultVenueRefundDays =
      financeSettings?.eventCenterRefunds?.deadlines?.defaultCancellationRefundDays ||
      7;
    if (canRefundFromEscrow) {
      if (payout && payout.status !== "CANCELLED") {
        const payoutMinor = Number.isFinite(Number(payout.amountMinor))
          ? Math.max(0, Math.round(Number(payout.amountMinor)))
          : 0;
        const retainedMinor =
          guest && grossRefundMinor > amountMinor
            ? Math.max(0, payoutMinor - amountMinor)
            : 0;
        if (retainedMinor > 0) {
          payout.amountMinor = retainedMinor;
          payout.status = "FROZEN";
          payout.frozenAt = now;
          payout.freezeReason =
            amountMinor > 0
              ? "Guest cancelled with retained cancellation fee; confirm guest refund before releasing retained payout."
              : "Guest cancelled with 100% cancellation fee; management review required before releasing retained payout.";
        } else {
          payout.status = "CANCELLED";
        }
        await payout.save({ session });
      }
      booking.cancellation = { at: now, actor, mode: "cancel", reason: reason.trim() };
      if (amountMinor > 0) {
        booking.paymentResolutionRequired = true;
        booking.refund = {
          state: autoApproveVenueRefund ? "QUEUED" : "PENDING_APPROVAL",
          requestedAt: now,
          amountMinor,
        };
      }
    } else {
      booking.cancellation = { at: now, actor, mode: "cancel", reason: reason.trim(), refundMode: "DIRECT" };
    }
    await booking.save({ session });
    const [createdRefund] = !canRefundFromEscrow && amountMinor > 0 ? await Refund.create([{
      resourceTitle: venue.venueName, eventCenterId: venue._id, bookingId: booking._id, ticketId: booking._id,
      buyer: booking.buyer, originalBuyer: booking.transferHistory?.[0]?.fromUser || booking.buyer,
      organiser: booking.organiser, amountMinor, currency: booking.totalPrice.currency,
      dueAt: new Date(+now + (terms.policy.refundDays || defaultVenueRefundDays) * 86400000),
    }], { session }) : [];
    await Venue.updateOne({ _id: venue._id }, { $pull: {
      "availability.unavailableDates": { bookingId: String(id) },
      "availability.unavailableSlots": { bookingId: String(id) },
    } }, { session });
    const { resolveActorContext, recordVenueActivity } = require("./recordAudit.service");
    const actorCtx = await resolveActorContext({
      actorId: actor,
      listing: venue,
      listingType: "EventCenter",
      listingId: venue._id,
      explicitRole: adminOverride ? "ADMIN" : guest ? "GUEST" : null,
      session,
    });
    const opsRecord = await require("../models/client/bookingOperations.schema").findById(`${venue._id}:${booking._id}`).session(session);
    if (opsRecord) {
      const unprepared = (opsRecord.refunds || []).filter(
        (r) => r.status === "APPROVED" && !r.settlement?.id && !r.receipt?.uploadedAt,
      );
      if (unprepared.length > 0) {
        for (const r of unprepared) {
          r.status = "CANCELLED";
          r.cancelledAt = now;
          r.cancelledBy = actor;
          r.cancellationReason = "Superseded by booking cancellation";
        }
        opsRecord.revision = (opsRecord.revision || 0) + 1;
        opsRecord.audit = opsRecord.audit || [];
        opsRecord.audit.push({
          action: "REFUND_CANCELLED",
          actor,
          actorRole: actorCtx.actorRole,
          actorSnapshot: actorCtx.actorSnapshot,
          at: now,
          reason: "Superseded by booking cancellation",
        });
        await opsRecord.save({ session });
      }
    }
    await require("../models/client/bookingHistory.schema").create([{
      eventCenter: venue._id, ticket: id, bookingId: String(id), bookingType: "PLATFORM",
      bookingUnit: booking.bookingUnit, action: "CANCELLED", performedBy: actor,
      actorRole: actorCtx.actorRole, actorSnapshot: actorCtx.actorSnapshot,
      dates: booking.selectedDates, totalPrice: booking.rescheduledPrice || booking.totalPrice, refundMinor: amountMinor, reason: reason.trim(),
    }], { session });
    await recordVenueActivity({
      eventCenter: venue._id,
      venueDoc: venue,
      organiser: booking.organiser,
      action: "BOOKING_CANCELLED",
      actorId: actor,
      actorRole: actorCtx.actorRole,
      bookingId: String(id),
      guestName: booking.guestDetails?.fullName || "Guest",
      amountMinor,
      currency: booking.totalPrice?.currency || "NGN",
      summary: `${guest ? "Guest" : adminOverride ? "Admin" : "Host"} cancelled venue booking (${String(id).slice(-6)})`,
      reason: reason.trim(),
      session,
    });
    const directNotices = [
      { key: (canRefundFromEscrow ? "venue-escrow-cancelled:" : "venue-direct-cancelled:") + id, recipient: booking.buyer, type: "BOOKING_CANCELLED",
        title: "Booking cancelled",
        message: amountMinor
          ? canRefundFromEscrow
            ? "Your booking was cancelled. Your refund from escrow is pending management review before Paystack initiation (excluding platform fees)."
            : "Open your refund details to submit bank details and track your direct refund."
          : "Your event center booking was cancelled. No payment refund is due.",
        data: createdRefund
          ? { screen: "VenueRefundDetails", refundId: String(createdRefund._id), ticketId: String(id), bookingId: String(id) }
          : { screen: "TicketDetails", ticketId: String(id), bookingId: String(id) } },
    ];
    const directHostRecipients = [...new Set([booking.organiser, ...(venue.coOrganisers || [])].filter(Boolean).map(String))];
    for (const recipient of directHostRecipients) {
      directNotices.push({
        key: recipient === String(booking.organiser) ? "venue-direct-refund:" + id : `venue-direct-refund:${id}:${recipient}`,
        recipient,
        type: "SYSTEM",
        title: "Event center booking cancelled",
        message: amountMinor
          ? canRefundFromEscrow
            ? "The booking was cancelled. The escrow payout was cancelled and the refund is pending management review."
            : "A booking-price refund is due. Open the booking refund to arrange direct payment."
          : "The booking was cancelled. No refund is due.",
        data: canRefundFromEscrow
          ? { screen: "VenueBookingOperations", bookingId: String(id), venueId: String(venue._id) }
          : { screen: "OrganiserVenueRefund", bookingId: String(id), ...(createdRefund ? { refundId: String(createdRefund._id) } : {}) },
      });
    }
    await queueNotices(directNotices, session);
    return booking;
  });
}
module.exports = { cancellationTerms, refundAmount, adjustedRefund, preview, cancel };
