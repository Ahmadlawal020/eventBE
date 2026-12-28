const { bookingSessions, dayOf } = require("./bookingAttendance.service");
const { resolveVenueTimeZone } = require("./locationTimeZone");
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const minor = amount => Math.round(Number(amount || 0) * 100);
function paymentSummary(booking, record = {}) {
  const totalMinor = minor(record.agreedPrice?.amount ?? booking.rescheduledPrice?.amount ?? booking.totalPrice?.amount);
  const openingPaidMinor = record.openingPaidMinor ?? (booking.paymentStatus === "COMPLETED" ? minor(booking.totalPrice?.amount) : minor(booking.depositAmount));
  let paidMinor = openingPaidMinor, securityMinor = 0, securityForfeitedMinor = 0;
  for (const payment of record.payments || []) {
    if (payment.kind === "PAYMENT") paidMinor += payment.amountMinor;
    if (payment.kind === "REFUND") paidMinor -= payment.amountMinor;
    if (payment.kind === "SECURITY_DEPOSIT") securityMinor += payment.amountMinor;
    if (payment.kind === "SECURITY_RETURN") securityMinor -= payment.amountMinor;
    if (payment.kind === "SECURITY_FORFEIT") {
      securityMinor -= payment.amountMinor;
      securityForfeitedMinor += payment.amountMinor;
    }
  }
  const balanceMinor = booking.status === "CANCELLED" ? 0 : Math.max(0, totalMinor - paidMinor);
  const isManual = booking.bookingType === "MANUAL" || String(booking._id || booking.bookingId || "").startsWith("manual-");
  const basePlatformFeeMinor = isManual
    ? 0
    : booking.platformFeeAmount != null
      ? minor(booking.platformFeeAmount)
      : booking.subtotalPrice?.amount != null && booking.totalPrice?.amount != null
        ? Math.max(0, minor(booking.totalPrice.amount) - minor(booking.subtotalPrice.amount))
        : 0;
  const platformFeeMinor = basePlatformFeeMinor + (isManual ? 0 : Number(record.rescheduleBuyerFeesMinor || 0));
  const buyerGatewayFeeMinor = isManual ? 0 : minor(booking.buyerGatewayFeeAmount);
  const organiserTotalMinor = Math.max(0, totalMinor - platformFeeMinor - buyerGatewayFeeMinor);
  const organiserPaidMinor = Math.max(0, paidMinor - (booking.paymentStatus === "COMPLETED" || record.openingPaidMinor != null ? platformFeeMinor + buyerGatewayFeeMinor : 0));
  const tz = resolveVenueTimeZone(booking);
  const retainedFeeMinor =
    booking.status === "CANCELLED"
      ? Math.min(Math.max(0, paidMinor), Math.max(0, Number(record.cancellationFeeMinor || 0)))
      : 0;
  const refundDueMinor =
    booking.status === "CANCELLED"
      ? Math.max(0, paidMinor - retainedFeeMinor)
      : Math.max(0, paidMinor - totalMinor);
  const policyCancellationFeePercentage = Number(
    record.bookingSnapshot?.cancellationPolicy?.cancellationFeePercentage ??
      booking.cancellationPolicy?.cancellationFeePercentage ??
      0,
  );
  return {
    totalMinor, paidMinor, balanceMinor, refundDueMinor, retainedFeeMinor, policyCancellationFeePercentage, securityMinor, securityForfeitedMinor, openingPaidMinor,
    organiserTotalMinor, organiserPaidMinor, platformFeeMinor,
    currency: booking.totalPrice?.currency || "NGN", overdue: booking.status !== "CANCELLED" && balanceMinor > 0 && !!record.paymentDueDate && dayOf(record.paymentDueDate, tz) < dayOf(new Date(), tz)
  };
}
function applyOperation(booking, record, payload, actor, now = new Date()) {
  const next = JSON.parse(JSON.stringify(record));
  next.payments ||= []; next.refunds ||= []; next.handovers ||= []; next.audit ||= [];
  const isManualBooking = booking.bookingType === "MANUAL" || String(booking._id || booking.bookingId || "").startsWith("manual-");
  const reason = typeof payload.reason === "string" ? payload.reason.trim().slice(0, 500) : "";
  if (payload.action === "DETAILS") {
    const fields = { eventPurpose: 200, seating: 500, clientRequests: 2000, privateNotes: 4000 };
    for (const [key, max] of Object.entries(fields)) if (payload[key] !== undefined) {
      if (typeof payload[key] !== "string" || payload[key].length > max) fail(400, `Invalid ${key}.`);
      next[key] = payload[key].trim();
    }
    if (payload.guestCount !== undefined) {
      if (!Number.isInteger(payload.guestCount) || payload.guestCount < 0 || payload.guestCount > 1000000) fail(400, "Enter a valid guest count.");
      next.guestCount = payload.guestCount;
    }
    if (payload.paymentDueDate !== undefined) {
      if (payload.paymentDueDate && !/^\d{4}-\d{2}-\d{2}$/.test(payload.paymentDueDate)) fail(400, "Use YYYY-MM-DD for the due date.");
      next.paymentDueDate = payload.paymentDueDate ? new Date(`${payload.paymentDueDate}T12:00:00Z`) : null;
      if (next.paymentDueDate && (Number.isNaN(next.paymentDueDate.getTime()) || next.paymentDueDate.toISOString().slice(0, 10) !== payload.paymentDueDate)) fail(400, "Invalid due date.");
    }
  } else if (payload.action === "REFUND_APPROVE") {
    if (booking.bookingType !== "MANUAL" && (!record.rescheduleAdjustment || booking.status === "CANCELLED")) fail(400, "Use the online refund workflow for this booking.");
    if (!/^[a-zA-Z0-9-]{8,100}$/.test(payload.id || "") || !reason) fail(400, "A refund key and reason are required.");
    if (next.refunds.some(r => r.id === payload.id)) return record;
    const amountMinor = minor(payload.amount), available = ((record.rescheduleAdjustment || record.partialCancellationAdjustment || booking.status === "CANCELLED") ? paymentSummary(booking, next).refundDueMinor : paymentSummary(booking, next).paidMinor) - next.refunds.filter(r => r.status === "APPROVED").reduce((n, r) => n + r.amountMinor, 0);
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > available) fail(400, "Approval exceeds unallocated collections.");
    next.refunds.push({ id: payload.id, amountMinor, reason, status: "APPROVED", approvedAt: now, approvedBy: actor });
  } else if (payload.action === "REFUND_CONFIRM") {
    const refund = next.refunds.find(r => r.id === payload.refundId);
    if (!refund || refund.status === "APPROVED") fail(409, "Record the payment before confirming receipt.");
    if (refund.status === "CANCELLED") fail(409, "This refund was cancelled.");
    if (refund.status === "CONFIRMED") return record;
    if (!isManualBooking && record.customerId && String(record.customerId) !== String(actor)) fail(403, "The linked customer must confirm receipt in their account.");
    if (!isManualBooking && !record.customerId && !reason) fail(400, "Record the customer's receipt acknowledgement or receipt reference.");
    Object.assign(refund, { status: "CONFIRMED", confirmedAt: now, confirmedBy: actor, confirmationEvidence: reason || (isManualBooking ? "Recorded directly for manual booking" : "Customer confirmed in their account") });
  } else if (payload.action === "PAYMENT") {
    const { kind, id, method } = payload;
    if (typeof id !== "string" || !/^[a-zA-Z0-9-]{8,100}$/.test(id)) fail(400, "A payment reference key is required.");
    if (next.payments.some(entry => entry.id === id)) return record;
    if (!["PAYMENT", "REFUND", "SECURITY_DEPOSIT", "SECURITY_RETURN", "SECURITY_FORFEIT"].includes(kind)) fail(400, "Invalid payment type.");
    if (["PAYMENT", "REFUND"].includes(kind) && booking.bookingType !== "MANUAL" && !record.rescheduleAdjustment) fail(400, "Online booking payments and refunds are managed by the payment service.");
    if (record.rescheduleAdjustment && ["PAYMENT", "REFUND"].includes(kind) && !String(payload.reference || "").trim()) fail(400, "Enter the receipt or transfer reference.");
    if (record.rescheduleAdjustment && booking.bookingType !== "MANUAL" && booking.status === "CANCELLED" && kind === "REFUND") fail(409, "Use the cancellation refund workflow.");
    if (kind === "PAYMENT" && booking.status === "CANCELLED") fail(400, "Cannot collect payment for a cancelled booking.");
    const resolvedMethod = kind === "SECURITY_FORFEIT" ? (method || "OTHER") : method;
    if (!["CASH", "BANK_TRANSFER", "POS", "OTHER"].includes(resolvedMethod)) fail(400, "Choose a payment method.");
    const amountMinor = minor(payload.amount);
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) fail(400, "Enter a positive payment amount.");
    const summary = paymentSummary(booking, next);
    if (kind === "PAYMENT" && amountMinor > summary.balanceMinor) fail(400, "Payment exceeds the outstanding balance.");
    if (kind === "REFUND" && amountMinor > summary.paidMinor) fail(400, "Refund exceeds recorded payments.");
    if (["SECURITY_RETURN", "SECURITY_FORFEIT"].includes(kind) && amountMinor > summary.securityMinor) fail(400, "Amount exceeds the security deposit held.");
    if (["REFUND", "SECURITY_RETURN", "SECURITY_FORFEIT"].includes(kind) && !reason) fail(400, "A reason is required for a refund, deposit return, or deposit deduction.");
    if (kind === "REFUND") {
      const refund = next.refunds.find(r => r.id === payload.refundId);
      if (!refund || refund.status !== "APPROVED" || refund.amountMinor !== amountMinor) fail(409, "Approve this refund installment before recording it as sent.");
      if (!refund.settlement?.id || refund.settlement.method !== resolvedMethod) fail(409, "Prepare the refund payment details before marking it sent.");
      const requiresReceipt = !isManualBooking || resolvedMethod === "BANK_TRANSFER";
      if (requiresReceipt && (!refund.receipt?.publicId || refund.receipt.settlementId !== refund.settlement.id)) fail(409, "Prepare the refund account and upload proof of this payment before marking it sent.");
      if (refund.receipt?.publicId && refund.receipt.settlementId !== refund.settlement.id) fail(409, "Uploaded payment proof does not match the current refund preparation.");
      if (isManualBooking) {
        Object.assign(refund, {
          status: "CONFIRMED",
          sentAt: now,
          confirmedAt: now,
          confirmedBy: actor,
          confirmationEvidence: "Recorded directly for manual booking",
        });
      } else {
        Object.assign(refund, { status: "SENT", sentAt: now });
      }
    }
    const cleanReceipt = payload.receipt && typeof payload.receipt === "object"
      ? {
        url: String(payload.receipt.url || "").slice(0, 500),
        publicId: String(payload.receipt.publicId || "").slice(0, 200),
        uploadedAt: payload.receipt.uploadedAt || now,
      }
      : undefined;
    next.payments.push({ id, kind, refundId: payload.refundId, amountMinor, method: resolvedMethod, reference: String(payload.reference || "").slice(0, 150), reason, ...(cleanReceipt ? { receipt: cleanReceipt } : {}), actor, at: now });
  } else if (payload.action === "HANDOVER") {
    const session = bookingSessions(booking).find(item => item.sessionId === payload.sessionId);
    if (!session || new Date(session.startsAt) > now) fail(400, "Choose a current or past booking session.");
    if (!reason) fail(400, "Add a handover note.");
    if (!Number.isInteger(payload.overtimeMinutes) || payload.overtimeMinutes < 0 || payload.overtimeMinutes > 10080) fail(400, "Enter valid overtime minutes.");
    const previous = next.handovers.find(item => item.sessionId === session.sessionId);
    const handover = {
      sessionId: session.sessionId, checkedOutAt: previous?.checkedOutAt || now, cleaned: payload.cleaned === true,
      damageNotes: String(payload.damageNotes || "").slice(0, 2000), overtimeMinutes: payload.overtimeMinutes, actor
    };
    next.handovers = [...next.handovers.filter(item => item.sessionId !== session.sessionId), handover];
  } else if (payload.action === "RETAIN_CANCELLATION_FEE") {
    if (!isManualBooking || booking.status !== "CANCELLED") fail(400, "Cancellation fees can only be retained on cancelled manual bookings.");
    if (!reason) fail(400, "Enter a reason for the retained cancellation fee.");
    const amountMinor = minor(payload.amount);
    const summary = paymentSummary(booking, next);
    const approvedMinor = next.refunds.filter(r => r.status === "APPROVED").reduce((n, r) => n + r.amountMinor, 0);
    const maxRetainable = Math.max(0, summary.paidMinor - approvedMinor);
    if (!Number.isSafeInteger(amountMinor) || amountMinor < 0 || amountMinor > maxRetainable) fail(400, "Retained cancellation fee cannot exceed unallocated paid funds.");
    next.cancellationFeeMinor = amountMinor;
    next.cancellationFeeReason = reason;
    next.cancellationFeeRecordedAt = now;
    next.cancellationFeeRecordedBy = actor;
  } else fail(400, "Unknown booking action.");
  next.revision = (record.revision || 0) + 1;
  next.audit.push({ action: payload.action, actor, at: now, reason: reason || "Booking details updated" });
  return next;
}
async function getRecord(venueId, booking, session = null) {
  const record = await require("../models/client/bookingOperations.schema").findById(`${venueId}:${booking._id}`).session(session).lean();
  return record || {
    _id: `${venueId}:${booking._id}`, eventCenter: venueId, bookingId: String(booking._id), revision: 0,
    openingPaidMinor: paymentSummary(booking).paidMinor, payments: [], handovers: [], audit: []
  };
}
async function saveOperation(venueId, booking, payload, actor) {
  const Model = require("../models/client/bookingOperations.schema");
  return require("mongoose").connection.transaction(async session => {
    // Read the current manual schedule inside the same transaction as its ledger.
    if (booking.bookingType === "MANUAL" && ["PAYMENT", "REFUND_APPROVE", "REFUND_CONFIRM", "RETAIN_CANCELLATION_FEE"].includes(payload.action)) {
      const Venue = require("../models/client/eventCenter.schema");
      const venue = await Venue.findById(venueId).session(session).lean();
      if (!venue) fail(404, "Venue not found.");
      if (venue.archivedAt) fail(409, "Archived venues cannot accept new financial operations.");
      const current = require("./manualBookingRead.service").buildManualBookings([venue]).find(item => String(item._id) === String(booking._id));
      booking = current || { ...booking, status: "CANCELLED" };
      // Also serialize refunds for removed bookings against calendar edits.
      await Venue.updateOne({ _id: venueId }, { $currentDate: { updatedAt: true } }, { session });
    }
    if (booking.bookingType !== "MANUAL" && ["PAYMENT", "REFUND_APPROVE", "REFUND_CONFIRM"].includes(payload.action)) {
      const Model = require("../models/client/eventCenterBooking.schema");
      booking = await Model.findById(booking._id).session(session).lean();
      if (!booking) fail(404, "Booking not found.");
      await Model.updateOne({ _id: booking._id }, { $currentDate: { updatedAt: true } }, { session });
    }
    if (booking.rescheduleCheckoutId) fail(409, "Finish or check the pending reschedule payment before changing payments.");
    const record = await getRecord(venueId, booking, session);
    if (payload.action === "PAYMENT" && record.payments.some(payment => payment.id === payload.id)) return record;
    if (payload.expectedRevision !== record.revision) fail(409, "Booking details changed. Refresh and try again.");
    const { resolveActorContext, recordVenueActivity } = require("./recordAudit.service");
    const actorCtx = await resolveActorContext({
      actorId: actor,
      listingType: "EventCenter",
      listingId: venueId,
      session,
    });
    const next = applyOperation(booking, record, payload, actor);
    const lastAudit = next.audit[next.audit.length - 1];
    if (lastAudit) {
      lastAudit.actorRole = actorCtx.actorRole;
      lastAudit.actorSnapshot = actorCtx.actorSnapshot;
    }
    if (payload.action === "PAYMENT" && next.payments.length) {
      const lastPay = next.payments[next.payments.length - 1];
      lastPay.actorRole = actorCtx.actorRole;
      lastPay.actorSnapshot = actorCtx.actorSnapshot;
    }
    if (payload.action === "HANDOVER" && next.handovers.length) {
      const lastHand = next.handovers[next.handovers.length - 1];
      lastHand.actorRole = actorCtx.actorRole;
      lastHand.actorSnapshot = actorCtx.actorSnapshot;
    }
    next.eventCenter = venueId; next._id = record._id;
    const data = { ...next }; delete data._id; delete data.createdAt; delete data.updatedAt; delete data.__v;
    let saved;
    try {
      if (!record.createdAt) saved = (await Model.create([next], { session }))[0].toObject();
      else saved = await Model.findOneAndUpdate({ _id: record._id, revision: record.revision }, { $set: data }, { new: true, runValidators: true, session }).lean();
      if (!saved) fail(409, "Booking details changed. Refresh and try again.");
    } catch (error) { if (error.code === 11000) fail(409, "Booking details changed. Refresh and try again."); throw error; }

    const mongoose = require("mongoose");
    if (mongoose.connection.readyState === 1) {
      const guestLabel = booking.guestName || booking.guestDetails?.fullName || record.bookingSnapshot?.guestName || "Guest";
      const currency = booking.totalPrice?.currency || record.agreedPrice?.currency || "NGN";
      if (["PAYMENT", "REFUND_APPROVE", "REFUND_CONFIRM", "RETAIN_CANCELLATION_FEE"].includes(payload.action)) {
        const History = require("../models/client/bookingHistory.schema");
        await History.create([{
          eventCenter: venueId,
          ticket: mongoose.Types.ObjectId.isValid(booking._id) ? booking._id : null,
          bookingId: String(booking._id),
          bookingType: booking.bookingType === "MANUAL" || String(booking._id).startsWith("manual-") ? "MANUAL" : "PLATFORM",
          bookingUnit: booking.bookingUnit || "day",
          action: "PAYMENT_UPDATED",
          performedBy: actor,
          actorRole: actorCtx.actorRole,
          actorSnapshot: actorCtx.actorSnapshot,
          dates: booking.selectedDates || booking.dates || [],
          guestName: guestLabel,
          reason: typeof payload.reason === "string" ? payload.reason.trim().slice(0, 500) : undefined,
          totalPrice: booking.totalPrice,
        }], { session });
      }

      const venueActionMap = {
        PAYMENT:
          payload.kind === "SECURITY_DEPOSIT"
            ? "SECURITY_DEPOSIT_RECORDED"
            : payload.kind === "SECURITY_RETURN"
              ? "SECURITY_DEPOSIT_RETURNED"
              : payload.kind === "SECURITY_FORFEIT"
                ? "SECURITY_DEPOSIT_FORFEITED"
                : payload.kind === "REFUND"
                  ? "MANUAL_REFUND_RECORDED"
                  : "MANUAL_PAYMENT_RECORDED",
        REFUND_APPROVE: "MANUAL_REFUND_RECORDED",
        REFUND_CONFIRM: "MANUAL_REFUND_RECORDED",
        RETAIN_CANCELLATION_FEE: "BOOKING_DETAILS_UPDATED",
        HANDOVER: "HANDOVER_RECORDED",
        DETAILS: "BOOKING_DETAILS_UPDATED",
      };
      await recordVenueActivity({
        eventCenter: venueId,
        action: venueActionMap[payload.action] || "BOOKING_DETAILS_UPDATED",
        actorId: actor,
        actorRole: actorCtx.actorRole,
        bookingId: String(booking._id),
        guestName: guestLabel,
        amountMinor: payload.amount != null ? minor(payload.amount) : null,
        currency,
        summary:
          payload.action === "HANDOVER"
            ? `Recorded session handover for ${guestLabel}${payload.overtimeMinutes ? ` (${payload.overtimeMinutes}m overtime)` : ""}`
            : payload.action === "RETAIN_CANCELLATION_FEE"
              ? `Recorded retained cancellation fee for ${guestLabel}`
              : payload.action === "DETAILS"
                ? `Updated operational booking details for ${guestLabel}`
                : `Recorded ${String(payload.kind || payload.action).toLowerCase().replace(/_/g, " ")} for ${guestLabel}`,
        reason: typeof payload.reason === "string" ? payload.reason.trim().slice(0, 500) : "",
        metadata: { action: payload.action, kind: payload.kind, method: payload.method },
        session,
      });
    }
    if (booking.bookingType === "MANUAL" && payload.action === "PAYMENT") {
      const summary = paymentSummary(booking, next);
      const status = summary.balanceMinor === 0 ? "paid" : summary.paidMinor > 0 ? "partially_paid" : "pending";
      const Venue = require("../models/client/eventCenter.schema");
      for (const field of ["unavailableDates", "unavailableSlots"]) await Venue.updateOne({ _id: venueId, [`availability.${field}.bookingId`]: String(booking._id) },
        { $set: { [`availability.${field}.$[booking].depositAmount`]: summary.paidMinor / 100, [`availability.${field}.$[booking].paymentStatus`]: status } },
        { arrayFilters: [{ "booking.bookingId": String(booking._id) }], session });
    }
    if ((booking.bookingType === "MANUAL" || record.rescheduleAdjustment) && ["PAYMENT", "REFUND_APPROVE", "REFUND_CONFIRM", "RETAIN_CANCELLATION_FEE", "DETAILS", "HANDOVER"].includes(payload.action)) {
      const bookingEmailSvc = require("./manualBookingEmail.service");
      const isManualBooking = booking.bookingType === "MANUAL" || String(booking._id || booking.bookingId || "").startsWith("manual-");
      const clientEmail = String(
        booking.guestDetails?.email ||
        booking.guestEmail ||
        saved.bookingSnapshot?.guestDetails?.email ||
        record.bookingSnapshot?.guestDetails?.email ||
        "",
      ).trim();
      const hasValidClientEmail = isManualBooking && bookingEmailSvc.isValidEmail(clientEmail);
      const shouldNotifyInApp = ["PAYMENT", "REFUND_APPROVE", "REFUND_CONFIRM"].includes(payload.action);
      const venue = (shouldNotifyInApp || hasValidClientEmail)
        ? await require("../models/client/eventCenter.schema").findById(venueId).session(session).lean()
        : null;
      const venueLabel = venue?.venueName || booking.eventCenter?.venueName || "Venue";
      const currency = booking.totalPrice?.currency || record.agreedPrice?.currency || "NGN";
      const clientName = booking.guestName || booking.guestDetails?.fullName || saved.bookingSnapshot?.guestName || "Guest";
      let clientEmailQueued = false;

      if (hasValidClientEmail) {
        const updatedSummary = paymentSummary(booking, saved);
        const amountMinor = payload.amount != null ? minor(payload.amount) : 0;
        const formattedAmt = payload.amount != null ? bookingEmailSvc.formatMinorMoney(amountMinor, currency) : "";
        const methodLabel = bookingEmailSvc.formatPaymentMethod(payload.method);
        let emailSpec = null;

        if (payload.action === "PAYMENT" && payload.kind === "PAYMENT") {
          emailSpec = {
            subject: `Payment received — ${venueLabel}`,
            heading: "Payment Recorded",
            intro: `A payment of ${formattedAmt} has been recorded for your booking at ${venueLabel}.`,
            details: [
              { label: "Booking reference", value: String(booking._id) },
              { label: "Amount paid now", value: formattedAmt },
              ...(methodLabel ? [{ label: "Payment method", value: methodLabel }] : []),
              ...(payload.reference ? [{ label: "Reference", value: payload.reference }] : []),
              { label: "Agreed price", value: bookingEmailSvc.formatMinorMoney(updatedSummary.totalMinor, currency) },
              { label: "Total paid to date", value: bookingEmailSvc.formatMinorMoney(updatedSummary.paidMinor, currency) },
              { label: "Remaining balance", value: bookingEmailSvc.formatMinorMoney(updatedSummary.balanceMinor, currency) },
            ],
          };
        } else if (payload.action === "PAYMENT" && payload.kind === "SECURITY_DEPOSIT") {
          emailSpec = {
            subject: `Security deposit received — ${venueLabel}`,
            heading: "Security Deposit Recorded",
            intro: `A security deposit of ${formattedAmt} has been recorded for your booking at ${venueLabel}.`,
            details: [
              { label: "Booking reference", value: String(booking._id) },
              { label: "Deposit recorded", value: formattedAmt },
              ...(methodLabel ? [{ label: "Payment method", value: methodLabel }] : []),
              ...(payload.reference ? [{ label: "Reference", value: payload.reference }] : []),
              { label: "Security deposit held", value: bookingEmailSvc.formatMinorMoney(updatedSummary.securityMinor, currency) },
            ],
          };
        } else if (payload.action === "PAYMENT" && payload.kind === "SECURITY_RETURN") {
          emailSpec = {
            subject: `Security deposit returned — ${venueLabel}`,
            heading: "Security Deposit Returned",
            intro: `A security deposit return of ${formattedAmt} has been recorded for your booking at ${venueLabel}.`,
            details: [
              { label: "Booking reference", value: String(booking._id) },
              { label: "Amount returned", value: formattedAmt },
              ...(methodLabel ? [{ label: "Payment method", value: methodLabel }] : []),
              ...(payload.reference ? [{ label: "Reference", value: payload.reference }] : []),
              ...(payload.reason ? [{ label: "Note", value: payload.reason }] : []),
              { label: "Remaining deposit held", value: bookingEmailSvc.formatMinorMoney(updatedSummary.securityMinor, currency) },
            ],
          };
        } else if (payload.action === "PAYMENT" && payload.kind === "SECURITY_FORFEIT") {
          emailSpec = {
            subject: `Security deposit deduction — ${venueLabel}`,
            heading: "Security Deposit Deduction Recorded",
            intro: `A deduction of ${formattedAmt} from your security deposit has been recorded for your booking at ${venueLabel}.`,
            details: [
              { label: "Booking reference", value: String(booking._id) },
              { label: "Amount deducted", value: formattedAmt },
              ...(payload.reason ? [{ label: "Reason", value: payload.reason }] : []),
              { label: "Remaining deposit held", value: bookingEmailSvc.formatMinorMoney(updatedSummary.securityMinor, currency) },
            ],
          };
        } else if (payload.action === "REFUND_APPROVE") {
          emailSpec = {
            subject: `Refund approved — ${venueLabel}`,
            heading: "Refund Approved",
            intro: `A refund of ${formattedAmt} has been approved for your booking at ${venueLabel}.`,
            details: [
              { label: "Booking reference", value: String(booking._id) },
              { label: "Approved refund", value: formattedAmt },
              ...(payload.reason ? [{ label: "Reason", value: payload.reason }] : []),
            ],
            note: "You will receive another email once the refund transfer is prepared and sent.",
          };
        } else if (payload.action === "RETAIN_CANCELLATION_FEE") {
          emailSpec = {
            subject: `Cancellation fee updated — ${venueLabel}`,
            heading: "Cancellation Fee Updated",
            intro: `The cancellation fee retained for your cancelled booking at ${venueLabel} has been updated.`,
            details: [
              { label: "Booking reference", value: String(booking._id) },
              { label: "Retained cancellation fee", value: bookingEmailSvc.formatMinorMoney(updatedSummary.retainedFeeMinor, currency) },
              { label: "Refundable balance", value: bookingEmailSvc.formatMinorMoney(updatedSummary.refundDueMinor, currency) },
              ...(payload.reason ? [{ label: "Reason", value: payload.reason }] : []),
            ],
          };
        } else if (payload.action === "PAYMENT" && payload.kind === "REFUND") {
          const targetRefund = (saved.refunds || []).find(r => r.id === payload.refundId);
          const bankDetails = targetRefund?.settlement?.bankDetails;
          const maskedAcc = bookingEmailSvc.maskAccountNumber(bankDetails?.accountNumber);
          emailSpec = {
            subject: `Refund sent — ${venueLabel}`,
            heading: "Refund Sent",
            intro: `A refund of ${formattedAmt} for your booking at ${venueLabel} has been recorded as sent.`,
            details: [
              { label: "Booking reference", value: String(booking._id) },
              { label: "Refund amount", value: formattedAmt },
              ...(methodLabel ? [{ label: "Payment method", value: methodLabel }] : []),
              ...(payload.reference ? [{ label: "Transfer reference", value: payload.reference }] : []),
              ...(bankDetails?.bankName || bankDetails?.bankCode
                ? [{ label: "Destination bank", value: bankDetails.bankName || bankDetails.bankCode }]
                : []),
              ...(bankDetails?.accountName
                ? [{ label: "Account holder", value: bankDetails.accountName }]
                : []),
              ...(maskedAcc ? [{ label: "Account number", value: maskedAcc }] : []),
              ...(payload.reason ? [{ label: "Reason", value: payload.reason }] : []),
              { label: "Net paid to date", value: bookingEmailSvc.formatMinorMoney(updatedSummary.paidMinor, currency) },
            ],
          };
        } else if (payload.action === "DETAILS") {
          const prevDue = record.paymentDueDate ? dayOf(record.paymentDueDate, resolveVenueTimeZone(booking)) : "";
          const nextDue = saved.paymentDueDate ? dayOf(saved.paymentDueDate, resolveVenueTimeZone(booking)) : "";
          const publicFieldsChanged =
            (saved.eventPurpose || "") !== (record.eventPurpose || "") ||
            (saved.seating || "") !== (record.seating || "") ||
            (saved.clientRequests || "") !== (record.clientRequests || "") ||
            (saved.guestCount ?? null) !== (record.guestCount ?? null) ||
            prevDue !== nextDue;
          if (publicFieldsChanged) {
            emailSpec = {
              subject: `Booking details updated — ${venueLabel}`,
              heading: "Booking Details Updated",
              intro: `The event details for your booking at ${venueLabel} have been updated.`,
              details: [
                { label: "Booking reference", value: String(booking._id) },
                ...(saved.eventPurpose ? [{ label: "Event purpose", value: saved.eventPurpose }] : []),
                ...(saved.guestCount != null ? [{ label: "Expected guests", value: String(saved.guestCount) }] : []),
                ...(saved.seating ? [{ label: "Seating arrangement", value: saved.seating }] : []),
                ...(nextDue ? [{ label: "Payment due date", value: nextDue }] : []),
                ...(saved.clientRequests ? [{ label: "Notes & requests", value: saved.clientRequests }] : []),
              ],
            };
          }
        } else if (payload.action === "HANDOVER") {
          const matchedSession = bookingSessions(booking).find(item => item.sessionId === payload.sessionId);
          const sessionText = matchedSession
            ? (bookingEmailSvc.formatSchedule([matchedSession], booking.bookingUnit || "day")[0] || matchedSession.date)
            : payload.sessionId;
          emailSpec = {
            subject: `Session handover recorded — ${venueLabel}`,
            heading: "Session Handover Recorded",
            intro: `The check-out and handover summary for your booking session at ${venueLabel} has been recorded.`,
            details: [
              { label: "Booking reference", value: String(booking._id) },
              { label: "Session", value: sessionText },
              { label: "Venue checked clean", value: payload.cleaned === true ? "Yes" : "Needs attention" },
              ...(payload.overtimeMinutes > 0
                ? [{ label: "Overtime", value: `${payload.overtimeMinutes} minutes` }]
                : []),
              ...(payload.reason ? [{ label: "Handover note", value: payload.reason }] : []),
              ...(payload.damageNotes ? [{ label: "Condition / damage notes", value: payload.damageNotes }] : []),
            ],
          };
        }

        if (emailSpec) {
          clientEmailQueued = await bookingEmailSvc.queueManualBookingEmail({
            key: `manual-email:op:${record._id}:${saved.revision}`,
            email: clientEmail,
            name: clientName,
            venue: venue || { venueName: venueLabel },
            bookingId: String(booking._id),
            ...emailSpec,
          }, session);
        }
      }

      if (shouldNotifyInApp && venue) {
        const hostRecipients = [...new Set([venue?.createdBy, ...(venue?.coOrganisers || [])].filter(Boolean).map(String))];
        const customerRecipient = record.customerId ? String(record.customerId) : null;
        const formattedAmount = payload.amount != null
          ? `${currency} ${Number(payload.amount).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
          : "";
        const customerScreen = isManualBooking ? "ManualVenueBooking" : "TicketDetails";
        const customerChannelOverride = clientEmailQueued ? { channels: ["in_app", "push"] } : {};
        const notices = [];
        if (payload.action === "REFUND_APPROVE" && customerRecipient) {
          notices.push({
            key: `manual-finance:${record._id}:${saved.revision}:${customerRecipient}`,
            recipient: customerRecipient,
            type: "SYSTEM",
            title: isManualBooking ? "Refund approved" : "Reschedule refund approved",
            message: isManualBooking
              ? `${venueLabel}: a refund of ${formattedAmount} has been approved for your booking.`
              : `${venueLabel}: a refund of ${formattedAmount} was approved. Open your ticket to share your bank details if you haven't already.`,
            ...customerChannelOverride,
            data: { screen: customerScreen, ticketId: String(booking._id), venueId: String(venueId), bookingId: String(booking._id) },
          });
        } else if (payload.action === "PAYMENT" && payload.kind === "REFUND" && customerRecipient) {
          notices.push({
            key: `manual-finance:${record._id}:${saved.revision}:${customerRecipient}`,
            recipient: customerRecipient,
            type: "SYSTEM",
            title: isManualBooking ? "Refund recorded" : "Refund marked as sent",
            message: isManualBooking
              ? `${venueLabel}: a refund of ${formattedAmount} has been recorded for your booking.`
              : `${venueLabel}: your refund of ${formattedAmount} was marked as sent. Open your ticket to check payment proof and confirm receipt.`,
            ...customerChannelOverride,
            data: { screen: customerScreen, ticketId: String(booking._id), venueId: String(venueId), bookingId: String(booking._id) },
          });
        } else if (payload.action === "PAYMENT" && payload.kind === "PAYMENT" && customerRecipient) {
          notices.push({
            key: `manual-finance:${record._id}:${saved.revision}:${customerRecipient}`,
            recipient: customerRecipient,
            type: "SYSTEM",
            title: "Payment recorded",
            message: `${venueLabel}: your payment of ${formattedAmount} was recorded.`,
            ...customerChannelOverride,
            data: { screen: customerScreen, ticketId: String(booking._id), venueId: String(venueId), bookingId: String(booking._id) },
          });
        } else if (payload.action === "REFUND_CONFIRM") {
          for (const recipient of hostRecipients) {
            notices.push({
              key: `manual-finance:${record._id}:${saved.revision}:${recipient}`,
              recipient,
              type: "SYSTEM",
              title: "Refund receipt confirmed",
              message: `${venueLabel}: the client confirmed receiving their refund.`,
              data: { screen: "VenueBookingOperations", ticketId: String(booking._id), venueId: String(venueId), bookingId: String(booking._id) },
            });
          }
        }
        if (notices.length) {
          await require("./eventCenterRefundNotifications.service").queueNotices(notices, session);
        }
      }
    }
    return saved;
  });
}
function confirmationText(booking, record, venueName) {
  const tz = resolveVenueTimeZone(booking);
  const summary = paymentSummary(booking, record);
  const money = amount => `${summary.currency} ${(amount / 100).toFixed(2)}`;
  return ["Munasaba booking confirmation", venueName || booking.eventCenter?.venueName || "Venue",
    `Reference: ${booking._id}`, `Guest: ${booking.guestName || booking.guestDetails?.fullName || "Guest"}`, `Status: ${booking.status}`,
    ...bookingSessions(booking, tz).map(s => `${s.date}${s.allDay ? " (all day)" : ` ${s.startTime}-${s.endTime}`}`),
    `Agreed price: ${money(summary.totalMinor)}`, `Paid: ${money(summary.paidMinor)}`, `Balance due: ${money(summary.balanceMinor)}`,
    record.paymentDueDate ? `Payment due: ${dayOf(record.paymentDueDate, tz)}` : "",
    record.eventPurpose ? `Event: ${record.eventPurpose}` : "",
    record.guestCount ? `Expected guests: ${record.guestCount}` : "",
    "Attendance and payment are tracked separately. Contact the venue for changes.",
  ].filter(Boolean).join("\n");
}
module.exports = { paymentSummary, applyOperation, getRecord, saveOperation, confirmationText };
