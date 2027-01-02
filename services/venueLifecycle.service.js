const mongoose = require("mongoose");
const Booking = require("../models/client/eventCenterBooking.schema");
const Venue = require("../models/client/eventCenter.schema");
const Payout = require("../models/client/venuePayout.schema");
const History = require("../models/client/bookingHistory.schema");
const { fail, venueQuote } = require("./checkoutSafety.service");
const { bookingSessions } = require("./bookingAttendance.service");
const { resolveVenueTimeZone } = require("./locationTimeZone");
function assertFutureBooking(booking) {
  const sessions = bookingSessions(booking);
  if (!sessions.length || sessions.some(s => new Date(s.startsAt) <= new Date()) || booking.checkIn?.isCheckedIn)
    throw fail("Started bookings require support review and cannot be changed automatically.", 409);
}
async function history(booking, action, actor, session, extra = {}) {
  const { explicitRole, ...historyFields } = extra;
  const { resolveActorContext } = require("./recordAudit.service");
  const actorCtx = await resolveActorContext({
    actorId: actor,
    listingType: "EventCenter",
    listingId: booking.eventCenter,
    explicitRole: explicitRole || null,
    session,
  });
  await History.create([{ eventCenter: booking.eventCenter, ticket: booking._id,
    bookingId: String(booking._id), bookingType: "PLATFORM", bookingUnit: booking.bookingUnit,
    action, performedBy: actorCtx.performedBy, actorRole: actorCtx.actorRole, actorSnapshot: actorCtx.actorSnapshot,
    dates: booking.selectedDates, totalPrice: booking.totalPrice,
    guestName: booking.guestDetails?.fullName, ...historyFields }], { session });
}
async function cancelVenueBooking(id, { actor = null, mode = "cancel", reason, expectedRefundMinor, adminOverride = false } = {}) {
  return mongoose.connection.transaction(async session => {
    const booking = await Booking.findById(id).session(session);
    if (!booking) throw fail("Booking not found.", 404);
    if (mode === "withdraw" && String(booking.buyer) !== String(actor)) throw fail("Only the guest can withdraw this request.", 403);
    if (booking.status === "CANCELLED") return booking;
    if (booking.rescheduleCheckoutId) throw fail("Finish or check the pending reschedule payment before cancelling.", 409);
    if (mode === "cancel") {
      if (!["ACTIVE", "CONFIRMED"].includes(booking.status)) throw fail("Only active or confirmed bookings can be cancelled.", 409);
      if (!adminOverride) assertFutureBooking(booking);
    } else {
      if (booking.status !== "PENDING_REVIEW") throw fail("This booking is no longer awaiting review.", 409);
      if (mode === "decline" && !adminOverride) require("./venueReviewPolicy.service").assertReviewOpen(booking);
      if (mode === "expire" && !adminOverride && require("./venueReviewPolicy.service").reviewDeadline(booking) > new Date()) throw fail("Review deadline has not passed.", 409);
    }
    const payout = await Payout.findOne({ booking: id }).session(session);
    if (payout && payout.status !== "CANCELLED") {
      if (!["HOLDING", "READY", "FROZEN"].includes(payout.status) || (payout.leaseUntil && payout.leaseUntil > new Date())) {
        throw fail("Payout has started. Contact support to reconcile the payout before cancellation.", 409);
      }
      payout.status = "CANCELLED";
      await payout.save({ session });
    }
    const userActor = adminOverride ? null : actor;
    const refundMinor = booking.paymentStatus === "COMPLETED" && booking.paymentReference ? Math.round(booking.totalPrice.amount * 100) : 0;
    const canAutoRefundEscrow = refundMinor > 0 && require("./settlementRouting.service").resolveBookingSettlementModel(booking) === "ESCROW";
    if (expectedRefundMinor !== undefined && expectedRefundMinor !== refundMinor) throw fail("The refund amount changed. Review cancellation again.", 409);
    booking.status = "CANCELLED";
    booking.cancellation = {
      ...(booking.cancellation?.toObject ? booking.cancellation.toObject() : booking.cancellation || {}),
      at: new Date(),
      ...(userActor ? { actor: userActor } : {}),
      mode,
      ...(reason ? { reason } : {}),
    };
    require("./venueReschedulePolicy.service").closeCancelledBookingRequest(booking, userActor);
    booking.reviewedAt = new Date();
    if (refundMinor) booking.paymentResolutionRequired = true;
    if (canAutoRefundEscrow) {
      let autoApproveVenueRefund = false;
      try {
        const {
          readFinanceSettings,
          shouldAutoApproveEscrowRefund,
        } = require("./financeSettings.service");
        const financeSettings = await readFinanceSettings();
        autoApproveVenueRefund = shouldAutoApproveEscrowRefund(
          financeSettings,
          "eventCenter",
          refundMinor,
        );
      } catch {
        autoApproveVenueRefund = false;
      }
      booking.refund = {
        state: autoApproveVenueRefund ? "QUEUED" : "PENDING_APPROVAL",
        requestedAt: new Date(),
        amountMinor: refundMinor,
      };
    }
    await booking.save({ session });
    await Venue.updateOne({ _id: booking.eventCenter }, { $pull: {
      "availability.unavailableDates": { bookingId: String(id) },
      "availability.unavailableSlots": { bookingId: String(id) },
    } }, { session });
    await history(
      booking,
      mode === "decline" ? "DECLINED" : mode === "expire" ? "EXPIRED" : "CANCELLED",
      userActor,
      session,
      { reason, ...(adminOverride ? { explicitRole: "ADMIN" } : {}) },
    );
    const notices = [{
      key: "venue-cancelled:" + id, recipient: booking.buyer, type: "BOOKING_CANCELLED",
      title: mode === "decline" ? "Booking request declined" : mode === "expire" ? "Booking request expired" : "Booking cancelled",
      message: refundMinor
        ? canAutoRefundEscrow
          ? mode === "decline"
            ? "Your booking request was declined. Your refund is pending management review before Paystack initiation."
            : mode === "expire"
              ? "Your booking request expired before approval. Your refund is pending management review before Paystack initiation."
              : "Your booking was cancelled. Your refund is pending management review before Paystack initiation."
          : "Your booking was cancelled. Submit your bank details in Payment History for manual refund processing."
        : "Your booking was cancelled.",
      data: { screen: "TicketDetails", ticketId: String(id), bookingId: String(id) },
    }];
    if (mode === "withdraw" || mode === "expire" || adminOverride) {
      const venueDoc = await Venue.findById(booking.eventCenter).select("venueName coOrganisers").session(session).lean();
      const guestLabel = booking.guestDetails?.fullName || "A guest";
      const venueLabel = venueDoc?.venueName || "your event center";
      const hostRecipients = [...new Set([booking.organiser, ...(venueDoc?.coOrganisers || [])].filter(Boolean).map(String))]
        .filter(r => r !== String(booking.buyer));
      for (const recipient of hostRecipients) {
        notices.push({
          key: `venue-${adminOverride ? "admin-cancel" : mode}:${id}:${recipient}`,
          recipient,
          type: mode === "expire" ? "BOOKING_EXPIRED" : "BOOKING_CANCELLED",
          targetRole: "organiser",
          title: adminOverride
            ? "Booking request cancelled by support"
            : mode === "withdraw"
              ? "Booking request withdrawn"
              : "Booking request expired",
          message: adminOverride
            ? `${guestLabel}'s booking request for ${venueLabel} was cancelled by platform support${reason ? `: ${reason}` : ""}. The held dates have been released.`
            : mode === "withdraw"
              ? `${guestLabel} withdrew their pending booking request for ${venueLabel}. The held dates have been released.`
              : `${guestLabel}'s booking request for ${venueLabel} expired before approval. The held dates have been released.`,
          data: { screen: "VenueBookingOperations", bookingId: String(id), ticketId: String(id), venueId: String(booking.eventCenter), targetRole: "organiser" },
        });
      }
    }
    await require("./eventCenterRefundNotifications.service").queueNotices(notices, session);
    return booking;
  });
}
// Both the organiser preview and final transactional approval use these checks.
// Only this booking's own reservations may be excluded from conflict detection.
async function quoteReschedule(booking, venue, dates, { allowPriceChange = false, allowAvailabilityOverride = false } = {}) {
  if (booking?.rescheduleCheckoutId) throw fail("Finish or check the pending reschedule payment first.", 409);
  if (!booking || !["ACTIVE", "CONFIRMED"].includes(booking.status) || booking.paymentStatus !== "COMPLETED")
    throw fail("Only paid active bookings can be rescheduled.", 409);
  if (booking.paymentResolutionRequired || booking.refund?.state)
    throw fail("Resolve this booking payment or refund before rescheduling.", 409);
  if (require("./venueReschedulePolicy.service").rescheduleAllowance(booking).limitReached)
    throw fail("This booking has used all its allowed reschedules.", 409);
  assertFutureBooking(booking);
  if (!venue || venue.status !== "LISTED" || venue.archivedAt) throw fail("Venue is not accepting bookings.", 409);
  const candidate = venue.toObject ? venue.toObject() : { ...venue, availability: { ...venue.availability } };
  for (const key of ["unavailableDates", "unavailableSlots"])
    candidate.availability[key] = (candidate.availability[key] || []).filter(entry => String(entry.bookingId) !== String(booking._id));
  const quote = venueQuote(candidate, { selectedDates: dates, bookingUnit: booking.bookingUnit }, { organiserOverride: allowAvailabilityOverride });
  const warnings = allowAvailabilityOverride ? await require("./organiserScheduleWarnings.service").getWarnings(candidate, quote.selectedDates, booking.bookingUnit) : [];
  if (!allowAvailabilityOverride) await require("./venueCalendarMutation.service").validateManualBookingWindow(quote.selectedDates);
  if (quote.duration !== booking.duration) throw fail(`Rescheduling must preserve the original duration of ${booking.duration} ${booking.bookingUnit}s.`, 409);
  if (quote.currency !== booking.totalPrice.currency) throw fail("Rescheduling cannot change the booking currency.", 409);
  if (!allowPriceChange && Math.round(quote.subtotalAmount * 100) !== Math.round((booking.subtotalPrice?.amount ?? NaN) * 100))
    throw fail("Review the new booking price before accepting this reschedule.", 409);
  return { candidate, quote, warnings };
}
async function rescheduleVenueBooking(id, dates, actor, requestId, options = {}) {
  return mongoose.connection.transaction(async session => {
    const booking = await Booking.findById(id).session(session);
    if (!booking || !["ACTIVE", "CONFIRMED"].includes(booking.status) || booking.paymentStatus !== "COMPLETED") throw fail("Only paid active bookings can be rescheduled.", 409);
    assertFutureBooking(booking);
    if (booking.rescheduledPrice?.amount != null && !options.reviewToken) throw fail("Review the current dates and price before rescheduling again.", 409);
    const venue = await Venue.findById(booking.eventCenter).session(session);
    if (!venue || venue.status !== "LISTED") throw fail("Venue is not accepting bookings.", 409);
    await require("./venueAccess.service").requireVenuePermission(actor, venue, ["MANAGE_CALENDAR"]);
    if (requestId && (booking.rescheduleRequest?.id !== requestId || booking.rescheduleRequest.status !== "PENDING")) throw fail("This reschedule request has changed.", 409);
    if (requestId) dates = booking.rescheduleRequest.dates.map(d => d.toObject());
    // Re-read and validate inside the transaction; a review preview never reserves inventory.
    // Saving the same venue document as checkout forces concurrent writers to retry.
    const { candidate, quote, warnings } = await quoteReschedule(booking, venue, dates, { allowPriceChange: !!options.reviewToken, allowAvailabilityOverride: !!options.reviewToken });
    let priceReview;
    if (options.reviewToken) {
      await require("./venueAccess.service").requireVenuePermission(actor, venue, ["VIEW_FINANCES"]);
      const finance = require("./venueRescheduleFinance.service");
      const record = await require("./bookingOperations.service").getRecord(venue._id, booking, session);
      priceReview = finance.review(booking, venue, quote, record, warnings);
      finance.assertReview(priceReview, options.reviewToken);
      await finance.saveAgreement(booking, priceReview, actor, session);
      booking.rescheduledPrice = { amount: priceReview.newPriceMinor / 100, currency: quote.currency };
    }
    const previousDates = booking.selectedDates.map(d => d.toObject());
    booking.selectedDates = quote.selectedDates;
    booking.rescheduleCount = (booking.rescheduleCount ?? 0) + 1;
    if (booking.rescheduleRequest?.status === "PENDING") {
      booking.rescheduleRequest.status = requestId ? "ACCEPTED" : "DECLINED";
      booking.rescheduleRequest.resolvedAt = new Date(); booking.rescheduleRequest.resolvedBy = actor;
      if (!requestId) {
        booking.rescheduleRequest.resolutionCode = "SUPERSEDED";
        booking.rescheduleRequest.resolutionReason = "The organiser moved the booking to different dates. Review your updated booking schedule.";
      }
    }
    for (const key of ["unavailableDates", "unavailableSlots"]) venue.availability[key] = candidate.availability[key];
    const field = booking.bookingUnit === "day" ? "unavailableDates" : "unavailableSlots";
    venue.availability[field].push(...quote.selectedDates.map(d => ({ ...d, type: "BOOKED", bookingId: String(id), clientName: booking.guestDetails?.fullName, clientPhone: booking.guestDetails?.phoneNumber, clientEmail: booking.guestDetails?.email })));
    await venue.save({ session });
    await booking.save({ session });
    if (booking.settlementModel === "ESCROW") {
      await require("./venuePayout.service").applyEscrowRescheduleTopUp({
        booking,
        attempt: null,
        session,
      });
    }
    await require("./venueBookingEvents.service").recordVenueEvent(booking, "RESCHEDULED", actor, session, { previousDates, ...(priceReview ? { scheduleWarnings: priceReview.warnings, previousPrice: { amount: priceReview.previousPriceMinor / 100, currency: priceReview.currency }, totalPrice: booking.rescheduledPrice, priceDifferenceMinor: priceReview.priceDifferenceMinor, balanceMinor: priceReview.balanceMinor, refundMinor: priceReview.refundMinor, reason: options.reason || (requestId ? booking.rescheduleRequest?.reason : null) || "Organiser approved rescheduling with direct settlement" } : { previousPrice: booking.totalPrice }) });
    if (booking.buyer) {
      const venueLabel = venue.venueName || "Venue";
      const fmt = (minor, curr) => `${curr} ${(minor / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      const title = priceReview?.refundMinor > 0
        ? "Reschedule approved — refund due"
        : priceReview?.balanceMinor > 0
          ? "Reschedule approved — balance due"
          : "Reschedule approved";
      const message = priceReview?.refundMinor > 0
        ? `${venueLabel}: your new dates are confirmed and a refund of ${fmt(priceReview.refundMinor, priceReview.currency)} is due. Open your ticket to submit your bank details.`
        : priceReview?.balanceMinor > 0
          ? `${venueLabel}: your new dates are confirmed with a remaining balance of ${fmt(priceReview.balanceMinor, priceReview.currency)}. Open your ticket for details.`
          : `${venueLabel}: your booking dates have been updated. Open your ticket to view your new schedule.`;
      await require("./eventCenterRefundNotifications.service").queueNotices([{
        key: `reschedule-approved:${booking._id}:${booking.rescheduleCount}`,
        recipient: String(booking.buyer),
        sender: actor,
        type: "SYSTEM",
        title,
        message,
        data: { screen: "TicketDetails", bookingId: String(booking._id), ticketId: String(booking._id), venueId: String(venue._id) },
      }], session);
    }
    return booking;
  });
}
async function getVenueRemovalEligibility(id, actor, { session = null } = {}) {
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid event center ID.", 400);
  const venue = await Venue.findById(id).session(session);
  if (!venue) throw fail("Venue not found.", 404);
  if (String(venue.createdBy) !== String(actor)) throw fail("Only the owner can remove this listing.", 403);
  if (venue.archivedAt) throw fail("This venue has already been removed.", 409);

  const blockers = [];
  if (venue.legalHold?.active) {
    blockers.push({
      code: "LEGAL_HOLD",
      label: "Active legal hold",
      count: 1,
      message: "This venue is under an active legal hold and cannot be archived.",
      actionHint: "support",
    });
  }

  const EventCenterRefund = require("../models/client/eventCenterRefund.schema");
  const BookingOperations = require("../models/client/bookingOperations.schema");
  const VenueRescheduleCheckout = require("../models/client/venueRescheduleCheckout.schema");
  const TicketTransferRequest = require("../models/client/ticketTransferRequest.schema");

  const [
    activeBookingsCount,
    pendingRescheduleBookingsCount,
    activeRescheduleCheckoutsCount,
    outstandingPlatformRefundsCount,
    outstandingDirectRefundsCount,
    records,
    manualHistory,
    bookingIdDocs,
  ] = await Promise.all([
    Booking.countDocuments({
      eventCenter: id,
      status: { $in: ["ACTIVE", "CONFIRMED", "PENDING_REVIEW"] },
    }).session(session),
    Booking.countDocuments({
      eventCenter: id,
      $or: [
        { "rescheduleRequest.status": "PENDING" },
        { rescheduleCheckoutId: { $ne: null } },
      ],
    }).session(session),
    VenueRescheduleCheckout.countDocuments({
      eventCenter: id,
      $or: [
        { status: "ACTIVE" },
        { paymentStatus: "FAILED_REFUND" },
        { paymentResolutionRequired: true },
        { "refund.state": { $in: ["PENDING_APPROVAL", "QUEUED", "SUBMITTING", "PENDING", "NEEDS_ATTENTION"] } },
      ],
    }).session(session),
    Booking.countDocuments({
      eventCenter: id,
      $or: [
        { paymentStatus: "FAILED_REFUND" },
        { paymentResolutionRequired: true },
        { "refund.state": { $in: ["PENDING_APPROVAL", "QUEUED", "SUBMITTING", "PENDING", "NEEDS_ATTENTION"] } },
      ],
    }).session(session),
    EventCenterRefund.countDocuments({
      eventCenterId: id,
      status: { $ne: "CONFIRMED_BY_BUYER" },
    }).session(session),
    BookingOperations.find({ eventCenter: id }).session(session).lean(),
    History.find({ eventCenter: id, bookingType: "MANUAL" }).session(session).lean(),
    Booking.find({ eventCenter: id }).select("_id").session(session).lean(),
  ]);

  if (activeBookingsCount > 0) {
    blockers.push({
      code: "ACTIVE_BOOKINGS",
      label: "Active or pending bookings",
      count: activeBookingsCount,
      message: "Complete, decline, or cancel all active, confirmed, and pending-review bookings before removing this venue.",
      actionHint: "bookings-refunds",
    });
  }

  const pendingReschedulesCount = pendingRescheduleBookingsCount + activeRescheduleCheckoutsCount;
  if (pendingReschedulesCount > 0) {
    blockers.push({
      code: "PENDING_RESCHEDULES",
      label: "Pending reschedules",
      count: pendingReschedulesCount,
      message: "Resolve all pending reschedule requests and reschedule payments or refunds before removing this venue.",
      actionHint: "bookings-refunds",
    });
  }

  if (outstandingPlatformRefundsCount > 0) {
    blockers.push({
      code: "OUTSTANDING_PLATFORM_REFUNDS",
      label: "Outstanding booking refunds",
      count: outstandingPlatformRefundsCount,
      message: "Resolve outstanding bookings and refunds before removing this venue.",
      actionHint: "bookings-refunds",
    });
  }

  if (outstandingDirectRefundsCount > 0) {
    blockers.push({
      code: "OUTSTANDING_DIRECT_REFUNDS",
      label: "Pending direct refunds",
      count: outstandingDirectRefundsCount,
      message: "Resolve outstanding direct refunds before removing this venue.",
      actionHint: "bookings-refunds",
    });
  }

  const outstandingManualRefundsCount = records.reduce(
    (sum, r) =>
      sum +
      (r.refunds || []).filter((f) =>
        String(r.bookingId || "").startsWith("manual-")
          ? f.status === "APPROVED"
          : !["CONFIRMED", "CANCELLED"].includes(f.status),
      ).length,
    0,
  );
  if (outstandingManualRefundsCount > 0) {
    blockers.push({
      code: "OUTSTANDING_MANUAL_REFUNDS",
      label: "Pending manual refunds",
      count: outstandingManualRefundsCount,
      message: "Resolve outstanding manual refunds before removing this venue.",
      actionHint: "bookings-refunds",
    });
  }

  const snapshots = records
    .filter((r) => r.bookingSnapshot && !manualHistory.some((h) => h.bookingId === r.bookingId && h.action === "CREATED"))
    .map((r) => ({ ...r.bookingSnapshot, eventCenter: id, bookingId: r.bookingId, bookingType: "MANUAL", action: "CREATED", createdAt: r.createdAt }));
  const manual = require("./manualBookingRead.service").buildManualBookings([venue.toObject()], [...manualHistory, ...snapshots]);

  let unsettledManualBalances = 0;
  let heldSecurityDeposits = 0;
  for (const booking of manual) {
    const record = records.find((r) => r.bookingId === booking.bookingId);
    const money = require("./venueMoney.service").manualMoney(booking, record);
    const security = require("./bookingOperations.service").paymentSummary(booking, record).securityMinor;
    if (booking.status === "CANCELLED" && Math.max(0, money.netCollectedMinor - (money.retainedFeeMinor || 0)) > 0) unsettledManualBalances += 1;
    if (booking.status !== "CANCELLED" && money.refundDueMinor > 0) unsettledManualBalances += 1;
    if (security > 0) heldSecurityDeposits += 1;
  }

  if (unsettledManualBalances > 0) {
    blockers.push({
      code: "MANUAL_REFUND_BALANCES",
      label: "Unrefunded manual balances",
      count: unsettledManualBalances,
      message: "Resolve manual refund balances before removing this venue.",
      actionHint: "bookings-refunds",
    });
  }
  if (heldSecurityDeposits > 0) {
    blockers.push({
      code: "HELD_SECURITY_DEPOSITS",
      label: "Held security deposits",
      count: heldSecurityDeposits,
      message: "Return or settle held security deposits before removing this venue.",
      actionHint: "bookings-refunds",
    });
  }

  const now = new Date();
  const venueTz = resolveVenueTimeZone(venue);
  const entries = [...(venue.availability?.unavailableDates || []), ...(venue.availability?.unavailableSlots || [])];
  const upcomingManualKeys = new Set();
  entries.forEach((entry, idx) => {
    if (
      entry.type === "MANUAL" &&
      !entry.holdId &&
      bookingSessions({ selectedDates: [entry], bookingUnit: entry.startTime ? "hour" : "day" }, venueTz).some((item) => new Date(item.endsAt) > now)
    ) {
      upcomingManualKeys.add(entry.bookingId || String(entry._id || idx));
    }
  });
  if (upcomingManualKeys.size > 0) {
    blockers.push({
      code: "UPCOMING_MANUAL_BOOKINGS",
      label: "Upcoming manual bookings",
      count: upcomingManualKeys.size,
      message: "Resolve upcoming manual bookings before removing this venue.",
      actionHint: "bookings-refunds",
    });
  }

  const bookingIds = bookingIdDocs.map((b) => b._id);
  if (bookingIds.length > 0) {
    const [outstandingPayoutsCount, pendingTransfersCount] = await Promise.all([
      Payout.countDocuments({
        booking: { $in: bookingIds },
        status: { $in: ["HOLDING", "FROZEN", "READY", "PREPARING", "SUBMITTING", "PENDING", "FAILED", "NEEDS_ATTENTION"] },
      }).session(session),
      TicketTransferRequest.countDocuments({
        ticketCategory: "EVENT_CENTER",
        ticketId: { $in: bookingIds },
        status: "PENDING",
      }).session(session),
    ]);

    if (outstandingPayoutsCount > 0) {
      blockers.push({
        code: "OUTSTANDING_PAYOUTS",
        label: "Pending payouts",
        count: outstandingPayoutsCount,
        message: "Resolve outstanding payouts before removing this venue.",
        actionHint: "finance",
      });
    }
    if (pendingTransfersCount > 0) {
      blockers.push({
        code: "PENDING_TICKET_TRANSFERS",
        label: "Pending ticket transfers",
        count: pendingTransfersCount,
        message: "Wait for or resolve pending ticket transfer requests before removing this venue.",
        actionHint: "bookings-refunds",
      });
    }
  }

  return { venue, canRemove: blockers.length === 0, blockers };
}

async function archiveVenueInSession(id, actor, { reasons = [] } = {}, session) {
  const { venue, canRemove, blockers } = await getVenueRemovalEligibility(id, actor, { session });
  if (!canRemove) {
    throw Object.assign(fail(blockers[0].message, 409), { blockers });
  }
  const cleanReasons = Array.isArray(reasons)
    ? reasons.map((r) => String(r || "").trim().slice(0, 200)).filter(Boolean).slice(0, 10)
    : [];
  venue.status = "UNLISTED";
  venue.archivedAt = new Date();
  venue.archivedBy = actor;
  venue.archiveReasons = cleanReasons;
  await venue.save({ session });
  const { recordVenueActivity } = require("./recordAudit.service");
  await recordVenueActivity({
    eventCenter: venue._id,
    venueDoc: venue,
    action: "VENUE_ARCHIVED",
    actorId: actor,
    actorRole: "ORGANISER",
    summary: `Archived venue "${venue.venueName || "Untitled venue"}"`,
    reason: cleanReasons.join("; ") || undefined,
    newValue: { status: "UNLISTED", archivedAt: venue.archivedAt, archiveReasons: cleanReasons },
    session,
  });
  return venue;
}

async function archiveVenue(id, actor, { reasons = [] } = {}) {
  return mongoose.connection.transaction(async session =>
    archiveVenueInSession(id, actor, { reasons }, session),
  );
}

async function removeVenue(id, actor, { reasons = [] } = {}) {
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid event center ID.", 400);
  return mongoose.connection.transaction(async session => {
    const venue = await Venue.findById(id).session(session);
    if (!venue) throw fail("Venue not found.", 404);
    if (String(venue.createdBy) !== String(actor)) throw fail("Only the owner can remove this listing.", 403);
    if (venue.archivedAt) throw fail("This venue has already been removed.", 409);

    if (venue.status === "IN_PROGRESS") {
      if (venue.legalHold?.active) {
        throw fail("This venue is under an active legal hold and cannot be deleted.", 409);
      }

      const EventCenterRefund = require("../models/client/eventCenterRefund.schema");
      const BookingOperations = require("../models/client/bookingOperations.schema");
      const VenueRescheduleCheckout = require("../models/client/venueRescheduleCheckout.schema");
      const VenueReview = require("../models/client/venueReview.schema");
      const BookingAttendance = require("../models/client/bookingAttendance.schema");
      const ManualBookingCheckIn = require("../models/client/manualBookingCheckIn.schema");

      const [
        hasBooking,
        hasRefund,
        hasOperations,
        hasHistory,
        hasRescheduleCheckout,
        hasReview,
        hasAttendance,
        hasManualCheckIn,
      ] = await Promise.all([
        Booking.exists({ eventCenter: venue._id }).session(session),
        EventCenterRefund.exists({ eventCenterId: venue._id }).session(session),
        BookingOperations.exists({ eventCenter: venue._id }).session(session),
        History.exists({ eventCenter: venue._id }).session(session),
        VenueRescheduleCheckout.exists({ eventCenter: venue._id }).session(session),
        VenueReview.exists({ venue: venue._id }).session(session),
        BookingAttendance.exists({ eventCenter: venue._id }).session(session),
        ManualBookingCheckIn.exists({ eventCenter: venue._id }).session(session),
      ]);

      const hasReservationEntries = [
        ...(venue.availability?.unavailableDates || []),
        ...(venue.availability?.unavailableSlots || []),
      ].some((entry) => entry && (entry.type === "BOOKED" || entry.type === "MANUAL"));

      if (
        hasBooking ||
        hasRefund ||
        hasOperations ||
        hasHistory ||
        hasRescheduleCheckout ||
        hasReview ||
        hasAttendance ||
        hasManualCheckIn ||
        hasReservationEntries
      ) {
        throw fail(
          "Only unused drafts can be deleted permanently. Unlist or archive venues with booking history.",
          409,
        );
      }

      const EventMedia = require("../models/client/eventMedia.schema");
      const CoOrganiserInvitation = require("../models/client/coOrganiserInvitation.schema");
      const StaffInvitation = require("../models/client/staffInvitation.schema");
      const User = require("../models/client/user.schema");
      const { Behavior: DiscoveryBehavior } = require("../models/client/discovery.schema");

      const mediaRes = await EventMedia.updateMany(
        { eventCenterId: venue._id, state: { $ne: "DELETED" } },
        { $set: { cleanupAfter: new Date(), eventCenterId: null } },
        { session },
      );

      await Promise.all([
        CoOrganiserInvitation.updateMany(
          { "listings.listingId": venue._id },
          { $pull: { listings: { listingId: venue._id } } },
          { session },
        ),
        StaffInvitation.updateMany(
          { "listings.listingId": venue._id },
          { $pull: { listings: { listingId: venue._id } } },
          { session },
        ),
        User.updateMany(
          { wishlistEventCenters: venue._id },
          { $pull: { wishlistEventCenters: venue._id } },
          { session },
        ),
        DiscoveryBehavior.deleteMany(
          { entityType: "EventCenter", entityId: venue._id },
          { session },
        ),
      ]);

      const del = await Venue.deleteOne(
        { _id: venue._id, status: "IN_PROGRESS", createdBy: actor, archivedAt: null },
        { session },
      );
      if (!del || del.deletedCount === 0) {
        throw fail("This draft changed and could not be deleted. Refresh and try again.", 409);
      }

      return {
        deleted: true,
        archived: false,
        venueId: String(venue._id),
        mediaCleanupQueued: mediaRes?.modifiedCount || 0,
      };
    }

    const archivedVenue = await archiveVenueInSession(id, actor, { reasons }, session);
    return {
      deleted: false,
      archived: true,
      venue: archivedVenue,
    };
  });
}

module.exports = { cancelVenueBooking, rescheduleVenueBooking, archiveVenue, removeVenue, getVenueRemovalEligibility, assertFutureBooking, quoteReschedule };
