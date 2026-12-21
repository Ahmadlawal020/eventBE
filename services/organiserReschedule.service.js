const mongoose = require("mongoose");
const Venue = require("../models/client/eventCenter.schema");
const Booking = require("../models/client/eventCenterBooking.schema");
const finance = require("./venueRescheduleFinance.service");
const { fail, venueQuote } = require("./checkoutSafety.service");
async function prepare(id, venueId, dates, actor, session = null, options = {}) {
  const manual = /^manual-[a-zA-Z0-9_-]{1,100}$/.test(String(id));
  const keepOriginalPrice = Boolean(options?.keepOriginalPrice);
  if ((!manual && !mongoose.isValidObjectId(id)) || (manual && !mongoose.isValidObjectId(venueId))) throw fail("Invalid booking reference.");
  if (!manual && keepOriginalPrice) throw fail("Keeping the original price is only available for manual bookings.", 400);
  let booking = manual ? null : await Booking.findById(id).session(session);
  const venue = await Venue.findById(manual ? venueId : booking?.eventCenter).session(session).lean();
  if (!venue || (!manual && !booking)) throw fail("Booking not found.", 404);
  if (venue.archivedAt) throw fail("Archived venues cannot be rescheduled.", 409);
  await require("./venueAccess.service").requireVenuePermission(actor, venue, ["MANAGE_CALENDAR"]);
  await require("./venueAccess.service").requireVenuePermission(actor, venue, ["VIEW_FINANCES"]);
  let quote, candidate, warnings;
  if (manual) {
    const venueTz = require("./locationTimeZone").resolveVenueTimeZone(venue);
    const rows = [ ...(venue.availability?.unavailableDates || []), ...(venue.availability?.unavailableSlots || []) ].filter(r => r.type === "MANUAL" && r.bookingId === id);
    if (!rows.length) throw fail("Manual booking not found.", 404);
    const record = await require("../models/client/bookingOperations.schema").findById(`${venue._id}:${id}`).session(session).lean();
    const unit = record?.bookingSnapshot?.bookingUnit || rows[0].bookingUnit || (rows.some(r => r.startTime) ? "hour" : venue.basePrice?.unit || "day");
    booking = {
      _id: id, eventCenter: venue._id, bookingType: "MANUAL", bookingUnit: unit, bookingTimeZone: venueTz, selectedDates: rows,
      totalPrice: { amount: rows[0].totalPrice, currency: record?.agreedPrice?.currency || record?.bookingSnapshot?.totalPrice?.currency || rows[0].currency || venue.basePrice?.currency || "NGN" },
      depositAmount: rows[0].depositAmount,
      paymentStatus: rows[0].paymentStatus === "paid" ? "COMPLETED" : rows[0].paymentStatus === "partially_paid" ? "PARTIALLY_PAID" : "PENDING",
      status: "CONFIRMED",
    };
    require("./venueLifecycle.service").assertFutureBooking(booking);
    const [attRecords, legacyCheckIn] = await Promise.all([
      require("../models/client/bookingAttendance.schema").find({ eventCenter: venue._id, bookingId: id }).session(session).lean(),
      require("../models/client/manualBookingCheckIn.schema").findOne({ eventCenter: venue._id, bookingId: id }).session(session).lean(),
    ]);
    const att = require("./bookingAttendance.service").attendanceFor(
      {
        ...booking,
        status: "ACTIVE",
        ...(legacyCheckIn
          ? { checkIn: { isCheckedIn: true, checkedInAt: legacyCheckIn.checkedInAt, checkedInBy: legacyCheckIn.checkedInBy } }
          : {}),
      },
      attRecords,
      new Date(),
      venueTz,
    );
    if (att && (att.sessions.some(s => s.phase !== "UPCOMING" || s.status === "ATTENDED") || att.legacyUnassigned)) {
      throw fail("Started bookings cannot be cancelled or rescheduled. Use attendance and handover to complete them.", 409);
    }
    candidate = { ...venue, availability: { ...venue.availability } };
    for (const field of ["unavailableDates", "unavailableSlots"]) candidate.availability[field] = (candidate.availability[field] || []).filter(r => r.bookingId !== id);
    quote = venueQuote(
      candidate,
      { selectedDates: dates, bookingUnit: unit, totalPrice: booking.totalPrice, keepOriginalPrice },
      { organiserOverride: true, manualBooking: true },
    );
    if (quote.currency !== booking.totalPrice.currency) throw fail("Rescheduling cannot change the booking currency.", 409);
    if (quote.duration !== finance.duration(rows, unit, venueTz)) throw fail("Rescheduling must keep the original number of days or hours.", 409);
    const unitChanged = Boolean(venue.basePrice?.unit && venue.basePrice.unit !== unit);
    if (unitChanged && !keepOriginalPrice) {
      throw fail("This booking was created under the previous pricing unit. Keep the original agreed price to reschedule, or cancel and rebook under the new unit.", 409);
    }
    const currentAgreedAmount = record?.agreedPrice?.amount ?? rows[0].totalPrice;
    const effectiveQuote = {
      ...quote,
      calendarSubtotalAmount: unitChanged ? currentAgreedAmount : quote.subtotalAmount,
      subtotalAmount: keepOriginalPrice ? currentAgreedAmount : quote.subtotalAmount,
    };
    warnings = await require("./organiserScheduleWarnings.service").getWarnings(candidate, effectiveQuote.selectedDates, unit);
    const summary = require("./bookingOperations.service").paymentSummary(booking, record || {});
    const field = unit === "hour" ? "unavailableSlots" : "unavailableDates";
    const { _id: _omitId, ...rowTemplate } = rows[0];
    candidate.availability[field].push(...effectiveQuote.selectedDates.map(d => ({
      ...rowTemplate,
      ...d,
      bookingUnit: unit,
      totalPrice: effectiveQuote.subtotalAmount,
      depositAmount: summary.paidMinor / 100,
      paymentStatus: summary.paidMinor >= Math.round(effectiveQuote.subtotalAmount * 100) ? "paid" : summary.paidMinor > 0 ? "partially_paid" : "pending",
    })));
    quote = effectiveQuote;
  } else {
    ({ quote, candidate, warnings } = await require("./venueLifecycle.service").quoteReschedule(booking, venue, dates, { allowPriceChange: true, allowAvailabilityOverride: true }));
  }
  const record = await require("./bookingOperations.service").getRecord(venue._id, booking, session);
  return { booking, venue, candidate, quote, review: finance.review(booking, venue, quote, record, warnings, { keepOriginalPrice }) };
}
async function commit(id, venueId, dates, actor, options = {}) {
  if (options.reason !== undefined && (typeof options.reason !== "string" || options.reason.length > 500)) throw fail("Keep the reschedule reason under 500 characters.");
  if (!String(id).startsWith("manual-")) {
    if (options?.keepOriginalPrice) throw fail("Keeping the original price is only available for manual bookings.", 400);
    return require("./venueLifecycle.service").rescheduleVenueBooking(id, dates, actor, undefined, options);
  }
  return mongoose.connection.transaction(async session => {
    const data = await prepare(id, venueId, dates, actor, session, { keepOriginalPrice: Boolean(options?.keepOriginalPrice) });
    finance.assertReview(data.review, options.reviewToken);
    await require("./venueCalendarMutation.service").syncManualBookings(data.venue, data.candidate, actor, session, { rescheduleReview: data.review, reason: options.reason, targetBookingId: id });
    await finance.saveAgreement(data.booking, data.review, actor, session);
    await Venue.updateOne({ _id: data.venue._id }, { $set: { availability: data.candidate.availability } }, { session, runValidators: true });
    await require("./venueRescheduleConflict.service").cancelConflictingRequests(data.venue._id, session);
    return data.review;
  });
}
module.exports = { prepare, commit };
