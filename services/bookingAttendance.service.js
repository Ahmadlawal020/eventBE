// Venues use their location-derived IANA time zone (defaulting to Africa/Lagos);
// configure explicitly rather than depending on the API host's timezone. All attendance timestamps are UTC.
const TIME_ZONE = process.env.BOOKING_TIME_ZONE || "Africa/Lagos";
const locationTz = typeof __dirname === "string" ? require("./locationTimeZone") : null;
const formatterCache = new Map();
function getFormatter(timeZone = TIME_ZONE) {
  const tz = typeof timeZone === "string" && timeZone.trim() ? timeZone.trim() : TIME_ZONE;
  let fmt = formatterCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    });
    formatterCache.set(tz, fmt);
  }
  return fmt;
}
function isValidTimeZone(value) {
  if (locationTz) return locationTz.isValidTimeZone(value);
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    getFormatter(value);
    return true;
  } catch {
    return false;
  }
}
function resolveTimeZone(source, fallback = TIME_ZONE) {
  const safeFallback = isValidTimeZone(fallback) ? fallback.trim() : TIME_ZONE;
  if (locationTz) return locationTz.resolveVenueTimeZone(source, safeFallback);
  const explicit = [
    source?.bookingTimeZone,
    source?.timeZone,
    source?.venueSnapshot?.timeZone,
    source?.eventCenter?.timeZone,
  ].find(isValidTimeZone);
  return explicit ? explicit.trim() : safeFallback;
}
const parts = (value, timeZone = TIME_ZONE) =>
  Object.fromEntries(getFormatter(timeZone).formatToParts(new Date(value)).map(part => [part.type, part.value]));
