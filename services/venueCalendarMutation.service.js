const mongoose = require("mongoose");
const Venue = require("../models/client/eventCenter.schema");
const Operations = require("../models/client/bookingOperations.schema");
const History = require("../models/client/bookingHistory.schema");
const { hasVenuePermission, fail } = require("./venueAccess.service");
const { bookingSessions, dayOf } = require("./bookingAttendance.service");
const { assertVenueSchedule, lastBookableDay } = require("./venueBookingRules.service");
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
const datesOf = (rows, unit) => bookingSessions({ selectedDates: rows, bookingUnit: unit }).map(s => ({ date: s.date, ...(unit === "hour" ? { startTime: s.startTime, endTime: s.endTime } : {}) }));
function validateManualSchedule(venue, rows, unit, id, now = new Date(), organiserOverride = false) {
  const dates = datesOf(rows, unit);
  if (!dates.length || rows.some(row => !bookingSessions({ selectedDates: [row], bookingUnit: unit }).length)) throw fail(400, "Choose valid booking dates and times.");
  assertVenueSchedule(organiserOverride ? { ...venue, availability: { ...venue.availability, preparationTime: 0 } } : venue, dates, unit, { bookingId: id, now, checkTiming: !organiserOverride });
  let duration = 0;
  for (const s of bookingSessions({ selectedDates: dates, bookingUnit: unit })) {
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
async function validateManualBookingWindow(dates) {
  const settings = await require("./eventCenterSettings.service").getEventCenterSettings();
  const horizon = settings.booking.maximumBookingDate || lastBookableDay(dayOf(new Date()), settings.booking.maximumBookingWindowMonths || 12);
  if (dates.some(d => dayOf(d.date) > horizon)) throw fail(400, "Dates exceed the platform booking window.");
}
function openingMoney(entry) {
  const total = entry.totalPrice, deposit = entry.depositAmount || 0;
  if (!Number.isFinite(total) || total <= 0 || !Number.isSafeInteger(Math.round(total * 100)) || !Number.isFinite(deposit) || deposit < 0 || deposit > total) throw fail(400, "Enter a positive agreed price and a deposit between zero and that price.");
  if (!["pending", "partially_paid", "paid"].includes(entry.paymentStatus || "pending")) throw fail(400, "Invalid payment status.");
  if (entry.paymentStatus === "pending" && deposit !== 0) throw fail(400, "An unpaid booking cannot include a deposit.");
  if (entry.paymentStatus === "partially_paid" && (deposit <= 0 || deposit >= total)) throw fail(400, "A partial payment must be greater than zero and below the agreed price.");
  return Math.round((entry.paymentStatus === "paid" ? total : deposit) * 100);
}
async function syncManualBookings(previous, candidate, actor, session, options = {}) {
  const oldGroups = groups(previous), nextGroups = groups(candidate);
  const changes = [], acceptedWarnings = [];
  for (const [id, rows] of nextGroups) {
    const oldRows = oldGroups.get(id);
    const unit = (oldRows || rows)[0].bookingUnit || ((oldRows || rows).some(r => r.startTime) ? "hour" : previous.basePrice?.unit || "day");
    const dates = datesOf(rows, unit);
    if (oldRows && JSON.stringify(dates) === JSON.stringify(datesOf(oldRows, unit))) continue;
    validateManualSchedule(candidate, rows, unit, id, new Date(), true);
    const warnings = await require("./organiserScheduleWarnings.service").getWarnings(candidate, dates, unit, { bookingId: id });
    changes.push({ bookingId: id, rows });
    acceptedWarnings.push(...warnings.map(w => ({ ...w, bookingId: id })));
  }
  if (!options.rescheduleReview) require("./organiserScheduleWarnings.service").requireAcceptance(previous, changes, acceptedWarnings, options.scheduleOverrideToken);
  const canFinance = await hasVenuePermission(actor, previous, ["VIEW_FINANCES"]);
  for (const id of new Set([...oldGroups.keys(), ...nextGroups.keys()])) {
    const rescheduleReview = options.rescheduleReview?.bookingId === id ? options.rescheduleReview : null;
    const oldRows = oldGroups.get(id), rows = nextGroups.get(id), first = (rows || oldRows)[0];
    let record = await Operations.findById(`${previous._id}:${id}`).session(session).lean();
    if (!oldRows && record) throw fail(409, "This booking reference already exists. Refresh and create a new booking.");
    const created = await History.findOne({ eventCenter: previous._id, bookingId: id, action: "CREATED", bookingType: "MANUAL" }).session(session).lean();
    const snapshot = record?.bookingSnapshot;
    const unit = snapshot?.bookingUnit || created?.bookingUnit || ((oldRows || rows).some(e => e.startTime) ? "hour" : previous.basePrice?.unit === "hour" ? "hour" : "day");
    const currency = snapshot?.totalPrice?.currency || created?.totalPrice?.currency || previous.basePrice?.currency || "NGN";
    const oldDates = oldRows ? datesOf(oldRows, unit) : [];
    const dates = rows ? datesOf(rows, unit) : oldDates;
    const moved = Boolean(oldRows && rows && JSON.stringify(dates) !== JSON.stringify(oldDates));
    const oldSet = new Set(oldDates.map(d => JSON.stringify(d)));
    const newSet = new Set(dates.map(d => JSON.stringify(d)));
    const removedDates = oldDates.filter(d => !newSet.has(JSON.stringify(d)));
    const addedDates = dates.filter(d => !oldSet.has(JSON.stringify(d)));
    const cancellingRemainingFutureOnly = Boolean(
      oldRows &&
      rows &&
      removedDates.length > 0 &&
      addedDates.length === 0 &&
      bookingSessions({ selectedDates: removedDates, bookingUnit: unit }).every(
        s => new Date(s.startsAt) > new Date(),
      ),
    );
    if (moved && !rescheduleReview && !cancellingRemainingFutureOnly) throw fail(409, "Use Reschedule to review the new dates and price before moving a booking.");
    if (moved && !cancellingRemainingFutureOnly && require("./venueRescheduleFinance.service").duration(oldDates, unit) !== require("./venueRescheduleFinance.service").duration(dates, unit)) throw fail(409, "Rescheduling must keep the original number of days or hours.");
    if (oldRows && (!rows || (moved && !cancellingRemainingFutureOnly)) && bookingSessions({ selectedDates: oldDates, bookingUnit: unit }).some(s => new Date(s.startsAt) <= new Date())) throw fail(409, "Started bookings cannot be cancelled or rescheduled. Use attendance and handover to complete them.");
    const opening = record?.openingPaidMinor ?? openingMoney((oldRows || rows)[0]);
    if (rows) {
      const incomingPaid = (rescheduleReview || record?.rescheduleAdjustment) ? Math.round(first.depositAmount * 100) : openingMoney(first);
      for (const row of rows) if (row.totalPrice !== first.totalPrice || ((rescheduleReview || record?.rescheduleAdjustment) ? Math.round(row.depositAmount * 100) : openingMoney(row)) !== incomingPaid || row.clientName !== first.clientName || (row.clientEmail || "") !== (first.clientEmail || "") || (row.clientPhone || "") !== (first.clientPhone || "")) throw fail(400, "All dates of a booking must use the same guest and financial details.");
      const expectedPaid = record ? require("./bookingOperations.service").paymentSummary({ totalPrice: { amount: first.totalPrice } }, record).paidMinor : opening;
      if ((!oldRows && incomingPaid > 0 || oldRows && incomingPaid !== expectedPaid) && !canFinance) throw fail(403, "Finance access is required to record collections.");
      if (oldRows && incomingPaid !== expectedPaid) throw fail(409, "Record payments and refunds in booking payments, not by editing the calendar.");
      if (record?.rescheduleAdjustment && !rescheduleReview && first.totalPrice !== oldRows?.[0]?.totalPrice) throw fail(409, "Use the reschedule price review to change this booking price.");
      if (oldRows && first.totalPrice !== oldRows[0].totalPrice && !canFinance) throw fail(403, "Finance access is required to change the agreed price.");
      if (!rescheduleReview && !record?.rescheduleAdjustment && Math.round(first.totalPrice * 100) < expectedPaid) throw fail(400, "The agreed price cannot be below recorded collections.");
      if (!oldRows || moved) {
        validateManualSchedule(candidate, rows, unit, id, new Date(), true);

      }
      for (const row of rows) { row.bookingUnit = unit; row.currency = currency; }
    }
    const bookingSnapshot = { ...(snapshot || {}), bookingUnit: unit, dates,
      guestName: first.clientName, guestDetails: { fullName: first.clientName, email: first.clientEmail || "", phoneNumber: first.clientPhone || "" },
      totalPrice: { amount: first.totalPrice, currency }, cancellationPolicy: snapshot?.cancellationPolicy || previous.cancellationPolicy || {},
      createdAt: snapshot?.createdAt || created?.createdAt || new Date() };
    await Operations.updateOne({ _id: `${previous._id}:${id}` }, { $set: { bookingSnapshot }, $setOnInsert: {
      eventCenter: previous._id, bookingId: id, openingPaidMinor: opening, revision: 0, payments: [], handovers: [], audit: [],
    } }, { upsert: true, session });
    if (!oldRows && rows) await require("./manualBookingEmail.service").queueBookingCode({
      venue: previous, bookingId: id, email: first.clientEmail, name: first.clientName,
    }, session);
    const changed = oldRows && rows && (first.totalPrice !== oldRows[0].totalPrice || first.clientName !== oldRows[0].clientName || first.clientEmail !== oldRows[0].clientEmail || first.clientPhone !== oldRows[0].clientPhone);
    const action = !rows ? "CANCELLED" : !oldRows ? "CREATED" : moved ? "RESCHEDULED" : changed ? "UPDATED" : null;
    if (action) {
      const { resolveActorContext } = require("./recordAudit.service");
      const actorCtx = await resolveActorContext({
        actorId: actor,
        listing: previous,
        listingType: "EventCenter",
        listingId: previous._id,
        session,
      });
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
      const [history] = await History.create([{ eventCenter: previous._id, bookingId: id, bookingType: "MANUAL", bookingUnit: unit,
        action, performedBy: actor, actorRole: actorCtx.actorRole, actorSnapshot: actorCtx.actorSnapshot,
        dates, previousDates: moved ? oldDates : [], guestName: first.clientName, guestDetails: bookingSnapshot.guestDetails,
        scheduleWarnings: acceptedWarnings.filter(w => w.bookingId === id), reason: options.reason, totalPrice: bookingSnapshot.totalPrice, previousPrice: oldRows ? { amount: oldRows[0].totalPrice, currency } : undefined,
        ...(rescheduleReview ? { priceDifferenceMinor: rescheduleReview.priceDifferenceMinor, balanceMinor: rescheduleReview.balanceMinor, refundMinor: rescheduleReview.refundMinor, reason: options.reason || "Organiser approved rescheduling with direct settlement" } : {}) }], { session });
      const hostRecipients = [...new Set([previous.createdBy, ...(previous.coOrganisers || [])].filter(Boolean).map(String))];
      const recipients = [...new Set([...hostRecipients, ...(record?.customerId ? [String(record.customerId)] : [])])];
      const guestLabel = first.clientName ? ` for ${first.clientName}` : "";
      await require("./eventCenterRefundNotifications.service").queueNotices(recipients.map(recipient => {
        const isHost = hostRecipients.includes(recipient);
        return {
          key: `manual:${history._id}:${recipient}`,
          recipient,
          type: "SYSTEM",
          title: "Venue booking " + action.toLowerCase(),
          message: `${previous.venueName || "Venue"}: manual booking${guestLabel} was ${action.toLowerCase()}.`,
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
    const activeBookings = await findActiveUpcomingVenueBookings(id, session);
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
    if (patch.availability || patch.basePrice) {
      candidate.availability = { ...previous.availability, ...(patch.availability || {}) };
      await syncManualBookings(previous, candidate, actor, session, options);
      patch = { ...patch, availability: candidate.availability };
    }
    const updated = await Venue.findOneAndUpdate({ _id: id, updatedAt: previous.updatedAt }, { $set: patch }, { new: true, runValidators: true, session });
    if (!updated) throw fail(409, "The venue changed or requires moderator approval.");
    if (patch.availability) await require("./venueRescheduleConflict.service").cancelConflictingRequests(id, session);

    const { recordVenueActivity } = require("./recordAudit.service");
    const blockedKeys = (v) =>
      fields
        .flatMap((f) => v?.availability?.[f] || [])
        .filter((e) => e && e.type !== "BOOKED" && e.type !== "MANUAL")
        .map((e) => `${dayOf(e.date)}${e.startTime ? `:${e.startTime}-${e.endTime}` : ""}`)
        .sort();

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
        previous.weekendPrice?.amount !== updated.weekendPrice?.amount)
    ) {
      await recordVenueActivity({
        eventCenter: updated._id,
        venueDoc: updated,
        action: "VENUE_PRICE_UPDATED",
        actorId: actor,
        amountMinor:
          updated.basePrice?.amount != null ? Math.round(Number(updated.basePrice.amount) * 100) : null,
        currency: updated.basePrice?.currency || "NGN",
        summary: `Updated venue pricing on "${updated.venueName}"`,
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
