const mongoose = require("mongoose"), { randomUUID } = require("crypto");
const Booking = require("../../models/client/eventCenterBooking.schema"), Venue = require("../../models/client/eventCenter.schema");
const { fail, hasVenuePermission, requireVenuePermission } = require("../../services/venueAccess.service");
const { queueNotices } = require("../../services/eventCenterRefundNotifications.service");
const { rescheduleTerms } = require("../../services/venueReschedulePolicy.service");
const handle = fn => async (req, res) => { try { await fn(req,res); } catch(e) { const status = e.status || e.statusCode || (e.name === "CastError" ? 400 : 500); res.status(status).json({ message: status === 500 ? "Could not process the date change." : e.message }); } };
exports.get = handle(async (req,res) => {
  let b = await Booking.findById(req.params.id).lean(); if (!b) throw fail(404,"Booking not found.");
  let approval, availability;
  const venue = await Venue.findById(b.eventCenter).lean();
  const isBuyer = String(b.buyer) === String(req.user.id);
  const canManageVenue = await hasVenuePermission(req.user.id, venue, ["MANAGE_CALENDAR"]);
  if (!isBuyer && !canManageVenue) throw fail(403, "You do not have permission for this venue action.");
  // Reconcile older pending requests when opened; normal confirmations cancel them in their own transaction.
  if (b.rescheduleRequest?.status === "PENDING") {
    const result = await require("../../services/venueRescheduleConflict.service").checkPendingRequest(b._id, b.rescheduleRequest.id);
    if (result.cancelled) b = await Booking.findById(b._id).lean();
  }
  if (canManageVenue) {
    if (b.rescheduleRequest?.status === "PENDING") {
      approval = { requestId: b.rescheduleRequest.id, canApprove: false, reason: null, checkedAt: new Date() };
      try {
        const prepared = await require("../../services/organiserReschedule.service").prepare(String(b._id), String(b.eventCenter), b.rescheduleRequest.dates, req.user.id);
        approval.priceReview = prepared.review;
        approval.canApprove = true;
      } catch (error) {
        if (![400, 403, 409].includes(error.status || error.statusCode)) throw error;
        approval.reason = error.message;
      }
    }
  }
  if (b.rescheduleRequest?.status === "PENDING") {
    availability = require("../../services/venueRescheduleConflict.service").requestedAvailability(b, venue);
  }
  const rescheduleRequest = b.rescheduleRequest?.status ? b.rescheduleRequest : null;
  res.json({ data: rescheduleRequest,
    eligibility: { ...rescheduleTerms(b), canReplaceRequest: rescheduleRequest?.status === "PENDING" && rescheduleTerms({ ...b, rescheduleRequest: undefined }).canRequest },
    ...(approval ? { approval } : {}), ...(availability ? { availability } : {}) });
});
exports.availability = handle(async (req, res) => {
  const b = await Booking.findOne({ _id: req.params.id, buyer: req.user.id }).lean();
  if (!b) throw fail(404, "Booking not found.");
  const terms = rescheduleTerms(b);
  if (!terms.canRequest) throw fail(409, terms.reason);
  const venue = await Venue.findById(b.eventCenter).lean();
  if (!venue || venue.status !== "LISTED" || venue.archivedAt) throw fail(409, "Venue is not accepting bookings.");
  const settings = await require("../../services/eventCenterSettings.service").getEventCenterSettings();
  const data = require("../../services/venueRescheduleAvailability.service").rescheduleAvailability(b, venue, settings, req.query.month);
  res.json({ data: { ...data, approvalRequired: b.cancellationPolicy?.rescheduleApprovalRequired !== false, deadline: terms.deadline } });
});
exports.request = handle(async (req,res) => {
  const data = await mongoose.connection.transaction(async session => {
    const b = await Booking.findOne({ _id: req.params.id, buyer: req.user.id, paymentStatus: "COMPLETED", status: { $in: ["ACTIVE", "CONFIRMED"] } }).session(session);
    if (!b) throw fail(409,"Only paid confirmed bookings can request a date change.");
    if (b.cancellationPolicy?.rescheduleApprovalRequired === false) {
      throw fail(409, "This booking uses instant rescheduling. Preview and confirm your new dates to apply the price adjustment.");
    }
    if (b.rescheduleCheckoutId) throw fail(409, "Finish or check your existing reschedule payment before choosing other dates.");
    const terms = rescheduleTerms(b);
    if (!terms.canRequest) throw fail(409, terms.reason);
    require("../../services/venueLifecycle.service").assertFutureBooking(b);
    if (b.rescheduleRequest?.status === "PENDING") throw fail(409,"Withdraw your pending request before submitting another.");
    const v = await Venue.findById(b.eventCenter).session(session).lean();
    const { quote } = await require("../../services/venueLifecycle.service").quoteReschedule(b, v, req.body.dates, { allowPriceChange: true });
    if (typeof req.body.reason !== "string" || !req.body.reason.trim() || req.body.reason.length > 500) throw fail(400,"Enter a reason of up to 500 characters.");
    // Serialize request creation with confirmations so no conflicting request slips past cancellation.
    await Venue.updateOne({ _id: b.eventCenter }, { $inc: { bookingVersion: 1 } }, { session });
    b.rescheduleRequest = { id: randomUUID(), status: "PENDING", dates: quote.selectedDates, reason: req.body.reason.trim(), requestedAt: new Date() };
    await b.save({ session });
    const hostRecipients = [...new Set([b.organiser, ...(v?.coOrganisers || [])].filter(Boolean).map(String))]
      .filter(r => r !== String(b.buyer));
    await queueNotices(
      hostRecipients.map(recipient => ({
        key: `reschedule-request:${b.rescheduleRequest.id}:${recipient}`,
        recipient,
        sender: b.buyer,
        type: "SYSTEM",
        title: "Date change requested",
        message: "A guest requested new booking dates. The original dates remain reserved until you approve.",
        data: { screen: "VenueBookingOperations", bookingId: String(b._id), venueId: String(b.eventCenter) },
      })),
      session,
    );
    return b.rescheduleRequest;
  });
  res.json({ data });
});
exports.resolve = handle(async (req,res) => {
  const { action, requestId } = req.body;
  if (!["ACCEPTED","DECLINED","WITHDRAWN"].includes(action) || typeof requestId !== "string") throw fail(400,"Choose an action and current request.");
  if (action === "ACCEPTED") {
    const b = await require("../../services/venueLifecycle.service").rescheduleVenueBooking(req.params.id, [], req.user.id, requestId, { reviewToken: req.body.reviewToken, reason: req.body.reason });
    return res.json({ data: b.rescheduleRequest });
  }
  const data = await mongoose.connection.transaction(async session => {
    const b = await Booking.findOne({ _id: req.params.id, "rescheduleRequest.id": requestId, "rescheduleRequest.status": "PENDING" }).session(session);
    if (!b) throw fail(409,"Request is no longer pending.");
    if (action === "WITHDRAWN") { if (String(b.buyer) !== String(req.user.id)) throw fail(403,"Only the customer can withdraw."); }
    else {
      const venue = await Venue.findById(b.eventCenter).session(session).lean();
      await requireVenuePermission(req.user.id, venue, ["MANAGE_CALENDAR"]);
      const { requestedAvailability, conflictReason } = require("../../services/venueRescheduleConflict.service");
      const availability = requestedAvailability(b, venue);
      if (req.body.reason !== undefined && (typeof req.body.reason !== "string" || req.body.reason.length > 500))
        throw fail(400, "Enter a decline reason of up to 500 characters.");
      const reason = (req.body.reason || "").trim();
      if (!availability.hasConflict && !reason) throw fail(400, "Explain why you are declining this reschedule request.");
      // Keep the conflict explanation consistent with concurrent calendar edits.
      await Venue.updateOne({ _id: venue._id }, { $inc: { bookingVersion: 1 } }, { session });
      b.rescheduleRequest.resolutionCode = availability.hasConflict ? "UNAVAILABLE" : "ORGANISER_DECLINED";
      b.rescheduleRequest.resolutionReason = availability.hasConflict
        ? conflictReason(availability) + (reason ? " Organiser note: " + reason : "")
        : reason;
      b.rescheduleRequest.resolutionAvailability = availability.dates;
    }
    b.rescheduleRequest.status = action; b.rescheduleRequest.resolvedAt = new Date(); b.rescheduleRequest.resolvedBy = req.user.id;
    await b.save({ session });
    if (action === "DECLINED") {
      await require("../../services/venueRescheduleConflict.service").recordResolution(b, session, req.user.id);
      const { recordVenueActivity } = require("../../services/recordAudit.service");
      await recordVenueActivity({
        eventCenter: b.eventCenter,
        action: "RESCHEDULE_DECLINED",
        actorId: req.user.id,
        bookingId: String(b._id),
        guestName: b.guestDetails?.fullName || "",
        summary: `Declined reschedule request for booking ${b.ticketNumber || b._id}`,
        reason: b.rescheduleRequest.resolutionReason || "",
        req,
        session,
      });
    }
    if (action === "WITHDRAWN") {
      const venueDoc = await Venue.findById(b.eventCenter).select("coOrganisers").session(session).lean();
      const hostRecipients = [...new Set([b.organiser, ...(venueDoc?.coOrganisers || [])].filter(Boolean).map(String))]
        .filter(r => r !== String(req.user.id));
      await queueNotices(
        hostRecipients.map(recipient => ({
          key: `reschedule-result:${requestId}:${recipient}`,
          recipient,
          sender: req.user.id,
          type: "SYSTEM",
          title: "Date change withdrawn",
          message: "The guest withdrew their date change request. The original booking dates remain in place.",
          data: { screen: "VenueBookingOperations", bookingId: String(b._id), ticketId: String(b._id), venueId: String(b.eventCenter) },
        })),
        session,
      );
    } else {
      await queueNotices([{ key: `reschedule-result:${requestId}`, recipient: b.buyer, sender: req.user.id, type: "SYSTEM", title: "Date change " + action.toLowerCase(), message: (b.rescheduleRequest.resolutionReason ? b.rescheduleRequest.resolutionReason + " " : "") + "The original booking dates remain in place.", data: { screen: "TicketDetails", bookingId: String(b._id), ticketId: String(b._id), venueId: String(b.eventCenter) } }],session);
    }
    return b.rescheduleRequest;
  });
  res.json({ data });
});