function dayOf(value, timeZone = TIME_ZONE) {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const p = parts(value, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}
function instant(day, minute, timeZone = TIME_ZONE) {
  const wall = new Date(`${day}T00:00:00Z`).getTime() + minute * 60000;
  let utc = wall;
  for (let i = 0; i < 3; i++) {
    const p = parts(utc, timeZone);
    const local = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
    utc += wall - local;
  }
  return new Date(utc).toISOString();
}
function minutes(time, end = false) {
  if (end && time === "00:00") return 1440;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time || "") && !(end && time === "24:00")) return NaN;
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
}
const clock = value => `${String(Math.floor(value / 60)).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}`;
function bookingSessions(booking, timeZone) {
  const tz = isValidTimeZone(timeZone) ? timeZone.trim() : resolveTimeZone(booking, TIME_ZONE);
  const days = new Map();
  for (const item of booking.selectedDates || booking.dates || []) {
    if (!item.date || Number.isNaN(new Date(item.date).getTime())) continue;
    const day = dayOf(item.date, tz);
    let start = 0, end = 1440;
    if (booking.bookingUnit === "hour" || item.startTime) {
      if (item.startTime && item.endTime) {
        start = minutes(item.startTime); end = minutes(item.endTime, true);
      } else {
        const p = parts(item.date, tz);
        start = +p.hour * 60 + +p.minute; end = start + 60;
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end > 1440) continue;
    }
    if (!days.has(day)) days.set(day, []);
    days.get(day).push({ start, end });
  }
  const sessions = [];
  for (const [day, ranges] of [...days].sort(([a], [b]) => a.localeCompare(b))) {
    const merged = [];
    for (const range of ranges.sort((a, b) => a.start - b.start)) {
      const last = merged[merged.length - 1];
      if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
      else merged.push({ ...range });
    }
    for (const range of merged) sessions.push({
      sessionId: `${day}:${range.start}-${range.end}`, date: day,
      startTime: clock(range.start), endTime: clock(range.end),
      startsAt: instant(day, range.start, tz), endsAt: instant(day, range.end, tz),
      allDay: booking.bookingUnit !== "hour",
    });
  }
  return sessions;
}
function isManualBooking(booking, bookingId) {
  return (
    booking?.bookingType === "MANUAL" ||
    String(booking?._id || booking?.bookingId || bookingId || "").startsWith("manual-")
  );
}
function manualPaymentFor(booking, { includeAmounts = false } = {}) {
  const isManual = isManualBooking(booking);
  if (!isManual) return undefined;
  const normalizedRaw = typeof booking.paymentStatus === "string" ? booking.paymentStatus.trim().toLowerCase() : "";
  const rawStatus = normalizedRaw === "paid" || normalizedRaw === "completed"
    ? "COMPLETED"
    : normalizedRaw === "partially_paid"
      ? "PARTIALLY_PAID"
      : normalizedRaw === "pending"
        ? "PENDING"
        : null;
  const toMinor = value => Math.round(Number(value || 0) * 100);
  const totalMinor = toMinor(booking.rescheduledPrice?.amount ?? booking.totalPrice?.amount);
  const paidMinor = Number.isFinite(booking.manualFinance?.netCollectedMinor)
    ? booking.manualFinance.netCollectedMinor
    : (rawStatus === "COMPLETED" ? totalMinor : toMinor(booking.depositAmount));
  const balanceMinor = booking.status === "CANCELLED" ? 0 : Math.max(0, totalMinor - paidMinor);
  const status = totalMinor > 0
    ? (balanceMinor === 0 ? "COMPLETED" : paidMinor > 0 ? "PARTIALLY_PAID" : "PENDING")
    : (rawStatus || "COMPLETED");
  return includeAmounts
    ? { status, currency: booking.totalPrice?.currency || "NGN", totalMinor, paidMinor, balanceMinor }
    : { status };
}
function attendanceFor(booking, records = [], now = new Date(), timeZone, options = {}) {
  const tz = isValidTimeZone(timeZone) ? timeZone.trim() : resolveTimeZone(booking, TIME_ZONE);
  const isManual = isManualBooking(booking);
  const paymentEligible = isManual || (
    (booking.paymentStatus == null || booking.paymentStatus === "COMPLETED") &&
    !booking.paymentResolutionRequired &&
    !booking.refund?.state &&
    !booking.rescheduleCheckoutId
  );
  const eligible = ["ACTIVE", "CONFIRMED", "COMPLETED"].includes(booking.status) && paymentEligible;
  const legacy = booking.checkIn?.isCheckedIn && booking.checkIn.checkedInAt ? booking.checkIn : null;
  let legacyMatched = false;
  const sessions = bookingSessions(booking, tz).map(session => {
    const record = records.find(row => row.sessionId === session.sessionId);
    const phase = now < new Date(session.startsAt) ? "UPCOMING" : now >= new Date(session.endsAt) ? "ENDED" : "ONGOING";
    const legacyApplies = legacy && new Date(legacy.checkedInAt) >= new Date(session.startsAt) && new Date(legacy.checkedInAt) < new Date(session.endsAt);
    if (legacyApplies) legacyMatched = true;
    const rawStatus = record?.status || (legacyApplies ? "ATTENDED" : phase === "ENDED" ? "UNCONFIRMED" : phase === "ONGOING" ? "AWAITING_CHECK_IN" : "UPCOMING");
    const status = rawStatus === "UNCHECKED_IN"
      ? (phase === "ENDED" ? "UNCONFIRMED" : phase === "ONGOING" ? "AWAITING_CHECK_IN" : "UPCOMING")
      : rawStatus;
    return { ...session, phase, status, revision: record?.revision || 0,
      audit: record?.audit || (legacyApplies ? [{ status: "ATTENDED", actor: legacy.checkedInBy, at: legacy.checkedInAt, method: legacy.method || "MANUAL", reason: "Previous check-in matched to this session" }] : []),
      canMarkAttended: isManual && eligible && phase !== "UPCOMING" && status !== "ATTENDED",
      canScanCheckIn: !isManual && eligible && phase === "ONGOING" && status !== "ATTENDED",
      canMarkNoShow: eligible && phase === "ENDED" && status !== "NO_SHOW",
      canUndoCheckIn: eligible && phase === "ONGOING" && status === "ATTENDED",
    };
  });
  const summary = { attended: 0, noShow: 0, unconfirmed: 0, awaiting: 0, upcoming: 0, total: sessions.length };
  const keys = { ATTENDED: "attended", NO_SHOW: "noShow", UNCONFIRMED: "unconfirmed", AWAITING_CHECK_IN: "awaiting", UPCOMING: "upcoming" };
  sessions.forEach(session => summary[keys[session.status]]++);
  const manualPayment = manualPaymentFor(booking, { includeAmounts: Boolean(options?.includePaymentAmounts) });
  return { sessions, summary, legacyUnassigned: !!legacy && !legacyMatched, timeZone: tz, eligible, requiresTicketScan: !isManual, ...(manualPayment ? { manualPayment } : {}) };
}
function fail(status, message) { const error = new Error(message); error.status = status; throw error; }
async function loadBooking(eventCenterId, bookingId) {
  const mongoose = require("mongoose");
  const venue = await require("../models/client/eventCenter.schema").findById(eventCenterId).lean();
  if (mongoose.Types.ObjectId.isValid(bookingId)) {
    const booking = await require("../models/client/eventCenterBooking.schema").findOne({ _id: bookingId, eventCenter: eventCenterId }).lean();
    if (booking) {
      return venue && !booking.bookingTimeZone
        ? { ...booking, bookingTimeZone: resolveTimeZone(booking, resolveTimeZone(venue)) }
        : booking;
    }
  }
  if (!venue) fail(404, "Venue not found.");
  const booking = (await require("./manualBookingRead.service").getManualBookings([venue])).find(item => item.bookingId === bookingId);
  if (!booking) fail(404, "Booking not found for this venue.");
  return booking.bookingTimeZone ? booking : { ...booking, bookingTimeZone: resolveTimeZone(venue) };
}
async function saveAttendance({ eventCenterId, bookingId, sessionId, status, expectedRevision, reason, proofVerified, actor, method = "MANUAL", booking, now = new Date() }) {
  const Attendance = require("../models/client/bookingAttendance.schema");
  if (!["ATTENDED", "NO_SHOW", "UNCHECKED_IN"].includes(status)) fail(400, "Choose attended, no-show, or undo check-in.");
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) fail(400, "Refresh attendance before saving.");
  booking ||= await loadBooking(eventCenterId, bookingId);
  const isManual = isManualBooking(booking, bookingId);
  if (status === "ATTENDED" && !isManual && method !== "QR") {
    fail(403, "Platform bookings cannot be checked in manually. Scan the guest's ticket QR code to check in.");
  }
  const records = await Attendance.find({ eventCenter: eventCenterId, bookingId }).lean();
  const attendance = attendanceFor(booking, records, now);
  if (!attendance.eligible) fail(400, "Attendance cannot be changed for this booking status.");
  const session = attendance.sessions.find(item => item.sessionId === sessionId);
  if (!session) fail(409, "The booking dates changed. Refresh and select a current session.");
  if (session.revision !== expectedRevision) fail(409, "Attendance was changed by someone else. Refresh and try again.");
  if (session.status === status) fail(409, "This session already has that attendance status.");
  const canAttendSession = isManual
    ? session.canMarkAttended
    : method === "QR" && attendance.eligible && session.phase === "ONGOING" && session.status !== "ATTENDED";
  if (
    status === "ATTENDED"
      ? !canAttendSession
      : status === "UNCHECKED_IN"
        ? !session.canUndoCheckIn
        : !session.canMarkNoShow
  ) {
    fail(400, "This attendance action is not available yet.");
  }
  const note = typeof reason === "string" ? reason.trim() : "";
  if (note.length > 500) fail(400, "Keep the reason under 500 characters.");
  if ((session.phase === "ENDED" || status === "UNCHECKED_IN" || ["ATTENDED", "NO_SHOW"].includes(session.status)) && !note) fail(400, "A reason is required for attendance decisions and corrections.");
  if (status === "ATTENDED" && proofVerified !== true) fail(400, "Confirm the guest's proof of booking before marking attendance.");
  let actorCtx = { actorRole: "ORGANISER", actorSnapshot: { name: "", email: "", role: "ORGANISER" } };
  let recordVenueActivity = null;
  if (typeof __dirname === "string") {
    const auditSvc = require("./recordAudit.service");
    recordVenueActivity = auditSvc.recordVenueActivity;
    actorCtx = await auditSvc.resolveActorContext({
      actorId: actor,
      listingType: "EventCenter",
      listingId: eventCenterId,
    });
  }
  const audit = {
    status,
    previousStatus: session.status,
    actor,
    actorRole: actorCtx.actorRole,
    actorSnapshot: actorCtx.actorSnapshot,
    at: now,
    reason: note,
    method,
    proofVerified: proofVerified === true,
  };
  const id = `${eventCenterId}:${bookingId}:${sessionId}`;
  try {
    if (expectedRevision === 0) {
      await Attendance.create({ _id: id, eventCenter: eventCenterId, bookingId, sessionId, status, revision: 1, audit: [audit] });
    } else {
      const updated = await Attendance.findOneAndUpdate({ _id: id, revision: expectedRevision }, {
        $set: { status }, $inc: { revision: 1 }, $push: { audit },
      }, { new: true, runValidators: true });
      if (!updated) fail(409, "Attendance was changed by someone else. Refresh and try again.");
    }
  } catch (error) {
    if (error.code === 11000) fail(409, "Attendance was changed by someone else. Refresh and try again.");
    throw error;
  }

  if (typeof __dirname === "string") {
    const mongoose = require("mongoose");
    if (mongoose.connection.readyState === 1) {
      const History = require("../models/client/bookingHistory.schema");
      const guestLabel = booking.guestName || booking.guestDetails?.fullName || "Guest";
      if (status === "ATTENDED") {
        await History.create({
          eventCenter: eventCenterId,
          ticket: mongoose.Types.ObjectId.isValid(bookingId) ? bookingId : null,
          bookingId: String(bookingId),
          bookingType: booking.bookingType === "MANUAL" || String(bookingId).startsWith("manual-") ? "MANUAL" : "PLATFORM",
          bookingUnit: booking.bookingUnit || "day",
          action: "CHECKED_IN",
          performedBy: actor,
          actorRole: actorCtx.actorRole,
          actorSnapshot: actorCtx.actorSnapshot,
          dates: booking.selectedDates || booking.dates || [],
          guestName: guestLabel,
          reason: note || undefined,
          totalPrice: booking.totalPrice,
        }).catch(() => {});
        if (
          mongoose.Types.ObjectId.isValid(bookingId) &&
          booking.bookingType !== "MANUAL" &&
          !String(bookingId).startsWith("manual-")
        ) {
          require("./venuePayout.service")
            .markVenuePayoutCheckedIn(bookingId, new Date())
            .catch(() => {});
        }
      }
      if (typeof recordVenueActivity === "function") {
        await recordVenueActivity({
          eventCenter: eventCenterId,
          action: status === "ATTENDED" ? "BOOKING_CHECKED_IN" : "BOOKING_ATTENDANCE_UPDATED",
          actorId: actor,
          actorRole: actorCtx.actorRole,
          bookingId: String(bookingId),
          guestName: guestLabel,
          summary:
            status === "ATTENDED"
              ? `Checked in ${guestLabel} (${session.date}) via ${method}`
              : status === "UNCHECKED_IN"
                ? `Reverted check-in for ${guestLabel} (${session.date})`
                : `Marked ${guestLabel} as no-show (${session.date})`,
          reason: note,
          metadata: { sessionId, method, status },
        }).catch(() => {});
      }
      if (booking.bookingType === "MANUAL" || String(bookingId).startsWith("manual-")) {
        const bookingEmailSvc = require("./manualBookingEmail.service");
        let clientEmail = String(booking.guestDetails?.email || booking.guestEmail || "").trim();
        let clientName = booking.guestName || booking.guestDetails?.fullName || "Guest";
        if (!bookingEmailSvc.isValidEmail(clientEmail)) {
          const opDoc = await require("../models/client/bookingOperations.schema")
            .findById(`${eventCenterId}:${bookingId}`)
            .select("bookingSnapshot")
            .lean()
            .catch(() => null);
          clientEmail = String(opDoc?.bookingSnapshot?.guestDetails?.email || "").trim();
          if (clientName === "Guest" && opDoc?.bookingSnapshot?.guestName) {
            clientName = opDoc.bookingSnapshot.guestName;
          }
        }
        if (bookingEmailSvc.isValidEmail(clientEmail)) {
          const venueDoc = booking.eventCenter?.venueName
            ? booking.eventCenter
            : await require("../models/client/eventCenter.schema")
                .findById(eventCenterId)
                .select("venueName location")
                .lean()
                .catch(() => null);
          const venueName = venueDoc?.venueName || "Venue";
          const sessionTimeText =
            bookingEmailSvc.formatSchedule([session], booking.bookingUnit || "day")[0] ||
            session.date;
          let emailSpec;
          if (status === "ATTENDED") {
            emailSpec = {
              subject: `Checked in — ${venueName}`,
              heading: "Check-In Recorded",
              intro: `Your check-in at ${venueName} has been recorded.`,
              details: [
                { label: "Booking reference", value: String(bookingId) },
                { label: "Session", value: sessionTimeText },
                { label: "Checked in at", value: new Date(now).toUTCString() },
              ],
            };
          } else if (status === "NO_SHOW") {
            emailSpec = {
              subject: `Session marked as no-show — ${venueName}`,
              heading: "Session Marked as No-Show",
              intro: `A booking session at ${venueName} was marked as no-show.`,
              details: [
                { label: "Booking reference", value: String(bookingId) },
                { label: "Session", value: sessionTimeText },
                ...(note ? [{ label: "Reason", value: note }] : []),
              ],
            };
          } else {
            emailSpec = {
              subject: `Check-in status updated — ${venueName}`,
              heading: "Check-In Reverted",
              intro: `The check-in status for your booking session at ${venueName} was updated back to unchecked in.`,
              details: [
                { label: "Booking reference", value: String(bookingId) },
                { label: "Session", value: sessionTimeText },
                ...(note ? [{ label: "Reason", value: note }] : []),
              ],
            };
          }
          await bookingEmailSvc
            .queueManualBookingEmail({
              key: `manual-email:att:${eventCenterId}:${bookingId}:${sessionId}:${expectedRevision + 1}`,
              email: clientEmail,
              name: clientName,
              venue: venueDoc || { venueName },
              bookingId: String(bookingId),
              ...emailSpec,
            })
            .catch(() => {});
        }
      }
    }
  }
  return { sessionId, status, revision: expectedRevision + 1, recordedAt: now };
}
async function checkInCurrentSession({ booking, eventCenterId, actor, method = "MANUAL", proofVerified = true }) {
  const now = new Date();
  const session = bookingSessions(booking).find(item => new Date(item.startsAt) <= now && now < new Date(item.endsAt));
  if (!session) fail(400, "No session is currently ongoing. Use booking attendance to record a past visit.");
  const Attendance = require("../models/client/bookingAttendance.schema");
  const existing = await Attendance.findById(`${eventCenterId}:${booking._id}:${session.sessionId}`).select("status revision").lean();
  if (existing?.status === "ATTENDED") fail(409, "This booking session has already been checked in.");
  return saveAttendance({
    eventCenterId,
    bookingId: String(booking._id),
    sessionId: session.sessionId,
    status: "ATTENDED",
    expectedRevision: existing?.revision || 0,
    reason: existing?.status === "NO_SHOW" ? "Checked in via scanner after earlier no-show mark" : "",
    actor,
    method,
    proofVerified,
    booking,
    now,
  });
}
async function currentSessionCheckIn(booking, eventCenterId) {
  const records = await require("../models/client/bookingAttendance.schema").find({ eventCenter: eventCenterId, bookingId: String(booking._id) }).lean();
  const att = attendanceFor(booking, records);
  const session = att.sessions.find(item => item.phase === "ONGOING");
  const last = session?.audit[session.audit.length - 1];
  const isCheckedIn = Boolean(session?.status === "ATTENDED");
  const canCheckIn = Boolean(att.eligible && session && !isCheckedIn);
  let entryReason = null;
  let entryClosed = false;
  if (!session) {
    const hasUpcoming = att.sessions.some(item => item.phase === "UPCOMING");
    const allEnded = att.sessions.length > 0 && att.sessions.every(item => item.phase === "ENDED");
    if (allEnded) {
      entryClosed = true;
      entryReason = "All booked sessions for this pass have already ended.";
    } else if (hasUpcoming) {
      entryReason = "This booking session has not started yet. Check the booked dates and times below.";
    } else {
      entryReason = "No active booking session is scheduled right now.";
    }
  }
  return {
    isCheckedIn,
    checkedInAt: last?.at,
    canCheckIn,
    entryReason,
    entryClosed,
    summary: att.summary,
    sessions: att.sessions.map((s) => ({
      sessionId: s.sessionId,
      date: s.date,
      startTime: s.startTime,
      endTime: s.endTime,
      allDay: s.allDay,
      phase: s.phase,
      status: s.status,
    })),
  };
}
async function attendanceForBookings(bookings) {
  const venues = [...new Set(bookings.map(b => String(b.eventCenter?._id || b.eventCenter)))];
  const records = await require("../models/client/bookingAttendance.schema").find({ eventCenter: { $in: venues } }).lean();
  return bookings.map(booking => ({ ...booking, attendance: attendanceFor(booking, records.filter(row =>
    row.bookingId === String(booking._id) && String(row.eventCenter) === String(booking.eventCenter?._id || booking.eventCenter))) }));
}
async function withCurrentCheckIns(bookings) {
  const enriched = await attendanceForBookings(bookings.map(b => b.toObject ? b.toObject() : b));
  return enriched.map(booking => {
    const current = booking.attendance.sessions.find(session => session.phase === "ONGOING");
    const last = current?.audit[current.audit.length - 1];
    return { ...booking, checkIn: { isCheckedIn: current?.status === "ATTENDED", checkedInAt: last?.at, checkedInBy: last?.actor, method: last?.method } };
  });
}
module.exports = { dayOf, instant, TIME_ZONE, withCurrentCheckIns, attendanceForBookings, currentSessionCheckIn, bookingSessions, attendanceFor, saveAttendance, loadBooking, checkInCurrentSession };
