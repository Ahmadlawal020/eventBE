const crypto = require("crypto");
const mongoose = require("mongoose");
const Venue = require("../models/client/eventCenter.schema");
const Operations = require("../models/client/bookingOperations.schema");
const { requireVenuePermission, fail } = require("./venueAccess.service");
const { dayOf } = require("./bookingAttendance.service");
const { resolveVenueTimeZone } = require("./locationTimeZone");
const { syncManualBookings, openingMoney } = require("./venueCalendarMutation.service");
const { paymentSummary } = require("./bookingOperations.service");
const { cancelConflictingRequests } = require("./venueRescheduleConflict.service");
const { assertValidOptionalEmail } = require("./manualBookingEmail.service");

const MANUAL_ID_RE = /^manual-[a-zA-Z0-9_-]{1,100}$/;
const START_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const END_TIME_RE = /^(([01]\d|2[0-3]):[0-5]\d|24:00)$/;

const toClockMinutes = (time, isEnd = false) => {
  if (!time) return isEnd ? 1440 : 0;
  if (isEnd && (time === "00:00" || time === "24:00")) return 1440;
  const [h = 0, m = 0] = String(time).split(":").map(Number);
  return h * 60 + m;
};

const fromClockMinutes = (mins) =>
  `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;

function subtractSlotRanges(slotStartMin, slotEndMin, cutRanges = []) {
  if (!Array.isArray(cutRanges) || !cutRanges.length) {
    return [[slotStartMin, slotEndMin]];
  }
  const sorted = [...cutRanges]
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && s < e)
    .sort((a, b) => a[0] - b[0]);
  const out = [];
  let cursor = slotStartMin;
  for (const [cutStart, cutEnd] of sorted) {
    if (cutEnd <= cursor) continue;
    if (cutStart >= slotEndMin) break;
    if (cutStart > cursor) {
      out.push([cursor, Math.min(cutStart, slotEndMin)]);
    }
    cursor = Math.max(cursor, cutEnd);
    if (cursor >= slotEndMin) break;
  }
  if (cursor < slotEndMin) {
    out.push([cursor, slotEndMin]);
  }
  return out;
}

function intersectSlotWithKeptSessions(slot, keptSessions = [], venueTz) {
  const dayKey = dayOf(slot.date, venueTz);
  const sStart = toClockMinutes(slot.startTime, false);
  const sEnd = toClockMinutes(slot.endTime, true);
  const ranges = [];
  for (const ks of keptSessions) {
    if (!ks || dayOf(ks.date, venueTz) !== dayKey) continue;
    if (ks.allDay || (!ks.startTime && !ks.endTime)) {
      ranges.push([sStart, sEnd]);
      continue;
    }
    const kStart = toClockMinutes(ks.startTime, false);
    const kEnd = toClockMinutes(ks.endTime, true);
    const overlapStart = Math.max(sStart, kStart);
    const overlapEnd = Math.min(sEnd, kEnd);
    if (overlapStart < overlapEnd) ranges.push([overlapStart, overlapEnd]);
  }
  if (!ranges.length) return [];
  ranges.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [rStart, rEnd] of ranges) {
    const prev = merged[merged.length - 1];
    if (prev && rStart <= prev[1]) prev[1] = Math.max(prev[1], rEnd);
    else merged.push([rStart, rEnd]);
  }
  return merged.map(([mStart, mEnd]) => ({
    ...(typeof slot.toObject === "function" ? slot.toObject() : slot),
    startTime: fromClockMinutes(mStart),
    endTime: fromClockMinutes(mEnd),
  }));
}

function cloneAvailability(avail = {}) {
  const plain = typeof avail.toObject === "function" ? avail.toObject() : avail;
  return {
    ...plain,
    unavailableDates: (plain.unavailableDates || []).map((d) =>
      d && typeof d === "object" ? (typeof d.toObject === "function" ? d.toObject() : { ...d }) : d,
    ),
    unavailableSlots: (plain.unavailableSlots || []).map((s) =>
      s && typeof s === "object" ? (typeof s.toObject === "function" ? s.toObject() : { ...s }) : s,
    ),
  };
}

function cloneCandidate(previous) {
  const base = typeof previous.toObject === "function" ? previous.toObject() : { ...previous };
  return {
    ...base,
    availability: cloneAvailability(base.availability || {}),
  };
}

function extractEntryDateKey(entry, venueTz) {
  const raw = typeof entry === "string" ? entry : entry?.date;
  if (!raw || Number.isNaN(new Date(raw).getTime())) return null;
  return dayOf(raw, venueTz);
}

function entryMatchesSlotSession(entry, keptSessions = [], venueTz) {
  const key = extractEntryDateKey(entry, venueTz);
  if (!key) return false;
  const isObj = entry && typeof entry === "object";
  const rawDate = isObj ? entry.date : entry;
  let startTime = isObj ? entry.startTime : undefined;
  let endTime = isObj ? entry.endTime : undefined;
  if (!startTime && typeof rawDate === "string" && rawDate.length >= 16 && rawDate[10] === "T") {
    startTime = rawDate.slice(11, 16);
    const startMin = toClockMinutes(startTime, false);
    endTime = fromClockMinutes(Math.min(1440, startMin + 60));
  }
  const sStart = startTime ? toClockMinutes(startTime, false) : 0;
  const sEnd = endTime ? toClockMinutes(endTime, true) : startTime ? sStart + 60 : 1440;
  return keptSessions.some((ks) => {
    if (!ks || dayOf(ks.date, venueTz) !== key) return false;
    if (!startTime || ks.allDay || (!ks.startTime && !ks.endTime)) return true;
    const kStart = toClockMinutes(ks.startTime, false);
    const kEnd = toClockMinutes(ks.endTime, true);
    return sStart >= kStart && sEnd <= kEnd;
  });
}

async function createManualBooking(venueId, payload = {}, actor) {
  if (!mongoose.Types.ObjectId.isValid(venueId)) {
    throw fail(400, "Invalid event center ID.");
  }
  const dates = Array.isArray(payload.dates) ? payload.dates : [];
  if (!dates.length) {
    throw fail(400, "Select at least one date or time slot.");
  }
  const cleanName = typeof payload.clientName === "string" ? payload.clientName.trim() : "";
  if (!cleanName) {
    throw fail(400, "Client name is required.");
  }
  const cleanPhone = typeof payload.clientPhone === "string" ? payload.clientPhone.trim() : "";
  const cleanEmail = assertValidOptionalEmail(payload.clientEmail);
  const totalPrice = Number(payload.totalPrice);
  const paymentStatus = payload.paymentStatus || "pending";
  const depositAmount =
    payload.depositAmount === undefined || payload.depositAmount === null || payload.depositAmount === ""
      ? 0
      : Number(payload.depositAmount);

  openingMoney({ totalPrice, depositAmount, paymentStatus });

  const requestedUnit =
    payload.bookingUnit === "hour" || payload.bookingUnit === "day"
      ? payload.bookingUnit
      : dates.some((d) => d && d.startTime)
        ? "hour"
        : null;

  return mongoose.connection.transaction(async (session) => {
    const previous = await Venue.findById(venueId).session(session).lean();
    if (!previous) throw fail(404, "Venue not found.");
    if (previous.archivedAt) throw fail(409, "Archived venues cannot accept new manual bookings.");
    await requireVenuePermission(actor, previous, ["MANAGE_CALENDAR"]);

    const unit = requestedUnit || (previous.basePrice?.unit === "hour" ? "hour" : "day");
    const venueTz = resolveVenueTimeZone(previous);
    const currency = previous.basePrice?.currency || previous.weekendPrice?.currency || "NGN";

    const bookingId =
      payload.bookingId && MANUAL_ID_RE.test(String(payload.bookingId))
        ? String(payload.bookingId)
        : `manual-${crypto.randomBytes(8).toString("hex")}`;

    const normalizedRequests = dates.map((d) => {
      if (!d || typeof d !== "object" || !d.date || Number.isNaN(new Date(d.date).getTime())) {
        throw fail(400, "Choose valid booking dates and times.");
      }
      const dateKey = dayOf(d.date, venueTz);
      if (unit === "hour") {
        const startTime = String(d.startTime || "");
        const rawEnd = String(d.endTime || "");
        const endTime = rawEnd === "00:00" ? "24:00" : rawEnd;
        if (!START_TIME_RE.test(startTime) || !END_TIME_RE.test(endTime)) {
          throw fail(400, "Choose a valid start and end time.");
        }
        const sMin = toClockMinutes(startTime, false);
        const eMin = toClockMinutes(endTime, true);
        if (sMin >= eMin) {
          throw fail(400, "End time must be after start time.");
        }
        return { date: d.date, dateKey, startTime, endTime, sMin, eMin };
      }
      return { date: d.date, dateKey, sMin: 0, eMin: 1440 };
    });

    for (let i = 0; i < normalizedRequests.length; i++) {
      for (let j = i + 1; j < normalizedRequests.length; j++) {
        const a = normalizedRequests[i];
        const b = normalizedRequests[j];
        if (a.dateKey !== b.dateKey) continue;
        if (unit === "day" || (a.sMin < b.eMin && b.sMin < a.eMin)) {
          throw fail(400, "Selected dates or time slots cannot overlap each other.");
        }
      }
    }

    const existingEntries = [
      ...(previous.availability?.unavailableDates || []),
      ...(previous.availability?.unavailableSlots || []),
    ];

    for (const existing of existingEntries) {
      if (!existing || typeof existing !== "object") continue;
      if (existing.type !== "BOOKED" && existing.type !== "MANUAL") continue;
      const eKey = extractEntryDateKey(existing, venueTz);
      if (!eKey) continue;
      const exHasTime = Boolean(existing.startTime && existing.endTime);
      const exStart = exHasTime ? toClockMinutes(existing.startTime, false) : 0;
      const exEnd = exHasTime ? toClockMinutes(existing.endTime, true) : 1440;
      for (const reqItem of normalizedRequests) {
        if (reqItem.dateKey !== eKey) continue;
        if (unit === "day" || !exHasTime || (reqItem.sMin < exEnd && exStart < reqItem.eMin)) {
          throw fail(409, "One or more selected dates or times overlap an existing booking.");
        }
      }
    }

    const candidate = cloneCandidate(previous);
    const reqByDay = new Map();
    for (const r of normalizedRequests) {
      if (!reqByDay.has(r.dateKey)) reqByDay.set(r.dateKey, []);
      reqByDay.get(r.dateKey).push([r.sMin, r.eMin]);
    }

    candidate.availability.unavailableDates = candidate.availability.unavailableDates.filter((entry) => {
      if (entry && typeof entry === "object" && (entry.type === "BOOKED" || entry.type === "MANUAL")) {
        return true;
      }
      const key = extractEntryDateKey(entry, venueTz);
      return !key || !reqByDay.has(key);
    });

    const nextSlots = [];
    for (const slot of candidate.availability.unavailableSlots) {
      if (!slot || typeof slot !== "object" || slot.type === "BOOKED" || slot.type === "MANUAL") {
        nextSlots.push(slot);
        continue;
      }
      const key = extractEntryDateKey(slot, venueTz);
      const cuts = key ? reqByDay.get(key) : null;
      if (!cuts) {
        nextSlots.push(slot);
        continue;
      }
      if (unit === "day") {
        continue;
      }
      const sMin = toClockMinutes(slot.startTime, false);
      const eMin = toClockMinutes(slot.endTime, true);
      const remaining = subtractSlotRanges(sMin, eMin, cuts);
      for (const [rStart, rEnd] of remaining) {
        nextSlots.push({
          ...slot,
          startTime: fromClockMinutes(rStart),
          endTime: fromClockMinutes(rEnd),
        });
      }
    }
    candidate.availability.unavailableSlots = nextSlots;

    const targetField = unit === "hour" ? "unavailableSlots" : "unavailableDates";
    const newEntries = normalizedRequests.map((reqItem) => ({
      date: reqItem.date,
      ...(unit === "hour" ? { startTime: reqItem.startTime, endTime: reqItem.endTime } : {}),
      type: "MANUAL",
      bookingId,
      bookingUnit: unit,
      clientName: cleanName,
      clientPhone: cleanPhone,
      clientEmail: cleanEmail,
      totalPrice,
      depositAmount: paymentStatus === "paid" ? totalPrice : paymentStatus === "partially_paid" ? depositAmount : 0,
      paymentStatus,
      currency,
    }));
    candidate.availability[targetField].push(...newEntries);

    await syncManualBookings(previous, candidate, actor, session, {
      scheduleOverrideToken: payload.scheduleOverrideToken,
      targetBookingId: bookingId,
    });

    const updated = await Venue.findOneAndUpdate(
      { _id: venueId, updatedAt: previous.updatedAt },
      { $set: { availability: candidate.availability } },
      { new: true, runValidators: true, session },
    );
    if (!updated) {
      throw fail(409, "The calendar changed while saving. Refresh and try again.");
    }
    await cancelConflictingRequests(venueId, session);
    return { venue: updated, bookingId };
  });
}

async function updateManualBooking(venueId, bookingId, payload = {}, actor) {
  if (!mongoose.Types.ObjectId.isValid(venueId)) {
    throw fail(400, "Invalid event center ID.");
  }
  if (!MANUAL_ID_RE.test(String(bookingId || ""))) {
    throw fail(400, "Invalid manual booking reference.");
  }

  return mongoose.connection.transaction(async (session) => {
    const previous = await Venue.findById(venueId).session(session).lean();
    if (!previous) throw fail(404, "Venue not found.");
    if (previous.archivedAt) throw fail(409, "Archived venues cannot be modified.");
    await requireVenuePermission(actor, previous, ["MANAGE_CALENDAR"]);

    const existingMatches = [
      ...(previous.availability?.unavailableDates || []),
      ...(previous.availability?.unavailableSlots || []),
    ].filter((e) => e && typeof e === "object" && e.type === "MANUAL" && String(e.bookingId) === String(bookingId));

    if (!existingMatches.length) {
      throw fail(404, "Manual booking not found.");
    }

    const first = existingMatches[0];
    const nextClientName =
      payload.clientName !== undefined ? String(payload.clientName || "").trim() : first.clientName;
    if (!nextClientName) {
      throw fail(400, "Client name is required.");
    }
    const nextClientPhone =
      payload.clientPhone !== undefined ? String(payload.clientPhone || "").trim() : first.clientPhone || "";
    const nextClientEmail =
      payload.clientEmail !== undefined
        ? assertValidOptionalEmail(payload.clientEmail)
        : first.clientEmail || "";
    const nextTotalPrice =
      payload.totalPrice !== undefined ? Number(payload.totalPrice) : Number(first.totalPrice);
    if (
      !Number.isFinite(nextTotalPrice) ||
      nextTotalPrice <= 0 ||
      Math.round(nextTotalPrice * 100) <= 0 ||
      !Number.isSafeInteger(Math.round(nextTotalPrice * 100))
    ) {
      throw fail(400, "Enter a positive agreed price.");
    }

    const ledger = await Operations.findById(`${venueId}:${bookingId}`).session(session).lean();
    let nextDepositAmount = first.depositAmount;
    let nextPaymentStatus = first.paymentStatus || "pending";
    if (ledger) {
      const summary = paymentSummary({ totalPrice: { amount: nextTotalPrice } }, ledger);
      const targetMinor = Math.round(nextTotalPrice * 100);
      const prevAgreedAmount = ledger.agreedPrice?.amount ?? first.totalPrice;
      if (
        !ledger.rescheduleAdjustment &&
        targetMinor < summary.paidMinor &&
        (!ledger.partialCancellationAdjustment || nextTotalPrice < prevAgreedAmount)
      ) {
        throw fail(400, "The agreed price cannot be lower than recorded payments. Record a refund first.");
      }
      const balanceMinor = Math.max(0, targetMinor - summary.paidMinor);
      nextDepositAmount = summary.paidMinor / 100;
      nextPaymentStatus = balanceMinor === 0 ? "paid" : summary.paidMinor > 0 ? "partially_paid" : "pending";
    }

    const candidate = cloneCandidate(previous);
    const applyEdit = (entry) => {
      if (
        entry &&
        typeof entry === "object" &&
        entry.type === "MANUAL" &&
        String(entry.bookingId) === String(bookingId)
      ) {
        return {
          ...entry,
          clientName: nextClientName,
          clientPhone: nextClientPhone,
          clientEmail: nextClientEmail,
          totalPrice: nextTotalPrice,
          depositAmount: nextDepositAmount,
          paymentStatus: nextPaymentStatus,
        };
      }
      return entry;
    };
    candidate.availability.unavailableDates = candidate.availability.unavailableDates.map(applyEdit);
    candidate.availability.unavailableSlots = candidate.availability.unavailableSlots.map(applyEdit);

    await syncManualBookings(previous, candidate, actor, session, {
      targetBookingId: String(bookingId),
    });

    const updated = await Venue.findOneAndUpdate(
      { _id: venueId, updatedAt: previous.updatedAt },
      { $set: { availability: candidate.availability } },
      { new: true, runValidators: true, session },
    );
    if (!updated) {
      throw fail(409, "The calendar changed while saving. Refresh and try again.");
    }
    return { venue: updated, bookingId: String(bookingId) };
  });
}

async function cancelManualBooking(venueId, bookingId, payload = {}, actor) {
  if (!mongoose.Types.ObjectId.isValid(venueId)) {
    throw fail(400, "Invalid event center ID.");
  }
  if (!MANUAL_ID_RE.test(String(bookingId || ""))) {
    throw fail(400, "Invalid manual booking reference.");
  }

  const reason = typeof payload.reason === "string" ? payload.reason.trim().slice(0, 1000) : undefined;
  const hasRevisedPrice = payload.revisedTotalPrice !== undefined && payload.revisedTotalPrice !== null;
  const revisedTotalPrice = hasRevisedPrice ? Number(payload.revisedTotalPrice) : undefined;
  if (
    hasRevisedPrice &&
    (!Number.isFinite(revisedTotalPrice) ||
      revisedTotalPrice <= 0 ||
      Math.round(revisedTotalPrice * 100) <= 0 ||
      !Number.isSafeInteger(Math.round(revisedTotalPrice * 100)))
  ) {
    throw fail(400, "Enter a positive revised price.");
  }

  return mongoose.connection.transaction(async (session) => {
    const previous = await Venue.findById(venueId).session(session).lean();
    if (!previous) throw fail(404, "Venue not found.");
    if (previous.archivedAt) throw fail(409, "Archived venues cannot be modified.");
    await requireVenuePermission(actor, previous, ["MANAGE_CALENDAR"]);

    const exists = [
      ...(previous.availability?.unavailableDates || []),
      ...(previous.availability?.unavailableSlots || []),
    ].some((e) => e && typeof e === "object" && e.type === "MANUAL" && String(e.bookingId) === String(bookingId));

    if (!exists) {
      throw fail(404, "Manual booking not found.");
    }

    const venueTz = resolveVenueTimeZone(previous);
    const keptSessions = Array.isArray(payload.keptSessions) && payload.keptSessions.length > 0
      ? payload.keptSessions
      : null;

    const candidate = cloneCandidate(previous);
    candidate.availability.unavailableDates = candidate.availability.unavailableDates.filter((d) => {
      if (!d || typeof d !== "object" || String(d.bookingId) !== String(bookingId)) return true;
      if (!keptSessions) return false;
      return entryMatchesSlotSession(d, keptSessions, venueTz);
    });
    candidate.availability.unavailableSlots = candidate.availability.unavailableSlots.flatMap((s) => {
      if (!s || typeof s !== "object" || String(s.bookingId) !== String(bookingId)) return [s];
      if (!keptSessions) return [];
      return intersectSlotWithKeptSessions(s, keptSessions, venueTz);
    });

    const spanForEntry = (entry) => {
      if (entry?.startTime && entry?.endTime) {
        return Math.max(0, toClockMinutes(entry.endTime, true) - toClockMinutes(entry.startTime, false));
      }
      return entry?.startTime ? 60 : 1440;
    };
    const countBookingTotals = (avail) => {
      const list = [
        ...(avail?.unavailableDates || []),
        ...(avail?.unavailableSlots || []),
      ].filter((e) => e && typeof e === "object" && String(e.bookingId) === String(bookingId));
      return {
        count: list.length,
        minutes: list.reduce((sum, e) => sum + spanForEntry(e), 0),
      };
    };
    const beforeTotals = countBookingTotals(previous.availability);
    const afterTotals = countBookingTotals(candidate.availability);
    if (beforeTotals.count === afterTotals.count && beforeTotals.minutes === afterTotals.minutes) {
      throw fail(400, "Select at least one session to cancel.");
    }

    if (hasRevisedPrice) {
      const applyPrice = (entry) =>
        entry && typeof entry === "object" && String(entry.bookingId) === String(bookingId)
          ? { ...entry, totalPrice: revisedTotalPrice }
          : entry;
      candidate.availability.unavailableDates = candidate.availability.unavailableDates.map(applyPrice);
      candidate.availability.unavailableSlots = candidate.availability.unavailableSlots.map(applyPrice);
    }

    const hasRemainingKept =
      candidate.availability.unavailableDates.some(
        (d) => d && typeof d === "object" && String(d.bookingId) === String(bookingId),
      ) ||
      candidate.availability.unavailableSlots.some(
        (s) => s && typeof s === "object" && String(s.bookingId) === String(bookingId),
      );

    await syncManualBookings(previous, candidate, actor, session, {
      reason,
      targetBookingId: String(bookingId),
    });

    const updated = await Venue.findOneAndUpdate(
      { _id: venueId, updatedAt: previous.updatedAt },
      { $set: { availability: candidate.availability } },
      { new: true, runValidators: true, session },
    );
    if (!updated) {
      throw fail(409, "The calendar changed while saving. Refresh and try again.");
    }
    await cancelConflictingRequests(venueId, session);
    return {
      venue: updated,
      bookingId: String(bookingId),
      status: hasRemainingKept ? "PARTIALLY_CANCELLED" : "CANCELLED",
    };
  });
}

module.exports = {
  createManualBooking,
  updateManualBooking,
  cancelManualBooking,
  intersectSlotWithKeptSessions,
  subtractSlotRanges,
};
