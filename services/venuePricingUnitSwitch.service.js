const mongoose = require("mongoose");
const Venue = require("../models/client/eventCenter.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const VenueRescheduleCheckout = require("../models/client/venueRescheduleCheckout.schema");
const { requireVenuePermission, fail } = require("./venueAccess.service");
const { bookingSessions, dayOf } = require("./bookingAttendance.service");
const { resolveVenueTimeZone } = require("./locationTimeZone");

async function previewPricingUnitSwitch(venueId, targetUnit, actor, now = new Date()) {
  if (!mongoose.Types.ObjectId.isValid(venueId)) {
    throw fail(400, "Invalid event center ID.");
  }
  if (!["day", "hour"].includes(targetUnit)) {
    throw fail(400, "Target pricing unit must be 'day' or 'hour'.");
  }
  const venue = await Venue.findById(venueId).lean();
  if (!venue) throw fail(404, "Venue not found.");
  if (venue.archivedAt) throw fail(409, "Archived venues cannot be modified.");
  await requireVenuePermission(actor, venue, ["MANAGE_LISTING"]);

  const currentUnit = venue.basePrice?.unit || "day";
  const venueTz = resolveVenueTimeZone(venue);
  const nowMs = now.getTime();
  const todayKey = dayOf(now, venueTz);

  const [platformCandidates, activeRescheduleCheckoutExists] = await Promise.all([
    EventCenterBooking.find({
      eventCenter: venue._id,
      status: { $in: ["PENDING_REVIEW", "ACTIVE", "CONFIRMED"] },
      paymentStatus: { $in: ["PENDING", "COMPLETED"] },
    })
      .select("_id selectedDates bookingUnit status paymentStatus reservationExpiresAt rescheduleRequest")
      .lean(),
    VenueRescheduleCheckout.exists({ eventCenter: venue._id, status: "ACTIVE" }),
  ]);

  const affectedDateKeys = new Set();
  let activeOldUnitPlatformCount = 0;
  let pendingRescheduleRequestsCount = 0;

  for (const b of platformCandidates || []) {
    if (
      b.paymentStatus === "PENDING" &&
      b.reservationExpiresAt &&
      new Date(b.reservationExpiresAt).getTime() <= nowMs
    ) {
      continue;
    }
    const sessions = bookingSessions(b, venueTz);
    const hasUpcoming = sessions.some((s) => new Date(s.endsAt).getTime() > nowMs);
    if (!hasUpcoming) continue;
    if (b.bookingUnit !== targetUnit) {
      activeOldUnitPlatformCount += 1;
      sessions.forEach((s) => affectedDateKeys.add(s.date));
      if (b.rescheduleRequest?.status === "PENDING") {
        pendingRescheduleRequestsCount += 1;
      }
    }
  }

  const manualSeen = new Set();
  const calendarEntries = [
    ...(venue.availability?.unavailableDates || []),
    ...(venue.availability?.unavailableSlots || []),
  ];
  let partialBlockedSlotsCount = 0;

  calendarEntries.forEach((entry, idx) => {
    if (!entry || typeof entry !== "object" || entry.holdId) return;
    if (entry.type === "MANUAL") {
      const entryUnit = entry.bookingUnit || (entry.startTime ? "hour" : "day");
      if (entryUnit === targetUnit) return;
      const sessions = bookingSessions({ selectedDates: [entry], bookingUnit: entryUnit }, venueTz);
      if (!sessions.some((s) => new Date(s.endsAt).getTime() > nowMs)) return;
      const key = String(entry.bookingId || entry._id || idx);
      manualSeen.add(key);
      sessions.forEach((s) => affectedDateKeys.add(s.date));
      return;
    }
    if (
      targetUnit === "day" &&
      entry.type !== "BOOKED" &&
      entry.startTime &&
      entry.date &&
      !Number.isNaN(new Date(entry.date).getTime()) &&
      dayOf(entry.date, venueTz) >= todayKey
    ) {
      partialBlockedSlotsCount += 1;
    }
  });

  const customPrices = Array.isArray(venue.availability?.customPrices)
    ? venue.availability.customPrices
    : [];

  return {
    currentUnit,
    targetUnit,
    activeOldUnitBookingsCount: activeOldUnitPlatformCount + manualSeen.size,
    affectedDatesCount: affectedDateKeys.size,
    customPricesCount: customPrices.length,
    partialBlockedSlotsCount,
    pendingRescheduleRequestsCount,
    hasActiveRescheduleCheckout: Boolean(activeRescheduleCheckoutExists),
    currentPreparationTime: Number(venue.availability?.preparationTime || 0),
    currentMinDuration: Number(venue.availability?.minDuration || 1),
    currentMaxDuration: Number(
      venue.availability?.maxDuration || (currentUnit === "hour" ? 24 : 365),
    ),
    hasWeekendPrice: Number(venue.weekendPrice?.amount || 0) > 0,
  };
}

async function preparePricingUnitSwitch(previous, patch, actor, session, options = {}) {
  const prevUnit = previous?.basePrice?.unit;
  const nextUnit = patch?.basePrice?.unit;
  if (!prevUnit || !nextUnit || prevUnit === nextUnit) {
    return { patch, switchedFrom: null, switchedTo: null };
  }

  const inProgressReschedule = await VenueRescheduleCheckout.exists({
    eventCenter: previous._id,
    status: "ACTIVE",
  }).session(session);
  if (inProgressReschedule) {
    throw fail(
      409,
      "Finish or wait for the in-progress reschedule payment before switching the pricing unit.",
    );
  }

  const nextPatch = { ...patch };
  const prevAvail =
    previous.availability && typeof previous.availability.toObject === "function"
      ? previous.availability.toObject()
      : previous.availability || {};
  const incomingAvail =
    nextPatch.availability && typeof nextPatch.availability.toObject === "function"
      ? nextPatch.availability.toObject()
      : nextPatch.availability || {};

  const mergedAvail = {
    ...prevAvail,
    ...incomingAvail,
  };

  mergedAvail.customPrices =
    Array.isArray(incomingAvail.customPrices) && incomingAvail.customPrices.length > 0
      ? incomingAvail.customPrices
      : [];
  mergedAvail.preparationTime =
    incomingAvail.preparationTime !== undefined ? incomingAvail.preparationTime : 0;
  mergedAvail.minDuration =
    incomingAvail.minDuration !== undefined ? incomingAvail.minDuration : 1;
  mergedAvail.maxDuration =
    incomingAvail.maxDuration !== undefined
      ? incomingAvail.maxDuration
      : nextUnit === "hour"
        ? 24
        : 365;

  const venueTz = resolveVenueTimeZone(previous);
  const todayKey = dayOf(new Date(), venueTz);
  if (nextUnit === "day" && options.clearPartialBlockedSlots === true) {
    mergedAvail.unavailableSlots = (mergedAvail.unavailableSlots || []).filter((entry) => {
      if (!entry || typeof entry !== "object") return true;
      if (entry.type === "BOOKED" || entry.type === "MANUAL" || entry.holdId) return true;
      if (!entry.date || Number.isNaN(new Date(entry.date).getTime())) return false;
      return dayOf(entry.date, venueTz) < todayKey;
    });
  }

  nextPatch.availability = mergedAvail;

  if (Number(previous.weekendPrice?.amount || 0) > 0 && nextPatch.weekendPrice === undefined) {
    const prevWeekend =
      typeof previous.weekendPrice.toObject === "function"
        ? previous.weekendPrice.toObject()
        : previous.weekendPrice;
    nextPatch.weekendPrice = {
      ...prevWeekend,
      amount: 0,
      unit: nextUnit,
    };
  }

  const pendingCrossUnitBookings = await EventCenterBooking.find({
    eventCenter: previous._id,
    "rescheduleRequest.status": "PENDING",
    bookingUnit: { $ne: nextUnit },
  }).session(session);

  if (pendingCrossUnitBookings.length > 0) {
    const now = new Date();
    const notices = [];
    for (const booking of pendingCrossUnitBookings) {
      booking.rescheduleRequest.status = "DECLINED";
      booking.rescheduleRequest.resolvedAt = now;
      booking.rescheduleRequest.resolvedBy = actor;
      booking.rescheduleRequest.resolutionCode = "UNIT_CHANGED";
      booking.rescheduleRequest.resolutionReason =
        "Automatically closed because the venue switched pricing units. Contact the organiser to arrange a schedule change.";
      await booking.save({ session });
      if (booking.buyer) {
        notices.push({
          key: `reschedule-unit-changed:${booking._id}:${booking.rescheduleRequest.id || now.getTime()}`,
          recipient: String(booking.buyer),
          sender: actor,
          type: "SYSTEM",
          title: "Rescheduling request closed",
          message: `${previous.venueName || "Venue"} switched to ${nextUnit === "hour" ? "hourly" : "daily"} pricing, so your pending reschedule request was closed. Your original booking remains active.`,
          data: {
            screen: "TicketDetails",
            ticketId: String(booking._id),
            bookingId: String(booking._id),
            venueId: String(previous._id),
          },
        });
      }
    }
    if (notices.length > 0) {
      await require("./eventCenterRefundNotifications.service").queueNotices(notices, session);
    }
  }

  return {
    patch: nextPatch,
    switchedFrom: prevUnit,
    switchedTo: nextUnit,
  };
}

module.exports = {
  previewPricingUnitSwitch,
  preparePricingUnitSwitch,
};
