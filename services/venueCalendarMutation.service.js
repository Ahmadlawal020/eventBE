const mongoose = require("mongoose");
const Venue = require("../models/client/eventCenter.schema");
const Operations = require("../models/client/bookingOperations.schema");
const History = require("../models/client/bookingHistory.schema");
const BookingAttendance = require("../models/client/bookingAttendance.schema");
const ManualBookingCheckIn = require("../models/client/manualBookingCheckIn.schema");
const { hasVenuePermission, fail } = require("./venueAccess.service");
const { bookingSessions, dayOf, instant } = require("./bookingAttendance.service");
const { assertVenueSchedule, lastBookableDay } = require("./venueBookingRules.service");
const { resolveVenueTimeZone } = require("./locationTimeZone");
const toClockMin = (time, isEnd = false) => {
  if (!time) return isEnd ? 1440 : 0;
  if (isEnd && (time === "00:00" || time === "24:00")) return 1440;
  const [h = 0, m = 0] = String(time).split(":").map(Number);
  return h * 60 + m;
};
const fromClockMin = m => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
function subtractDayRanges(aList, bList) {
  const out = [];
  for (const [aStart, aEnd] of aList) {
    let cur = aStart;
    for (const [bStart, bEnd] of bList) {
      if (bEnd <= cur) continue;
      if (bStart >= aEnd) break;
      if (bStart > cur) out.push([cur, Math.min(bStart, aEnd)]);
      cur = Math.max(cur, bEnd);
      if (cur >= aEnd) break;
    }
    if (cur < aEnd) out.push([cur, aEnd]);
  }
  return out;
}
function diffScheduleDates(oldDates, newDates, unit) {
  if (unit !== "hour") {
    const oldSet = new Set(oldDates.map(d => JSON.stringify(d)));
    const newSet = new Set(newDates.map(d => JSON.stringify(d)));
    return {
      removedDates: oldDates.filter(d => !newSet.has(JSON.stringify(d))),
      addedDates: newDates.filter(d => !oldSet.has(JSON.stringify(d))),
    };
  }
  const byDay = list => {
    const map = new Map();
    for (const d of list) {
      if (!map.has(d.date)) map.set(d.date, []);
      map.get(d.date).push([toClockMin(d.startTime, false), toClockMin(d.endTime, true)]);
    }
    for (const [k, ranges] of map) map.set(k, ranges.sort((a, b) => a[0] - b[0]));
    return map;
  };
  const oldMap = byDay(oldDates), newMap = byDay(newDates);
  const removedDates = [], addedDates = [];
  for (const day of [...new Set([...oldMap.keys(), ...newMap.keys()])].sort()) {
    const o = oldMap.get(day) || [], n = newMap.get(day) || [];
    for (const [s, e] of subtractDayRanges(o, n)) removedDates.push({ date: day, startTime: fromClockMin(s), endTime: fromClockMin(e) });
    for (const [s, e] of subtractDayRanges(n, o)) addedDates.push({ date: day, startTime: fromClockMin(s), endTime: fromClockMin(e) });
  }
  return { removedDates, addedDates };
}
function isHourlyRemovalLocked(removedDates, oldAtt, now, venueTz) {
  if (!oldAtt) return false;
  for (const rem of removedDates) {
    const remStart = toClockMin(rem.startTime, false), remEnd = toClockMin(rem.endTime, true);
    const parent = (oldAtt.sessions || []).find(s =>
      s.date === rem.date && toClockMin(s.startTime, false) <= remStart && remEnd <= toClockMin(s.endTime, true),
    );
    const isAttended = Boolean(parent?.status === "ATTENDED" || (oldAtt.legacyUnassigned && parent?.phase !== "UPCOMING"));
    for (let m = remStart; m < remEnd; m += 60) {
      const sliceEnd = Math.min(m + 60, remEnd);
      const sliceStartsAt = new Date(instant(rem.date, m, venueTz));
      const sliceEndsAt = new Date(instant(rem.date, sliceEnd, venueTz));
      if (sliceEndsAt <= now || (sliceStartsAt <= now && isAttended)) return true;
    }
  }
  return false;
}
const fields = ["unavailableDates", "unavailableSlots"];
const entries = venue => fields.flatMap(field => venue.availability?.[field] || []);
function groups(venue) {
  const result = new Map();
  for (const entry of entries(venue)) if (entry.type === "MANUAL") {
    if (!/^manual-[a-zA-Z0-9_-]{1,100}$/.test(entry.bookingId || "")) throw fail(400, "A valid manual booking reference is required.");
    if (!result.has(entry.bookingId)) result.set(entry.bookingId, []);
    result.get(entry.bookingId).push(entry);
  }
  return result;
}
const datesOf = (rows, unit, timeZone) => bookingSessions({ selectedDates: rows, bookingUnit: unit }, timeZone).map(s => ({ date: s.date, ...(unit === "hour" ? { startTime: s.startTime, endTime: s.endTime } : {}) }));
function validateManualSchedule(venue, rows, unit, id, now = new Date(), organiserOverride = false) {
  const tz = resolveVenueTimeZone(venue);
  const dates = datesOf(rows, unit, tz);
  if (!dates.length || rows.some(row => !bookingSessions({ selectedDates: [row], bookingUnit: unit }, tz).length)) throw fail(400, "Choose valid booking dates and times.");
  assertVenueSchedule(organiserOverride ? { ...venue, availability: { ...venue.availability, preparationTime: 0 } } : venue, dates, unit, { bookingId: id, now, checkTiming: !organiserOverride });
  let duration = 0;
  for (const s of bookingSessions({ selectedDates: dates, bookingUnit: unit }, tz)) {
    if (unit === "hour") {
      const minutes = time => time === "00:00" || time === "24:00" ? 1440 : Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
      const start = Number(s.startTime.slice(0, 2)) * 60 + Number(s.startTime.slice(3)), end = minutes(s.endTime);
      const open = venue.availability?.operationalHours?.open || "00:00", close = venue.availability?.operationalHours?.close || "24:00";
      if (!organiserOverride && (start < Number(open.slice(0, 2)) * 60 + Number(open.slice(3)) || end > minutes(close))) throw fail(400, "Selected time is outside venue operating hours.");
      const hours = (end - start) / 60;
      if (!organiserOverride && hours < require("./venuePricingRules.service").minimumDuration(venue, s.date)) throw fail(400, "Selected hours are below the venue minimum.");
      duration += hours;
    } else duration++;
  }
  if (!organiserOverride && (duration < (venue.availability?.minDuration || 1) || duration > (venue.availability?.maxDuration || 365))) throw fail(400, "Booking duration is outside the venue limits.");
  return dates;
}
async function validateManualBookingWindow(dates, venue = null) {
  const tz = resolveVenueTimeZone(venue);
  const settings = await require("./eventCenterSettings.service").getEventCenterSettings();
  const horizon = settings.booking.maximumBookingDate || lastBookableDay(dayOf(new Date(), tz), settings.booking.maximumBookingWindowMonths || 12);
  if (dates.some(d => dayOf(d.date, tz) > horizon)) throw fail(400, "Dates exceed the platform booking window.");
}
function openingMoney(entry) {
  const total = entry.totalPrice, deposit = entry.depositAmount || 0;
  const status = entry.paymentStatus || "pending";
  if (!Number.isFinite(total) || total <= 0 || Math.round(total * 100) <= 0 || !Number.isSafeInteger(Math.round(total * 100)) || !Number.isFinite(deposit) || deposit < 0 || deposit > total) throw fail(400, "Enter a positive agreed price and a deposit between zero and that price.");
  if (!["pending", "partially_paid", "paid"].includes(status)) throw fail(400, "Invalid payment status.");
  if (status === "pending" && deposit !== 0) throw fail(400, "An unpaid booking cannot include a deposit.");
  if (status === "partially_paid" && (deposit <= 0 || deposit >= total)) throw fail(400, "A partial payment must be greater than zero and below the agreed price.");
  return Math.round((status === "paid" ? total : deposit) * 100);
}
async function syncManualBookings(previous, candidate, actor, session, options = {}) {
  const now = new Date();
  const venueTz = resolveVenueTimeZone(candidate, resolveVenueTimeZone(previous));
  const oldGroups = groups(previous), nextGroups = groups(candidate);
  const changes = [], acceptedWarnings = [], hashChanges = [], hashWarnings = [];
  const stripBookingId = (rows) => rows.map(({ bookingId: _ignored, ...rest }) => rest);
  for (const [id, rows] of nextGroups) {
    if (options.targetBookingId && id !== options.targetBookingId) continue;
    const oldRows = oldGroups.get(id);
    const unit = (oldRows || rows)[0].bookingUnit || ((oldRows || rows).some(r => r.startTime) ? "hour" : previous.basePrice?.unit || "day");
    const dates = datesOf(rows, unit, venueTz);
    if (oldRows) {
      const oldDates = datesOf(oldRows, unit, venueTz);
      const { removedDates, addedDates } = diffScheduleDates(oldDates, dates, unit);
      if (removedDates.length === 0 && addedDates.length === 0) continue;
      if (removedDates.length > 0 && addedDates.length === 0) continue;
    }
    validateManualSchedule(candidate, rows, unit, id, now, true);
    const warnings = await require("./organiserScheduleWarnings.service").getWarnings(candidate, dates, unit, { bookingId: id });
    changes.push({ bookingId: id, rows });
    acceptedWarnings.push(...warnings.map(w => ({ ...w, bookingId: id })));
    hashChanges.push(oldRows ? { bookingId: id, rows } : { rows: stripBookingId(rows) });
    hashWarnings.push(...warnings.map(w => (oldRows ? { ...w, bookingId: id } : { ...w })));
  }
  if (!options.rescheduleReview) {
    require("./organiserScheduleWarnings.service").requireAcceptance(
      previous,
      changes,
      acceptedWarnings,
      options.scheduleOverrideToken,
      { hashChanges, hashWarnings },
    );
  }
  const canFinance = await hasVenuePermission(actor, previous, ["VIEW_FINANCES"]);
  for (const id of new Set([...oldGroups.keys(), ...nextGroups.keys()])) {
    if (options.targetBookingId && id !== options.targetBookingId) continue;
    const rescheduleReview = options.rescheduleReview?.bookingId === id ? options.rescheduleReview : null;
    const oldRows = oldGroups.get(id), rows = nextGroups.get(id), first = (rows || oldRows)[0];
    let record = await Operations.findById(`${previous._id}:${id}`).session(session).lean();
    if (!oldRows && record) throw fail(409, "This booking reference already exists. Refresh and create a new booking.");
    const created = await History.findOne({ eventCenter: previous._id, bookingId: id, action: "CREATED", bookingType: "MANUAL" }).session(session).lean();
    const snapshot = record?.bookingSnapshot;
    const unit = snapshot?.bookingUnit || created?.bookingUnit || ((oldRows || rows).some(e => e.startTime) ? "hour" : previous.basePrice?.unit === "hour" ? "hour" : "day");
    const currency = snapshot?.totalPrice?.currency || created?.totalPrice?.currency || previous.basePrice?.currency || "NGN";
    const oldDates = oldRows ? datesOf(oldRows, unit, venueTz) : [];
    const dates = rows ? datesOf(rows, unit, venueTz) : oldDates;
    const moved = Boolean(oldRows && rows && JSON.stringify(dates) !== JSON.stringify(oldDates));
    if (
      oldRows &&
      rows &&
      record &&
      !rescheduleReview &&
      !moved &&
      oldRows.length === rows.length &&
      rows.every((r, idx) => {
        const o = oldRows[idx];
        return (
          o &&
          r.totalPrice === o.totalPrice &&
          Number(r.depositAmount || 0) === Number(o.depositAmount || 0) &&
          (r.paymentStatus || "pending") === (o.paymentStatus || "pending") &&
          (r.clientName || "") === (o.clientName || "") &&
          (r.clientEmail || "") === (o.clientEmail || "") &&
          (r.clientPhone || "") === (o.clientPhone || "")
        );
      })
    ) {
      continue;
    }
    const { removedDates, addedDates } = diffScheduleDates(oldDates, dates, unit);
    let lockedSessionKeys = new Set();
    let oldAtt = null;
    let attendanceRecords = [];
    if (oldRows && (!rows || moved)) {
      const [records, legacyCheckIn] = await Promise.all([
        BookingAttendance.find({ eventCenter: previous._id, bookingId: id }).session(session).lean(),
        ManualBookingCheckIn.findOne({ eventCenter: previous._id, bookingId: id }).session(session).lean(),
      ]);
      attendanceRecords = records;
      oldAtt = require("./bookingAttendance.service").attendanceFor(
        {
          _id: id,
          bookingType: "MANUAL",
          bookingUnit: unit,
          selectedDates: oldDates,
          status: "ACTIVE",
          ...(legacyCheckIn
            ? { checkIn: { isCheckedIn: true, checkedInAt: legacyCheckIn.checkedInAt, checkedInBy: legacyCheckIn.checkedInBy } }
            : {}),
        },
        attendanceRecords,
        now,
        venueTz,
      );
      lockedSessionKeys = new Set(
        oldAtt.sessions
          .filter(s => s.status === "ATTENDED" || s.phase === "ENDED" || (oldAtt.legacyUnassigned && s.phase !== "UPCOMING"))
          .map(s => JSON.stringify({ date: s.date, ...(unit === "hour" ? { startTime: s.startTime, endTime: s.endTime } : {}) })),
      );
    }
    const cancellingRemaining = Boolean(
      oldRows &&
      rows &&
      removedDates.length > 0 &&
      addedDates.length === 0 &&
      (unit === "hour"
        ? !isHourlyRemovalLocked(removedDates, oldAtt, now, venueTz)
        : removedDates.every(d => !lockedSessionKeys.has(JSON.stringify(d)))),
    );
    if (moved && !rescheduleReview && !cancellingRemaining) throw fail(409, "Use Reschedule to review the new dates and price before moving a booking.");
    if (moved && !cancellingRemaining && require("./venueRescheduleFinance.service").duration(oldDates, unit, venueTz) !== require("./venueRescheduleFinance.service").duration(dates, unit, venueTz)) throw fail(409, "Rescheduling must keep the original number of days or hours.");
    const fullCancelLocked = unit === "hour"
      ? isHourlyRemovalLocked(oldDates, oldAtt, now, venueTz)
      : lockedSessionKeys.size > 0;
    if (oldRows && !rows && fullCancelLocked) throw fail(409, "Checked-in or ended sessions cannot be cancelled. Cancel only the remaining sessions instead.");
    if (oldRows && moved && !cancellingRemaining && oldAtt && (oldAtt.sessions.some(s => s.phase !== "UPCOMING" || s.status === "ATTENDED") || oldAtt.legacyUnassigned)) throw fail(409, "Started bookings cannot be cancelled or rescheduled. Use attendance and handover to complete them.");
    if (cancellingRemaining && unit === "hour" && attendanceRecords.length > 0) {
      const newSessions = bookingSessions({ selectedDates: dates, bookingUnit: "hour" }, venueTz);
      for (const newS of newSessions) {
        if (attendanceRecords.some(r => r.sessionId === newS.sessionId)) continue;
        const nStart = toClockMin(newS.startTime, false), nEnd = toClockMin(newS.endTime, true);
        const parentRec = attendanceRecords.find(r => {
          const [rDate, span] = String(r.sessionId || "").split(":");
          if (rDate !== newS.date || !span) return false;
          const [rs, re] = span.split("-").map(Number);
          return Number.isFinite(rs) && Number.isFinite(re) && rs <= nStart && nEnd <= re && r.status === "ATTENDED";
        });
        if (parentRec) {
          await BookingAttendance.updateOne(
            { _id: `${previous._id}:${id}:${newS.sessionId}` },
            {
              $setOnInsert: {
                eventCenter: previous._id,
                bookingId: id,
                sessionId: newS.sessionId,
                status: parentRec.status,
                revision: 1,
                audit: parentRec.audit,
              },
            },
            { upsert: true, session },
          );
        }
      }
    }
    const prevPriceAmount = record?.agreedPrice?.amount ?? oldRows?.[0]?.totalPrice;
    const priceReviewed = Boolean(cancellingRemaining && rows && first.totalPrice !== prevPriceAmount);
    const hasPriceAdjustment = Boolean(
      rescheduleReview ||
      priceReviewed ||
      record?.rescheduleAdjustment ||
      record?.partialCancellationAdjustment,
    );
    const opening = record?.openingPaidMinor ?? openingMoney((oldRows || rows)[0]);
    let expectedPaid = opening;
    if (rows) {
      for (const row of rows) {
        if (!Number.isFinite(row.totalPrice) || row.totalPrice <= 0 || !Number.isSafeInteger(Math.round(row.totalPrice * 100))) {
          throw fail(400, "Enter a positive agreed price.");
        }
      }
      if (priceReviewed) {
        for (const row of rows) {
          if (
            row.totalPrice !== first.totalPrice ||
            Math.round((row.depositAmount || 0) * 100) !== Math.round((first.depositAmount || 0) * 100) ||
            row.clientName !== first.clientName ||
            (row.clientEmail || "") !== (first.clientEmail || "") ||
            (row.clientPhone || "") !== (first.clientPhone || "")
          ) {
            throw fail(400, "All dates of a booking must use the same guest and financial details.");
          }
        }
      } else {
        const incomingPaid = hasPriceAdjustment ? Math.round((first.depositAmount || 0) * 100) : openingMoney(first);
        for (const row of rows) {
          if (
            row.totalPrice !== first.totalPrice ||
            (hasPriceAdjustment ? Math.round((row.depositAmount || 0) * 100) : openingMoney(row)) !== incomingPaid ||
            row.clientName !== first.clientName ||
            (row.clientEmail || "") !== (first.clientEmail || "") ||
            (row.clientPhone || "") !== (first.clientPhone || "")
          ) {
            throw fail(400, "All dates of a booking must use the same guest and financial details.");
          }
        }
        expectedPaid = record ? require("./bookingOperations.service").paymentSummary({ totalPrice: { amount: first.totalPrice } }, record).paidMinor : opening;
        if ((!oldRows && incomingPaid > 0 || oldRows && incomingPaid !== expectedPaid) && !canFinance) throw fail(403, "Finance access is required to record collections.");
        if (oldRows && incomingPaid !== expectedPaid) throw fail(409, "Record payments and refunds in booking payments, not by editing the calendar.");
      }
      if (priceReviewed) {
        expectedPaid = record ? require("./bookingOperations.service").paymentSummary({ totalPrice: { amount: first.totalPrice } }, record).paidMinor : opening;
      }
      const priceLowered = Boolean(oldRows && first.totalPrice < prevPriceAmount);
      const hasExistingAdjustment = Boolean(
        record?.rescheduleAdjustment || record?.partialCancellationAdjustment,
      );
      if (record?.rescheduleAdjustment && !rescheduleReview && !priceReviewed && first.totalPrice !== prevPriceAmount) throw fail(409, "Use the reschedule price review to change this booking price.");
      if (oldRows && first.totalPrice !== prevPriceAmount && !canFinance) throw fail(403, "Finance access is required to change the agreed price.");
      if (!rescheduleReview && !priceReviewed && Math.round(first.totalPrice * 100) < expectedPaid && (!hasExistingAdjustment || priceLowered)) throw fail(400, "The agreed price cannot be below recorded collections.");
      if (!oldRows || (moved && !cancellingRemaining)) {
        validateManualSchedule(candidate, rows, unit, id, now, true);
      }
      const newTotalMinor = Math.round(first.totalPrice * 100);
      for (const row of rows) {
        row.bookingUnit = unit;
        row.currency = currency;
        if (priceReviewed) {
          row.depositAmount = expectedPaid / 100;
          row.paymentStatus = expectedPaid >= newTotalMinor ? "paid" : expectedPaid > 0 ? "partially_paid" : "pending";
        }
      }
    }
    const frozenPolicy = snapshot?.cancellationPolicy
      ? snapshot.cancellationPolicy
      : {
          cancellationFeePercentage: 0,
          ...(previous.cancellationPolicy?.toObject?.() || previous.cancellationPolicy || {}),
        };
    const bookingSnapshot = { ...(snapshot || {}), bookingUnit: unit, dates,
      guestName: first.clientName, guestDetails: { fullName: first.clientName, email: first.clientEmail || "", phoneNumber: first.clientPhone || "" },
      totalPrice: { amount: first.totalPrice, currency }, cancellationPolicy: frozenPolicy,
      createdAt: snapshot?.createdAt || created?.createdAt || now };
    const opsSet = { bookingSnapshot };
    if (priceReviewed) {
      opsSet.agreedPrice = { amount: first.totalPrice, currency };
      opsSet.partialCancellationAdjustment = true;
    } else if (oldRows && rows && !rescheduleReview && record?.agreedPrice?.amount != null && first.totalPrice !== prevPriceAmount) {
      opsSet.agreedPrice = { amount: first.totalPrice, currency };
    }
    await Operations.updateOne({ _id: `${previous._id}:${id}` }, { $set: opsSet, $setOnInsert: {
      eventCenter: previous._id, bookingId: id, openingPaidMinor: opening, revision: 0, payments: [], handovers: [], audit: [],
    } }, { upsert: true, session });
    if (!oldRows && rows) {
      const bookingEmailSvc = require("./manualBookingEmail.service");
      const totalMinor = Math.round(Number(first.totalPrice || 0) * 100);
      await bookingEmailSvc.queueBookingCode({
        venue: previous,
        bookingId: id,
        email: first.clientEmail,
        name: first.clientName,
        bookingUnit: unit,
        dates,
        totalMinor,
        paidMinor: expectedPaid,
        balanceMinor: Math.max(0, totalMinor - expectedPaid),
        currency,
        paymentStatus: first.paymentStatus,
      }, session);
    }
    if (rows && oldRows && (first.clientEmail || "") !== (oldRows[0].clientEmail || "")) {
      require("./manualBookingEmail.service").assertValidOptionalEmail(first.clientEmail);
    }
    const changed = oldRows && rows && (first.totalPrice !== oldRows[0].totalPrice || first.clientName !== oldRows[0].clientName || first.clientEmail !== oldRows[0].clientEmail || first.clientPhone !== oldRows[0].clientPhone);
    const action = !rows
      ? "CANCELLED"
      : !oldRows
        ? "CREATED"
        : cancellingRemaining
          ? "PARTIALLY_CANCELLED"
          : moved
            ? "RESCHEDULED"
            : changed
              ? "UPDATED"
              : null;
    if (action) {
      const { resolveActorContext } = require("./recordAudit.service");
      const actorCtx = await resolveActorContext({
        actorId: actor,
        listing: previous,
        listingType: "EventCenter",
        listingId: previous._id,
        session,
      });
      if (priceReviewed) {
        await Operations.updateOne(
          { _id: `${previous._id}:${id}` },
          {
            $inc: { revision: 1 },
            $push: {
              audit: {
                action: "PARTIAL_CANCELLATION_PRICE_REVIEW",
                actor,
                actorRole: actorCtx.actorRole,
                actorSnapshot: actorCtx.actorSnapshot,
                at: now,
                reason: options.reason || "Agreed price reviewed during partial cancellation",
              },
            },
          },
          { session },
        );
      }
      if (action === "CANCELLED" && record?.refunds?.some(r => r.status === "APPROVED" && !r.settlement?.id && !r.receipt?.uploadedAt)) {
        const cancelAt = new Date();
        const updatedRefunds = (record.refunds || []).map(r =>
          r.status === "APPROVED" && !r.settlement?.id && !r.receipt?.uploadedAt
            ? { ...r, status: "CANCELLED", cancelledAt: cancelAt, cancelledBy: actor, cancellationReason: "Superseded by booking cancellation" }
            : r,
        );
        await Operations.updateOne(
          { _id: `${previous._id}:${id}` },
          {
            $set: { refunds: updatedRefunds },
            $inc: { revision: 1 },
            $push: {
              audit: {
                action: "REFUND_CANCELLED",
                actor,
                actorRole: actorCtx.actorRole,
                actorSnapshot: actorCtx.actorSnapshot,
                at: cancelAt,
                reason: "Superseded by booking cancellation",
              },
            },
          },
          { session },
        );
      }
      const prevTotalMinor = Math.round(Number(prevPriceAmount || 0) * 100);
      const newTotalMinor = Math.round(Number(first.totalPrice || 0) * 100);
      const priceReviewFields = priceReviewed
        ? {
            priceDifferenceMinor: newTotalMinor - prevTotalMinor,
            balanceMinor: Math.max(0, newTotalMinor - expectedPaid),
            refundMinor: Math.max(0, expectedPaid - newTotalMinor),
          }
        : {};
      const [history] = await History.create([{ eventCenter: previous._id, bookingId: id, bookingType: "MANUAL", bookingUnit: unit,
        action, performedBy: actor, actorRole: actorCtx.actorRole, actorSnapshot: actorCtx.actorSnapshot,
        dates, previousDates: moved ? oldDates : [],
        cancelledDates: action === "CANCELLED" ? oldDates : action === "PARTIALLY_CANCELLED" ? removedDates : [],
        guestName: first.clientName, guestDetails: bookingSnapshot.guestDetails,
        scheduleWarnings: acceptedWarnings.filter(w => w.bookingId === id), reason: options.reason, totalPrice: bookingSnapshot.totalPrice,
        previousPrice: oldRows ? { amount: prevPriceAmount, currency } : undefined,
        ...priceReviewFields,
        ...(rescheduleReview ? { priceDifferenceMinor: rescheduleReview.priceDifferenceMinor, balanceMinor: rescheduleReview.balanceMinor, refundMinor: rescheduleReview.refundMinor, reason: options.reason || (rescheduleReview.keepOriginalPrice ? "Organiser rescheduled booking and kept original agreed price" : "Organiser approved rescheduling with direct settlement") } : {}) }], { session });
      const hostRecipients = [...new Set([previous.createdBy, ...(previous.coOrganisers || [])].filter(Boolean).map(String))];
      const recipients = [...new Set([...hostRecipients, ...(record?.customerId ? [String(record.customerId)] : [])])];
      const guestLabel = first.clientName ? ` for ${first.clientName}` : "";
      const noticeTitle = action === "PARTIALLY_CANCELLED" ? "Venue booking partially cancelled" : "Venue booking " + action.toLowerCase();
      const removedHours = unit === "hour"
        ? removedDates.reduce((sum, d) => sum + (toClockMin(d.endTime, true) - toClockMin(d.startTime, false)) / 60, 0)
        : 0;
      const refundNoticeSuffix =
        priceReviewed && priceReviewFields.refundMinor > 0
          ? ` A refund of ${currency} ${(priceReviewFields.refundMinor / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} is due.`
          : "";
      const noticeMessage = action === "PARTIALLY_CANCELLED"
        ? (unit === "hour"
          ? `${previous.venueName || "Venue"}: ${removedHours} ${removedHours === 1 ? "hour" : "hours"} for manual booking${guestLabel} ${removedHours === 1 ? "was" : "were"} cancelled.`
          : `${previous.venueName || "Venue"}: ${removedDates.length} ${removedDates.length === 1 ? "date" : "dates"} for manual booking${guestLabel} ${removedDates.length === 1 ? "was" : "were"} cancelled.`) + refundNoticeSuffix
        : `${previous.venueName || "Venue"}: manual booking${guestLabel} was ${action.toLowerCase()}.`;
      const bookingEmailSvc = require("./manualBookingEmail.service");
      const resolvedEmail = String(
        (rows ? first.clientEmail : "") ||
        snapshot?.guestDetails?.email ||
        created?.guestDetails?.email ||
        first.clientEmail ||
        "",
      ).trim();
      const livePaidMinor = record
        ? require("./bookingOperations.service").paymentSummary(
            { totalPrice: { amount: rows ? first.totalPrice : prevPriceAmount || 0 } },
            record,
          ).paidMinor
        : expectedPaid;
      let clientEmailQueued = false;
      if (action !== "CREATED" && bookingEmailSvc.isValidEmail(resolvedEmail)) {
        const venueLabel = previous.venueName || "Venue";
        const venueAddress = bookingEmailSvc.formatVenueAddress(previous);
        let emailSpec = null;
        if (action === "RESCHEDULED") {
          const balMinor = rescheduleReview?.balanceMinor ?? Math.max(0, newTotalMinor - livePaidMinor);
          const refMinor = rescheduleReview?.refundMinor ?? Math.max(0, livePaidMinor - newTotalMinor);
          emailSpec = {
            subject: `Booking rescheduled — ${venueLabel}`,
            heading: "Booking Rescheduled",
            intro: `Your booking dates at ${venueLabel} have been updated by the venue.`,
            details: [
              { label: "Booking reference", value: id },
              { label: "Venue", value: venueLabel },
              ...(venueAddress ? [{ label: "Location", value: venueAddress }] : []),
              ...(newTotalMinor !== prevTotalMinor
                ? [{ label: "Previous price", value: bookingEmailSvc.formatMinorMoney(prevTotalMinor, currency) }]
                : []),
              { label: "Agreed price", value: bookingEmailSvc.formatMinorMoney(newTotalMinor, currency) },
              { label: "Amount paid", value: bookingEmailSvc.formatMinorMoney(livePaidMinor, currency) },
              ...(balMinor > 0 ? [{ label: "Balance due", value: bookingEmailSvc.formatMinorMoney(balMinor, currency) }] : []),
              ...(refMinor > 0 ? [{ label: "Refund due", value: bookingEmailSvc.formatMinorMoney(refMinor, currency) }] : []),
              ...(options.reason ? [{ label: "Reason", value: options.reason }] : []),
            ],
            sections: [
              { title: "New schedule", items: bookingEmailSvc.formatSchedule(dates, unit) },
              { title: "Previous schedule", items: bookingEmailSvc.formatSchedule(oldDates, unit) },
            ],
            note: refMinor > 0
              ? `A refund of ${bookingEmailSvc.formatMinorMoney(refMinor, currency)} is due. The venue will arrange this with you directly and notify you by email.`
              : "",
          };
        } else if (action === "PARTIALLY_CANCELLED") {
          const balMinor = priceReviewFields.balanceMinor ?? Math.max(0, newTotalMinor - livePaidMinor);
          const refMinor = priceReviewFields.refundMinor ?? Math.max(0, livePaidMinor - newTotalMinor);
          emailSpec = {
            subject: `Booking dates updated — ${venueLabel}`,
            heading: "Part of Your Booking Was Cancelled",
            intro: `Some dates/times on your booking at ${venueLabel} have been cancelled while your remaining schedule stays active.`,
            details: [
              { label: "Booking reference", value: id },
              { label: "Venue", value: venueLabel },
              ...(priceReviewed && prevTotalMinor !== newTotalMinor
                ? [{ label: "Previous price", value: bookingEmailSvc.formatMinorMoney(prevTotalMinor, currency) }]
                : []),
              { label: priceReviewed ? "Updated agreed price" : "Agreed price", value: bookingEmailSvc.formatMinorMoney(newTotalMinor, currency) },
              { label: "Amount paid", value: bookingEmailSvc.formatMinorMoney(livePaidMinor, currency) },
              ...(balMinor > 0 ? [{ label: "Balance due", value: bookingEmailSvc.formatMinorMoney(balMinor, currency) }] : []),
              ...(refMinor > 0 ? [{ label: "Refund due", value: bookingEmailSvc.formatMinorMoney(refMinor, currency) }] : []),
              ...(options.reason ? [{ label: "Reason", value: options.reason }] : []),
            ],
            sections: [
              { title: "Remaining schedule", items: bookingEmailSvc.formatSchedule(dates, unit) },
              { title: "Cancelled dates & times", items: bookingEmailSvc.formatSchedule(removedDates, unit) },
            ],
            note: refMinor > 0
              ? `A refund of ${bookingEmailSvc.formatMinorMoney(refMinor, currency)} is due for the cancelled portion. You will receive email updates as the venue processes it.`
              : "",
          };
        } else if (action === "CANCELLED") {
          emailSpec = {
            subject: `Booking cancelled — ${venueLabel}`,
            heading: "Booking Cancelled",
            intro: `Your booking at ${venueLabel} has been cancelled.`,
            details: [
              { label: "Booking reference", value: id },
              { label: "Venue", value: venueLabel },
              ...(livePaidMinor > 0
                ? [{ label: "Total paid to date", value: bookingEmailSvc.formatMinorMoney(livePaidMinor, currency) }]
                : []),
              ...(options.reason ? [{ label: "Reason", value: options.reason }] : []),
            ],
            sections: [{ title: "Cancelled schedule", items: bookingEmailSvc.formatSchedule(oldDates, unit) }],
            note: livePaidMinor > 0
              ? "If a refund applies to this cancellation, the venue will arrange it with you and send email updates as it is approved and sent."
              : "",
          };
        } else if (action === "UPDATED") {
          const balMinor = Math.max(0, newTotalMinor - livePaidMinor);
          emailSpec = {
            subject: `Booking details updated — ${venueLabel}`,
            heading: "Booking Updated",
            intro: `Details for your booking at ${venueLabel} have been updated.`,
            details: [
              { label: "Booking reference", value: id },
              { label: "Venue", value: venueLabel },
              ...(prevTotalMinor !== newTotalMinor
                ? [{ label: "Previous price", value: bookingEmailSvc.formatMinorMoney(prevTotalMinor, currency) }]
                : []),
              { label: "Agreed price", value: bookingEmailSvc.formatMinorMoney(newTotalMinor, currency) },
              { label: "Amount paid", value: bookingEmailSvc.formatMinorMoney(livePaidMinor, currency) },
              { label: "Balance due", value: bookingEmailSvc.formatMinorMoney(balMinor, currency) },
            ],
            sections: [{ title: "Booked schedule", items: bookingEmailSvc.formatSchedule(dates, unit) }],
          };
        }
        if (emailSpec) {
          clientEmailQueued = await bookingEmailSvc.queueManualBookingEmail({
            key: `manual-email:${history._id}`,
            email: resolvedEmail,
            name: first.clientName,
            venue: previous,
            bookingId: id,
            ...emailSpec,
          }, session);
        }
      }
      await require("./eventCenterRefundNotifications.service").queueNotices(recipients.map(recipient => {
        const isHost = hostRecipients.includes(recipient);
        return {
          key: `manual:${history._id}:${recipient}`,
          recipient,
          type: "SYSTEM",
          title: noticeTitle,
          message: noticeMessage,
          ...( !isHost && clientEmailQueued ? { channels: ["in_app", "push"] } : {} ),
          data: { screen: isHost ? "VenueBookingOperations" : "ManualVenueBooking", venueId: String(previous._id), bookingId: id },
        };
      }), session);
    }
  }
}
async function commitVenueUpdate(id, patch, expectedUpdatedAt, actor, options = {}) {
  let postCommitNotify = null;
  const committed = await mongoose.connection.transaction(async session => {
    const previous = await Venue.findById(id).session(session).lean();
    if (!previous || +new Date(previous.updatedAt) !== +new Date(expectedUpdatedAt)) throw fail(409, "The venue changed. Refresh and try again.");
    const candidate = { ...previous, ...patch };
    const {
      findActiveUpcomingVenueBookings,
      evaluateVenuePostBookingEdit,
    } = require("./listingBookingGuard.service");
    const activeBookings = await findActiveUpcomingVenueBookings(id, session, new Date(), previous);
    if (activeBookings.length > 0) {
      const guardResult = evaluateVenuePostBookingEdit(previous, candidate, Object.keys(patch));
      if (guardResult.blockedReason) {
        throw Object.assign(fail(409, guardResult.blockedReason), {
          code: guardResult.code || "ACTIVE_BOOKINGS_LOCK",
        });
      }
      if (guardResult.operationalChanges.length > 0) {
        postCommitNotify = {
          bookings: activeBookings,
          changes: guardResult.operationalChanges,
        };
      }
    }
    if (patch.images) await require("./venueMedia.service").attachVenueMedia(patch.images, previous, id, actor, session);
    const { preparePricingUnitSwitch } = require("./venuePricingUnitSwitch.service");
    const switchResult = await preparePricingUnitSwitch(previous, patch, actor, session, options);
    patch = switchResult.patch;
    if (patch.availability || patch.basePrice) {
      candidate.availability = { ...previous.availability, ...(patch.availability || {}) };
      await syncManualBookings(previous, candidate, actor, session, options);
      patch = { ...patch, availability: candidate.availability };
    }
    const updated = await Venue.findOneAndUpdate({ _id: id, updatedAt: previous.updatedAt }, { $set: patch }, { new: true, runValidators: true, session });
    if (!updated) throw fail(409, "The venue changed or requires moderator approval.");
    if (patch.availability) await require("./venueRescheduleConflict.service").cancelConflictingRequests(id, session);

    const { recordVenueActivity } = require("./recordAudit.service");
    const blockedKeys = (v) => {
      const tz = resolveVenueTimeZone(v);
      return fields
        .flatMap((f) => v?.availability?.[f] || [])
        .filter((e) => e && e.type !== "BOOKED" && e.type !== "MANUAL")
        .map((e) => `${dayOf(e.date, tz)}${e.startTime ? `:${e.startTime}-${e.endTime}` : ""}`)
        .sort();
    };

    if (patch.availability) {
      const prevBlocked = blockedKeys(previous);
      const nextBlocked = blockedKeys(updated);
      const prevSet = new Set(prevBlocked);
      const nextSet = new Set(nextBlocked);
      const newlyBlocked = nextBlocked.filter((k) => !prevSet.has(k));
      const unblocked = prevBlocked.filter((k) => !nextSet.has(k));

      if (newlyBlocked.length > 0) {
        await recordVenueActivity({
          eventCenter: updated._id,
          venueDoc: updated,
          action: "CALENDAR_DATES_BLOCKED",
          actorId: actor,
          summary: `Blocked ${newlyBlocked.length} calendar date/slot(s) on "${updated.venueName}"`,
          reason: options.reason || "",
          previousValue: { blockedCount: prevBlocked.length },
          newValue: { blockedCount: nextBlocked.length, added: newlyBlocked.slice(0, 15) },
          session,
        });
      }
      if (unblocked.length > 0) {
        await recordVenueActivity({
          eventCenter: updated._id,
          venueDoc: updated,
          action: "CALENDAR_DATES_UNBLOCKED",
          actorId: actor,
          summary: `Unblocked ${unblocked.length} calendar date/slot(s) on "${updated.venueName}"`,
          reason: options.reason || "",
          previousValue: { blockedCount: prevBlocked.length, removed: unblocked.slice(0, 15) },
          newValue: { blockedCount: nextBlocked.length },
          session,
        });
      }
      if (
        patch.availability.customPrices !== undefined &&
        JSON.stringify(previous.availability?.customPrices || []) !==
          JSON.stringify(updated.availability?.customPrices || [])
      ) {
        await recordVenueActivity({
          eventCenter: updated._id,
          venueDoc: updated,
          action: "CALENDAR_CUSTOM_PRICE_SET",
          actorId: actor,
          summary: `Updated custom date pricing on "${updated.venueName}"`,
          previousValue: { customPrices: (previous.availability?.customPrices || []).slice(0, 20) },
          newValue: { customPrices: (updated.availability?.customPrices || []).slice(0, 20) },
          session,
        });
      }
      if (
        patch.availability.operationalHours !== undefined &&
        JSON.stringify(previous.availability?.operationalHours || {}) !==
          JSON.stringify(updated.availability?.operationalHours || {})
      ) {
        await recordVenueActivity({
          eventCenter: updated._id,
          venueDoc: updated,
          action: "OPERATIONAL_HOURS_UPDATED",
          actorId: actor,
          summary: `Updated operational hours on "${updated.venueName}"`,
          previousValue: previous.availability?.operationalHours,
          newValue: updated.availability?.operationalHours,
          session,
        });
      }
    }

    if (
      previous.status !== "IN_PROGRESS" &&
      (patch.basePrice || patch.weekendPrice) &&
      (previous.basePrice?.amount !== updated.basePrice?.amount ||
        previous.basePrice?.unit !== updated.basePrice?.unit ||
        previous.weekendPrice?.amount !== updated.weekendPrice?.amount)
    ) {
      const switchedSummary =
        switchResult.switchedFrom && switchResult.switchedTo
          ? `Switched venue pricing from ${switchResult.switchedFrom} to ${switchResult.switchedTo} on "${updated.venueName}"`
          : `Updated venue pricing on "${updated.venueName}"`;
      await recordVenueActivity({
        eventCenter: updated._id,
        venueDoc: updated,
        action: "VENUE_PRICE_UPDATED",
        actorId: actor,
        amountMinor:
          updated.basePrice?.amount != null ? Math.round(Number(updated.basePrice.amount) * 100) : null,
        currency: updated.basePrice?.currency || "NGN",
        summary: switchedSummary,
        previousValue: { basePrice: previous.basePrice, weekendPrice: previous.weekendPrice },
        newValue: { basePrice: updated.basePrice, weekendPrice: updated.weekendPrice },
        session,
      });
    }

    if (
      patch.cancellationPolicy &&
      JSON.stringify(previous.cancellationPolicy || {}) !==
        JSON.stringify(updated.cancellationPolicy || {})
    ) {
      await recordVenueActivity({
        eventCenter: updated._id,
        venueDoc: updated,
        action: "VENUE_POLICY_UPDATED",
        actorId: actor,
        summary: `Updated cancellation/rescheduling policy on "${updated.venueName}"`,
        previousValue: previous.cancellationPolicy,
        newValue: updated.cancellationPolicy,
        session,
      });
    }

    if (previous.status !== updated.status) {
      await recordVenueActivity({
        eventCenter: updated._id,
        venueDoc: updated,
        action:
          updated.status === "LISTED" && previous.status === "IN_PROGRESS"
            ? "VENUE_PUBLISHED"
            : "VENUE_STATUS_CHANGED",
        actorId: actor,
        summary: `Changed "${updated.venueName}" status from ${previous.status} to ${updated.status}`,
        previousValue: { status: previous.status },
        newValue: { status: updated.status },
        session,
      });
    } else if (updated.status !== "IN_PROGRESS") {
      const nonCalendarKeys = Object.keys(patch).filter(
        (k) =>
          !["availability", "priceHistory", "basePrice", "weekendPrice", "cancellationPolicy", "status"].includes(k)
      );
      if (nonCalendarKeys.length > 0) {
        const beforeSnap = {};
        const afterSnap = {};
        for (const field of nonCalendarKeys) {
          if (field === "images") {
            beforeSnap.imageCount = (previous.images || []).length;
            afterSnap.imageCount = (updated.images || []).length;
          } else {
            beforeSnap[field] = previous[field];
            afterSnap[field] = updated[field];
          }
        }
        await recordVenueActivity({
          eventCenter: updated._id,
          venueDoc: updated,
          action: "VENUE_UPDATED",
          actorId: actor,
          summary: `Updated "${updated.venueName}" (${nonCalendarKeys.slice(0, 4).join(", ")})`,
          previousValue: beforeSnap,
          newValue: afterSnap,
          metadata: { fields: nonCalendarKeys },
          session,
        });
      }
    }

    return updated;
  });

  if (committed && postCommitNotify?.changes?.length) {
    try {
      const { notifyVenueBuyersOfListingUpdate } = require("./listingBookingGuard.service");
      await notifyVenueBuyersOfListingUpdate({
        venue: committed,
        bookings: postCommitNotify.bookings,
        changes: postCommitNotify.changes,
        actorId: actor,
      });
    } catch (notifyErr) {
      console.error("[VENUE UPDATE BUYER NOTIFY ERROR]", notifyErr);
    }
  }

  return committed;
}
module.exports = { commitVenueUpdate, syncManualBookings, validateManualSchedule, validateManualBookingWindow, openingMoney };
