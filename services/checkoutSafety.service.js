const mongoose = require("mongoose");
const EventBooking = require("../models/client/eventBooking.schema");
const VenueBooking = require("../models/client/eventCenterBooking.schema");
const Venue = require("../models/client/eventCenter.schema");
const Ticket = require("../models/client/eventTicketType.schema");
const UserTicket = require("../models/client/userEventTicket.schema");
const Event = require("../models/client/event.schema");
const { generateTicketNumber, generateQRPayload } = require("../utils/qr");

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const currencyForCheckout = (value) => {
  const currency = String(value || "NGN").toUpperCase();
  let enabled = ["NGN"];
  try {
    enabled = require("./financeSettings.service").getSupportedPaystackCurrencies();
  } catch {
    enabled = (process.env.PAYSTACK_SUPPORTED_CURRENCIES || "NGN")
      .split(",")
      .map((s) => s.trim().toUpperCase());
  }
  if (!["NGN", "USD", "GHS", "ZAR", "KES"].includes(currency) || !enabled.includes(currency)) {
    throw fail(`Online payment in ${currency} is not enabled. Please contact the organiser.`);
  }
  return currency;
};
const dayKey = value => {
  if (!value || !Number.isFinite(new Date(value).getTime())) throw fail("Invalid booking date");
  const text = typeof value === "string" ? value : new Date(value).toISOString();
  const key = text.slice(0, 10);
  const parsed = new Date(`${key}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0,10) !== key) throw fail("Invalid booking date");
  return key;
};
const minutes = (value, end = false) => {
  if (end && (value === "24:00" || value === "00:00")) return 1440;
  if (typeof value !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) throw fail("Invalid booking time");
  const [h,m] = value.split(":").map(Number);
  return h * 60 + m;
};
const venueQuote = (venue, input, { organiserOverride = false, manualBooking = false } = {}) => {
  const base = venue.pricing?.basePrice || venue.basePrice;
  const unit = base?.unit || "day";
  if (!["day", "hour"].includes(input.bookingUnit) || (!manualBooking && input.bookingUnit !== unit)) throw fail("Booking unit does not match the venue price");
  const bookingUnit = manualBooking ? input.bookingUnit : unit;
  if (!Array.isArray(input.selectedDates) || !input.selectedDates.length || input.selectedDates.length > 1096) throw fail("Select valid booking dates");
  const currency = manualBooking
    ? String(input.totalPrice?.currency || base?.currency || "NGN").toUpperCase()
    : currencyForCheckout(base?.currency);
  if (!manualBooking && input.totalPrice?.currency && input.totalPrice.currency !== currency) throw fail("Booking currency does not match the venue");
  const seen = new Set();
  const seenDayRanges = new Map();
  let subtotalCents = 0, duration = 0;
  const venueTz = require("./locationTimeZone").resolveVenueTimeZone(venue);
  const todayKey = require("./bookingAttendance.service").dayOf(new Date(), venueTz);
  const fallbackPerUnit = manualBooking && organiserOverride && input.keepOriginalPrice && Number(input.totalPrice?.amount) > 0
    ? Number(input.totalPrice.amount) / Math.max(1, bookingUnit === "hour"
      ? input.selectedDates.reduce((s, r) => s + Math.max(1, (minutes(r.endTime, true) - minutes(r.startTime)) / 60), 0)
      : input.selectedDates.length)
    : null;
  const dates = input.selectedDates.map(slot => {
    const date = dayKey(slot?.date);
    if (date < todayKey) throw fail("Cannot book a past date");
    if (bookingUnit !== "hour" || !manualBooking) {
      if (seen.has(date)) throw fail("Duplicate booking dates are not allowed");
      seen.add(date);
    }
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    const weekend = venue.pricing?.weekendPrice || venue.weekendPrice;
    const hasWeekend = venue.weekendPricingEnabled !== false && Number(weekend?.amount) > 0;
    const customPrices = venue.availability?.customPrices || venue.pricing?.customPrices || [];
    const defaultDayAmount = Number([0,6].includes(weekday) && hasWeekend ? weekend.amount : base?.amount);
    const dayOverride = customPrices.find(p => typeof p.date === "string" && !p.date.includes("T") && dayKey(p.date) === date) ||
      (bookingUnit === "day" ? customPrices.find(p => dayKey(p.date) === date) : null);
    const rawAmount = Number(dayOverride?.amount ?? dayOverride?.price ?? defaultDayAmount);
    const amount = Number.isFinite(rawAmount) && rawAmount > 0 ? rawAmount : (fallbackPerUnit ?? rawAmount);
    if (!Number.isFinite(amount) || amount <= 0) throw fail("Venue price must be a positive amount");
    let units = 1;
    if (bookingUnit === "hour") {
      const start = minutes(slot.startTime), end = minutes(slot.endTime, true);
      if (end <= start || (!manualBooking && (start % 60 || end % 60))) throw fail("Select whole-hour slots with an end after the start");
      if (manualBooking) {
        const ranges = seenDayRanges.get(date) || [];
        if (ranges.some(([rs, re]) => start < re && end > rs)) throw fail("Selected time slots overlap on the same date");
        ranges.push([start, end]);
        seenDayRanges.set(date, ranges);
      }
      const open = minutes(venue.availability?.operationalHours?.open || "00:00");
      const close = minutes(venue.availability?.operationalHours?.close || "24:00", true);
      if (!organiserOverride && (start < open || end > close)) throw fail("Selected time is outside venue operating hours");
      units = (end - start) / 60;
      const required = require("./venuePricingRules.service").minimumDuration(venue, date);
      if (!organiserOverride && units < required) throw fail("Select at least " + required + " hours on " + date + ".");
      const startHour = Math.floor(start / 60), endHour = Math.ceil(end / 60);
      for (let h = startHour; h < endHour; h++) {
        const hourOverride = customPrices.find(p => {
          if (dayKey(p.date) !== date) return false;
          const raw = typeof p.date === "string" ? p.date : new Date(p.date).toISOString();
          if (raw.includes("T")) {
            const m = raw.match(/T(\d{2}):/);
            const parsedHour = m ? Number(m[1]) : new Date(p.date).getUTCHours();
            return parsedHour === h;
          }
          return false;
        });
        const rawHourAmount = Number(hourOverride?.amount ?? hourOverride?.price ?? amount);
        const hourAmount = Number.isFinite(rawHourAmount) && rawHourAmount > 0 ? rawHourAmount : (fallbackPerUnit ?? rawHourAmount);
        if (!Number.isFinite(hourAmount) || hourAmount <= 0) throw fail("Venue price must be a positive amount");
        const overlapFraction = (Math.min(end, (h + 1) * 60) - Math.max(start, h * 60)) / 60;
        subtotalCents += Math.round(hourAmount * overlapFraction * 100);
      }
    } else {
      subtotalCents += Math.round(amount * 100) * units;
    }
    duration += units;
    return {date, ...(bookingUnit === "hour" ? {startTime:slot.startTime, endTime:minutes(slot.endTime,true) === 1440 ? "24:00" : slot.endTime} : {})};
  }).sort((a,b)=>a.date.localeCompare(b.date) || (a.startTime || "").localeCompare(b.startTime || ""));
  require("./venueBookingRules.service").assertVenueSchedule(organiserOverride ? { ...venue, availability: { ...venue.availability, preparationTime: 0 } } : venue, dates, bookingUnit, { checkTiming: !organiserOverride });
  const min = venue.availability?.minDuration || 1, max = venue.availability?.maxDuration || 365;
  if (!organiserOverride && (duration < min || duration > max)) throw fail(`Booking duration must be between ${min} and ${max} ${bookingUnit}s`);
  return {subtotalAmount:subtotalCents/100, currency, duration, selectedDates:dates};
};

async function reserveEventBooking(data) {
  return mongoose.connection.transaction(async session => {
    if (data.checkoutKey) {
      const existing = await EventBooking.findOne({ buyer: data.buyer, checkoutKey: data.checkoutKey }).session(session);
      if (existing) {
        if (existing.checkoutFingerprint !== data.checkoutFingerprint) throw fail("Checkout attempt does not match this order.", 409);
        return existing;
      }
    }
    // Re-check sale eligibility inside the reservation transaction. The earlier
    // controller check is not sufficient if an organiser cancels concurrently.
    // This is a write, not merely a read: it creates a transaction conflict
    // with a simultaneous cancellation, so a late sale cannot commit after it.
    const event = await Event.findOneAndUpdate(
      { _id: data.eventId, status: "LISTED" },
      { $inc: { saleVersion: 1 } },
      { new: true, session },
    ).select("_id schedule occurrence capacity");
    if (!event) throw fail("This event is not accepting new bookings.", 409);
    const end = require("./eventEntry.service").eventEnd(event);
    if (end != null && end <= Date.now()) throw fail("This event has ended and is not accepting bookings.", 409);
    await require("./eventCapacity.service").assertEventCapacity(event, data.items.reduce((sum, item) => sum + item.quantity, 0), session);
    const { quotedTicketVersions = [], ...bookingData } = data;
    for (const item of data.items) {
      const quote = quotedTicketVersions.find(version => version.ticketId === String(item.ticketId));
      const updated = await Ticket.findOneAndUpdate({_id:item.ticketId, eventId: data.eventId, ...(quote?.updatedAt ? { updatedAt: quote.updatedAt } : {}),
        $expr:{$gte:[{$subtract:["$totalQuantity",{$ifNull:["$soldQuantity",0]}]}, item.quantity]}},
        {$inc:{soldQuantity:item.quantity}}, {new:true, session});
      if (updated && ((updated.salesStartAt && new Date(updated.salesStartAt).getTime() > Date.now()) ||
          (updated.salesEndAt && new Date(updated.salesEndAt).getTime() <= Date.now())))
        throw fail("Ticket sales are closed. Refresh and try again.", 409);
      if (!updated) throw fail(`Ticket availability or pricing changed for ${item.name}. Refresh and try again.`,409);
    }
    let reservationExpiryMinutes = 30;
    try {
      let configured = null;
      if (mongoose.connection.readyState === 1) {
        const EventSettings = require("../models/management/eventSettings.schema");
        const eventSettingsDoc = await EventSettings.findOne({
          key: "event_settings",
        })
          .select("ticketing.reservationExpiryMinutes")
          .lean();
        configured = eventSettingsDoc?.ticketing?.reservationExpiryMinutes;
      }
      if (!Number.isFinite(Number(configured))) {
        configured =
          require("./financeSettings.service").getCachedPaystackSettings()
            ?.checkout?.reservationExpiryMinutes;
      }
      if (Number.isFinite(Number(configured)) && Number(configured) >= 10) {
        reservationExpiryMinutes = Math.min(120, Math.round(Number(configured)));
      }
    } catch {
      reservationExpiryMinutes = 30;
    }
    const booking = new EventBooking({
      ...bookingData,
      occurrence: event.occurrence || 0,
      reservationExpiresAt:
        data.paymentStatus === "PENDING"
          ? new Date(Date.now() + reservationExpiryMinutes * 60 * 1000)
          : undefined,
      inventoryReserved: true,
    });
    await booking.save({session});
    if (booking.paymentStatus === "COMPLETED") {
      const {createTicketsForBooking}=require("../controllers/client/userEventTicket.controller");
      await createTicketsForBooking(booking,session);
      await require("./eventPurchaseNotices.service").queueEventPurchase(booking, session);
    }
    return booking;
  });
}

function validatePayment(booking, transaction, kind, buyerId) {
  if (!booking) throw fail("No server-created booking exists for this payment",404);
  if (buyerId && String(booking.buyer) !== String(buyerId)) throw fail("This payment belongs to another user",403);
  if (transaction.status !== "success") throw fail("Payment has not been completed",409);
  const amount = kind === "EVENT_TICKET" ? booking.totalAmount : Math.round(booking.totalPrice.amount*100);
  const currency = kind === "EVENT_TICKET" ? booking.currency : booking.totalPrice.currency;
  if (!Number.isSafeInteger(Number(transaction.amount)) || Number(transaction.amount) !== amount || transaction.currency !== currency) throw fail("Payment amount or currency does not match the saved booking");
  if (transaction.reference !== booking.paymentReference) throw fail("Payment reference mismatch");
}

// Booking, inventory and generated tickets commit together. Concurrent webhook/client
// retries are serialized by MongoDB's transaction conflict retry.
async function completePayment(reference, transaction, {buyerId, kind} = {}) {
  const rawGatewayFee = Number(transaction?.fees);
  const gatewayFeeMinor =
    Number.isFinite(rawGatewayFee) && rawGatewayFee >= 0 ? Math.round(rawGatewayFee) : null;
  const paymentChannel =
    typeof transaction?.channel === "string" && transaction.channel.trim()
      ? transaction.channel.trim().toLowerCase()
      : null;
  return mongoose.connection.transaction(async session => {
    let booking = kind !== "EVENT_CENTER" ? await EventBooking.findOne({paymentReference:reference}).session(session) : null;
    let type = booking ? "EVENT_TICKET" : "EVENT_CENTER";
    if (!booking && kind !== "EVENT_TICKET") booking = await VenueBooking.findOne({paymentReference:reference}).session(session);
    validatePayment(booking, transaction, type, buyerId);
    if (["REFUNDED","FAILED_REFUND"].includes(booking.paymentStatus)) throw fail("Booking has already been reversed",409);
    if (type === "EVENT_TICKET") {
      // Serialize payment completion with cancellation on the event document.
      const event = await Event.findOneAndUpdate({ _id: booking.eventId },
        { $inc: { saleVersion: 1 } }, { new: true, session });
      const end = require("./eventEntry.service").eventEnd(event);
      if (event && (event.occurrence || 0) !== (booking.occurrence || 0)) {
        if (booking.paymentStatus !== "COMPLETED") {
          booking.paymentStatus = "COMPLETED"; booking.status = "CANCELLED"; booking.paymentResolutionRequired = true;
          if (gatewayFeeMinor !== null) booking.gatewayFeeMinor = gatewayFeeMinor;
          if (paymentChannel) booking.paymentChannel = paymentChannel;
          booking.reservationExpiresAt = undefined; await booking.save({ session });
        }
        return { booking, type, conflict: true, changed: false };
      }
      if (event && event.status !== "CANCELLED" && (event.status === "COMPLETED" || (end != null && end <= Date.now())) && booking.paymentStatus !== "COMPLETED") {
        booking.paymentStatus = "COMPLETED"; booking.status = "CANCELLED"; booking.paymentResolutionRequired = true;
        if (gatewayFeeMinor !== null) booking.gatewayFeeMinor = gatewayFeeMinor;
        if (paymentChannel) booking.paymentChannel = paymentChannel;
        booking.reservationExpiresAt = undefined; await booking.save({ session });
        return { booking, type, conflict: true, changed: true };
      }
      if (!event || event.status === "CANCELLED") {
        const changed = booking.paymentStatus !== "COMPLETED";
        // Cancellation already decided eligibility for issued, paid tickets.
        // A provider/client replay must not add obligations for used or voided tickets.
        if (!changed) return { booking, type, conflict: true, changed: false };
        booking.paymentStatus = "COMPLETED";
        booking.status = "CANCELLED";
        booking.paymentResolutionRequired = true;
        if (gatewayFeeMinor !== null) booking.gatewayFeeMinor = gatewayFeeMinor;
        if (paymentChannel) booking.paymentChannel = paymentChannel;
        booking.reservationExpiresAt = undefined;
        await booking.save({ session });
        if (event && booking.totalAmount > 0) {
          const { queueNotices, cancellationNotices } = require("./refundNotifications.service");
          let tickets = await UserTicket.find({ bookingId: booking._id }).session(session);
          if (!tickets.length) {
            await require("../controllers/client/userEventTicket.controller").createTicketsForBooking(booking, session);
            if (booking.settlementModel !== "ESCROW") {
              await UserTicket.updateMany({ bookingId: booking._id }, { $set: { status: "CANCELLED", invalidatedReason: "EVENT_CANCELLED", invalidatedAt: new Date() } }, { session });
            }
            tickets = await UserTicket.find({ bookingId: booking._id }).session(session);
          }

          if (booking.settlementModel === "ESCROW") {
            const rawTickets = tickets.map(t => (typeof t.toObject === "function" ? t.toObject() : t));
            const { stageEscrowEventRefunds } = require("./eventEscrowRefund.service");
            const staged = await stageEscrowEventRefunds({ event, bookings: [booking], tickets: rawTickets, session });
            await UserTicket.updateMany(
              { bookingId: booking._id, status: "UNREDEEMED", refundHold: { $ne: true } },
              { $set: { status: "CANCELLED", invalidatedReason: "EVENT_CANCELLED", invalidatedAt: new Date() } },
              { session },
            );
            if (staged.fallbackManualBookings.length > 0) {
              const Refund = require("../models/client/eventRefund.schema");
              if (await Refund.exists({ eventId: event._id, bookingId: booking._id, ticketId: null }).session(session)) {
                throw fail("Existing cancellation refund needs migration or manual review before this payment can be reconciled.", 409);
              }
              const { allocateTicketRefunds } = require("./ticketRefundAllocation.service");
              const allocations = allocateTicketRefunds(booking, tickets, event, event.lifecycle?.refundDueAt || new Date(Date.now() + 7 * 86400000));
              for (const allocation of allocations) await Refund.updateOne({ ticketId: allocation.ticketId }, { $setOnInsert: allocation }, { upsert: true, runValidators: true, session });
              const recipientIds = [...new Set(allocations.map(a => String(a.buyer)).filter(Boolean))];
              await queueNotices([...cancellationNotices(event, recipientIds.length ? recipientIds : [booking.buyer]), {
                key: `cancelled-payment:${booking._id}`, recipient: event.createdBy, sender: booking.buyer,
                type: "SYSTEM", title: "Payment received for a cancelled event",
                message: "A paid booking requires a cancellation refund. Review the buyer refund details.",
                data: { eventId: String(event._id), screen: "OrganiserRefunds" },
              }], session);
            } else {
              const recipients = [...new Set([booking.recipientUser || booking.buyer].filter(Boolean).map(String))];
              await queueNotices(cancellationNotices(event, recipients), session);
            }
          } else {
            const Refund = require("../models/client/eventRefund.schema");
            if (await Refund.exists({ eventId: event._id, bookingId: booking._id, ticketId: null }).session(session)) {
              throw fail("Existing cancellation refund needs migration or manual review before this payment can be reconciled.", 409);
            }
            const { allocateTicketRefunds } = require("./ticketRefundAllocation.service");
            const allocations = allocateTicketRefunds(booking, tickets, event, event.lifecycle?.refundDueAt || new Date(Date.now() + 7 * 86400000));
            for (const allocation of allocations) await Refund.updateOne({ ticketId: allocation.ticketId }, { $setOnInsert: allocation }, { upsert: true, runValidators: true, session });
            const recipientIds = [...new Set(allocations.map(a => String(a.buyer)).filter(Boolean))];
            await queueNotices([...cancellationNotices(event, recipientIds.length ? recipientIds : [booking.buyer]), {
              key: `cancelled-payment:${booking._id}`, recipient: event.createdBy, sender: booking.buyer,
              type: "SYSTEM", title: "Payment received for a cancelled event",
              message: "A paid booking requires a cancellation refund. Review the buyer refund details.",
              data: { eventId: String(event._id), screen: "OrganiserRefunds" },
            }], session);
          }
        }
        return { booking, type, conflict: true, changed };
      }
    }
    if (type === "EVENT_CENTER" && booking.status === "CANCELLED" && !booking.refund?.state && booking.cancellation?.refundMode !== "DIRECT") {
      booking.paymentStatus = "COMPLETED";
      booking.paymentResolutionRequired = true;
      if (gatewayFeeMinor !== null) booking.gatewayFeeMinor = gatewayFeeMinor;
      if (paymentChannel) booking.paymentChannel = paymentChannel;
      if (!booking.checkoutSubaccount) {
        booking.refund = { state: "PENDING_APPROVAL", requestedAt: new Date(), amountMinor: Math.round(booking.totalPrice.amount * 100) };
      }
      await booking.save({ session });
    }
    if (booking.status === "CANCELLED" || booking.paymentResolutionRequired) {
      if (booking.paymentStatus !== "COMPLETED") {
        booking.paymentStatus = "COMPLETED";
        booking.paymentResolutionRequired = true;
        if (gatewayFeeMinor !== null) booking.gatewayFeeMinor = gatewayFeeMinor;
        if (paymentChannel) booking.paymentChannel = paymentChannel;
        await booking.save({session});
      }
      return {booking,type,conflict:true,changed:false};
    }
    const changed = booking.paymentStatus !== "COMPLETED";
    if (type === "EVENT_CENTER" && changed) {
      const venue = await Venue.findById(booking.eventCenter).session(session);
      const availability = venue?.availability;
      const dates = booking.selectedDates;
      let preparationConflict = false;
      if (venue) {
        try { require("./venueBookingRules.service").assertVenueSchedule(venue, dates, booking.bookingUnit, { bookingId: booking._id, checkTiming: false }); }
        catch { preparationConflict = true; }
      }
      const reviewStart = booking.bookingMode === "REVIEW" ? require("./venueReviewPolicy.service").firstBookingStart(booking) : null;
      const sessions = require("./bookingAttendance.service").bookingSessions(booking);
      const paidAt = new Date(transaction.paid_at || Date.now());
      const expiredCheckout = booking.reservationExpiresAt && paidAt > booking.reservationExpiresAt;
      const ended = !sessions.length || sessions.some(s => new Date(s.endsAt) <= new Date());
      const paidAfterStart = booking.bookingUnit === "hour" && sessions.some(s => paidAt >= new Date(s.startsAt));
      const reviewExpired = expiredCheckout || ended || paidAfterStart || (booking.bookingMode === "REVIEW" && (!reviewStart || reviewStart <= new Date()));
      const conflict = !venue || venue.status !== "LISTED" || preparationConflict || reviewExpired || dates.some(slot => {
        const date = dayKey(slot.date);
        const dayBlocked = (availability?.unavailableDates || []).filter(d => !d.holdId).some(d=>dayKey(d.date)===date && String(d.bookingId)!==String(booking._id));
        const hoursBlocked = (availability?.unavailableSlots || []).filter(d => !d.holdId).some(d=>dayKey(d.date)===date && String(d.bookingId)!==String(booking._id) &&
          (booking.bookingUnit === "day" || (minutes(slot.startTime)<minutes(d.endTime,true) && minutes(slot.endTime,true)>minutes(d.startTime))));
        return dayBlocked || hoursBlocked;
      });
      if (conflict) {
        const isEscrowBooking =
          require("./settlementRouting.service").resolveBookingSettlementModel(booking) === "ESCROW";
        booking.paymentStatus = "COMPLETED";
        booking.status = "CANCELLED";
        booking.paymentResolutionRequired = true;
        if (gatewayFeeMinor !== null) booking.gatewayFeeMinor = gatewayFeeMinor;
        if (paymentChannel) booking.paymentChannel = paymentChannel;
        if (isEscrowBooking) {
          booking.refund = { state: "PENDING_APPROVAL", requestedAt: new Date(), amountMinor: Math.round(booking.totalPrice.amount * 100) };
        }
        booking.inventoryReserved = false;
        await booking.save({ session });
        await Venue.updateOne({ _id: booking.eventCenter }, { $pull: { "availability.unavailableDates": { bookingId: String(booking._id) }, "availability.unavailableSlots": { bookingId: String(booking._id) } } }, { session });
        await require("./venueBookingEvents.service").recordVenueEvent(booking, "CANCELLED", null, session, {
          reason: isEscrowBooking
            ? "Payment received, but the reservation could not be confirmed. An escrow refund is pending management review."
            : "Payment received, but the reservation could not be confirmed. Submit your bank details in Payment History for a manual refund.",
        });
        return { booking, type, conflict: true, changed: true };
      }
      const common = {type:"BOOKED",bookingId:String(booking._id),clientName:booking.guestDetails?.fullName,clientEmail:booking.guestDetails?.email,clientPhone:booking.guestDetails?.phoneNumber};
      const field = booking.bookingUnit === "day" ? "unavailableDates" : "unavailableSlots";
      const entries = dates.map(d=>({...common,date:d.date,...(booking.bookingUnit === "hour"?{startTime:d.startTime,endTime:d.endTime}:{})}));
      await Venue.updateOne({ _id: venue._id }, { $pull: { "availability.unavailableDates": { bookingId: String(booking._id) }, "availability.unavailableSlots": { bookingId: String(booking._id) } } }, { session });
      await Venue.updateOne({_id:venue._id},{$push:{[`availability.${field}`]:{$each:entries}}},{session});
      if (booking.bookingMode === "REVIEW") {
        booking.status="PENDING_REVIEW";booking.reviewDeadline=require("./venueReviewPolicy.service").reviewDeadline(booking);
      } else {
        booking.ticketNumber=generateTicketNumber("MNS");booking.qrPayload=generateQRPayload(booking.ticketNumber,booking.eventCenter,"EVENT_CENTER");
      }
    }
    if (changed) {
      booking.paymentStatus="COMPLETED";booking.referralPaymentAt=transaction.paid_at || new Date();
      if (gatewayFeeMinor !== null) booking.gatewayFeeMinor = gatewayFeeMinor;
      if (paymentChannel) booking.paymentChannel = paymentChannel;
      booking.reservationExpiresAt=undefined;
      await booking.save({session});
    }
    if (type === "EVENT_TICKET") {
      const tickets = await UserTicket.find({bookingId:booking._id}).session(session);
      if (!tickets.length) {
        const { createTicketsForBooking } = require("../controllers/client/userEventTicket.controller");
        await createTicketsForBooking(booking, session);
      }
    }
    if (type === "EVENT_CENTER" && changed) {
      if (booking.bookingMode !== "REVIEW" && booking.settlementModel === "ESCROW") {
        const bookingWithDest = booking.payoutDestination
          ? booking
          : await VenueBooking.findById(booking._id).select("+payoutDestination").session(session);
        await require("./venuePayout.service").ensureInstantEscrowVenuePayout(bookingWithDest || booking, session);
      }
      await require("./venueBookingEvents.service").recordVenueEvent(booking, "CREATED", booking.buyer, session);
    }
    if (type === "EVENT_TICKET" && changed) await require("./eventPurchaseNotices.service").queueEventPurchase(booking, session);
    if (changed) {
      await require("./management/financialLedger.service").recordClientCaptureLedger({
        booking,
        type,
        gatewayFeeMinor,
        session,
      }).catch((err) => console.warn("[LEDGER CLIENT CAPTURE]", err?.message || err));
    }
    return {booking,type,conflict:false,changed};
  });
}

async function expireEventReservation(id, { force = false } = {}) {
  return mongoose.connection.transaction(async session => {
    const filter = force
      ? { _id: id, paymentStatus: "PENDING", status: "ACTIVE" }
      : { _id: id, paymentStatus: "PENDING", status: "ACTIVE", reservationExpiresAt: { $lte: new Date() } };
    const booking = await EventBooking.findOne(filter).session(session);
    if (!booking) return false;
    if (booking.inventoryReserved) {
      const { occurrenceFilter } = require("./eventOccurrence.service");
      for (const item of booking.items) {
        await Ticket.updateOne(
          {
            _id: item.ticketId,
            ...occurrenceFilter(booking.occurrence || 0),
            soldQuantity: { $gte: item.quantity },
          },
          { $inc: { soldQuantity: -item.quantity } },
          { session },
        );
      }
      booking.inventoryReserved=false;
    }
    booking.status="CANCELLED";booking.paymentStatus="FAILED";
    await booking.save({session});return true;
  });
}
module.exports={fail,currencyForCheckout,venueQuote,reserveEventBooking,completePayment,validatePayment,expireEventReservation};
