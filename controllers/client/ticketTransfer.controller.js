const crypto = require("crypto");
const mongoose = require("mongoose");
const UserEventTicket = require("../../models/client/userEventTicket.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const BookingAttendance = require("../../models/client/bookingAttendance.schema");
const TicketTransferRequest = require("../../models/client/ticketTransferRequest.schema");
const User = require("../../models/client/user.schema");
const { dispatchNotification, NOTIFICATION_TYPES, emailTemplates } = require("../../services/notification");
const Notification = require("../../models/client/notification.schema");
const { generateTicketNumber, generateQRPayload } = require("../../utils/qr");
const { bookingSessions } = require("../../services/bookingAttendance.service");

/**
 * Resolves immutable snapshot-first presentation and Lagos session timing for venue transfers.
 */
function resolveVenueTransferPresentation(ticket = {}, now = new Date()) {
  const snap = ticket?.venueSnapshot && typeof ticket.venueSnapshot === "object" ? ticket.venueSnapshot : {};
  const live = ticket?.eventCenter && typeof ticket.eventCenter === "object" ? ticket.eventCenter : {};
  const venueName = snap.venueName || live.venueName || "Venue";
  const location =
    snap.location?.city || snap.location?.addressString || snap.location?.street
      ? snap.location
      : live.location;
  const coverImage =
    snap.coverImage || snap.images?.[0]?.url || live.images?.[0]?.url || "";

  const sessions = bookingSessions(ticket);
  const nowMs = now.getTime();
  const hasStarted =
    sessions.length > 0
      ? sessions.some((s) => new Date(s.startsAt).getTime() <= nowMs)
      : false;
  const dates = Array.isArray(ticket?.selectedDates) ? ticket.selectedDates : [];
  const schedule = dates.length
    ? {
        startDate: dates[0].date,
        ...(dates.length > 1 ? { endDate: dates[dates.length - 1].date } : {}),
      }
    : null;

  return {
    venueName,
    location,
    coverImage,
    hasStarted,
    schedule,
  };
}

// ============================================================================
// HELPER: Get ticket model and owner field by category
// ============================================================================
function getModelInfo(ticketCategory) {
  if (ticketCategory === "USER_EVENT") {
    return { Model: UserEventTicket, ownerField: "owner", prefix: "MNB", qrType: "EVENT" };
  }
  return { Model: EventCenterBooking, ownerField: "buyer", prefix: "MNS", qrType: "EVENT_CENTER" };
}

function venueOwnerFilter(userId) {
  return {
    $or: [
      { buyer: userId, saleChannel: { $ne: "MERCHANT" } },
      { saleChannel: "MERCHANT", recipientUser: userId },
    ],
  };
}

function getEffectiveVenueOwnerId(booking) {
  if (!booking) return null;
  return booking.saleChannel === "MERCHANT" ? booking.recipientUser : booking.buyer;
}

function isEventTicketExpired(ticket, now = Date.now()) {
  const end = ticket?.validSchedule?.to || ticket?.eventSnapshot?.schedule?.endDate;
  if (!end) return false;
  const endMs = new Date(end).getTime();
  return !Number.isFinite(endMs) || endMs <= now;
}

async function hasVenueAttendedSession(bookingId, session = null) {
  const query = BookingAttendance.exists({
    bookingId: String(bookingId),
    status: "ATTENDED",
  });
  return Boolean(await (session ? query.session(session) : query));
}

// ============================================================================
// HELPER: Validate ticket ownership and status for initiating transfer
// ============================================================================
async function validateTicketForTransfer(ticketId, ticketCategory, senderId) {
  const { Model, ownerField } = getModelInfo(ticketCategory);

  if (ticketCategory === "USER_EVENT") {
    const ticket = await Model.findOne({
      _id: ticketId,
      owner: senderId,
      status: "UNREDEEMED",
    }).populate("eventId", "title status schedule occurrence").lean();

    if (!ticket) {
      const exists = await Model.findById(ticketId).select("owner status").lean();
      if (!exists) return { error: { status: 404, message: "Ticket not found." } };
      if (String(exists.owner) !== senderId) return { error: { status: 403, message: "You do not own this ticket." } };
      return { error: { status: 400, message: `Cannot transfer a ticket with status "${exists.status}".` } };
    }

    if (ticket.checkIn?.isCheckedIn || ticket.redeemedAt) {
      return { error: { status: 409, message: "Redeemed tickets cannot be transferred." } };
    }
    if (ticket.refundHold) {
      return { error: { status: 409, message: "Tickets on refund hold cannot be transferred." } };
    }
    if (ticket.eventId?.status === "CANCELLED") {
      return { error: { status: 409, message: "Cancelled event tickets cannot be transferred." } };
    }
    if (isEventTicketExpired(ticket)) {
      return { error: { status: 409, message: "Expired tickets cannot be transferred." } };
    }
    try { require("../../services/eventOccurrence.service").assertTicketOccurrence(ticket, ticket.eventId); }
    catch { return { error: { status: 409, message: "Expired tickets cannot be transferred." } }; }
    try { require("../../services/eventEntry.service").assertEntryOpen(ticket.eventId); }
    catch { return { error: { status: 409, message: "Tickets cannot be transferred after this event has ended or been cancelled." } }; }
    const eventTitle = ticket.eventSnapshot?.title || ticket.eventId?.title || "an event";
    return { ticket, eventTitle };
  } else {
    const ticket = await Model.findOne({
      _id: ticketId,
      ...venueOwnerFilter(senderId),
      status: { $in: ["ACTIVE", "CONFIRMED"] },
      paymentStatus: "COMPLETED",
    }).populate("eventCenter", "venueName").lean();

    if (!ticket) {
      const exists = await Model.findById(ticketId)
        .select("buyer recipientUser saleChannel status paymentStatus")
        .lean();
      if (!exists) return { error: { status: 404, message: "Booking not found." } };
      if (String(getEffectiveVenueOwnerId(exists) || "") !== String(senderId)) {
        return { error: { status: 403, message: "You do not own this booking." } };
      }
      if (exists.paymentStatus !== "COMPLETED") {
        return { error: { status: 409, message: "Only fully paid bookings can be transferred." } };
      }
      return { error: { status: 400, message: `Cannot transfer a booking with status "${exists.status}".` } };
    }
    if (!ticket.ticketNumber) {
      return { error: { status: 409, message: "Booking pass has not been issued yet and cannot be transferred." } };
    }
    if (ticket.checkIn?.isCheckedIn || (await hasVenueAttendedSession(ticket._id))) {
      return { error: { status: 409, message: "Redeemed or checked-in bookings cannot be transferred." } };
    }
    if (ticket.rescheduleCheckoutId) {
      return { error: { status: 409, message: "Finish or wait for your pending reschedule payment to expire before transferring this booking." } };
    }
    if (ticket.rescheduleRequest?.status === "PENDING") {
      return { error: { status: 409, message: "Withdraw your pending date-change request before transferring this booking." } };
    }
    if (ticket.paymentResolutionRequired || ticket.refund?.state) {
      return { error: { status: 409, message: "Bookings with an unresolved payment or refund cannot be transferred." } };
    }
    try {
      require("../../services/venueLifecycle.service").assertFutureBooking(ticket);
    } catch {
      return { error: { status: 409, message: "Bookings that have already started cannot be transferred." } };
    }

    const eventTitle =
      ticket.venueSnapshot?.venueName || ticket.eventCenter?.venueName || "a venue";
    return { ticket, eventTitle };
  }
}

// ============================================================================
// INITIATE TRANSFER
// Creates a transfer request. Does NOT change ticket ownership.
// ============================================================================
const initiateTransfer = async (req, res) => {
  const senderId = req.user.id;
  const { ticketId, ticketCategory, recipientEmail } = req.body;

  if (!ticketId || !ticketCategory || !recipientEmail) {
    return res.status(400).json({
      success: false,
      message: "ticketId, ticketCategory, and recipientEmail are required.",
    });
  }

  if (!["USER_EVENT", "EVENT_CENTER"].includes(ticketCategory)) {
    return res.status(400).json({
      success: false,
      message: "ticketCategory must be USER_EVENT or EVENT_CENTER.",
    });
  }

  try {
    // 1. Look up recipient
    const recipient = await User.findOne({
      email: recipientEmail.toLowerCase().trim(),
    })
      .select("_id firstName surname email")
      .lean();

    if (!recipient) {
      return res.status(404).json({
        success: false,
        message: "No registered user found with that email address.",
      });
    }

    if (String(recipient._id) === senderId) {
      return res.status(400).json({
        success: false,
        message: "You cannot transfer a ticket to yourself.",
      });
    }

    // 2. Fetch sender name
    const sender = await User.findById(senderId).select("firstName surname").lean();
    const senderName = `${sender?.firstName || ""} ${sender?.surname || ""}`.trim() || "Someone";

    // 3. Validate ticket
    const { ticket, eventTitle, error } = await validateTicketForTransfer(
      ticketId, ticketCategory, senderId
    );
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    // 4. Check for existing pending request on this ticket
    const existingRequest = await TicketTransferRequest.findOne({
      ticketId,
      status: "PENDING",
    }).lean();

    if (existingRequest) {
      return res.status(409).json({
        success: false,
        message: "There is already a pending transfer request for this ticket. Cancel it first before initiating a new one.",
      });
    }

    const transferRequest = await mongoose.connection.transaction(async session => {
      if (ticketCategory === "USER_EVENT") {
        if (isEventTicketExpired(ticket)) {
          throw Object.assign(new Error("Expired tickets cannot be transferred."), { statusCode: 409 });
        }
        const event = await require("../../models/client/event.schema").findOneAndUpdate({ _id: ticket.eventId?._id || ticket.eventId, status: { $in: ["LISTED", "UNLISTED"] } },
          { $inc: { saleVersion: 1 } }, { new: true, session });
        require("../../services/eventEntry.service").assertEntryOpen(event);
        require("../../services/eventOccurrence.service").assertTicketOccurrence(ticket, event);
        const current = await UserEventTicket.exists({
          _id: ticketId,
          owner: senderId,
          status: "UNREDEEMED",
          "checkIn.isCheckedIn": { $ne: true },
          redeemedAt: null,
          refundHold: { $ne: true },
          ticketNumber: ticket.ticketNumber,
        }).session(session);
        if (!current) throw Object.assign(new Error("Ticket changed. Refresh before requesting a transfer."), { statusCode: 409 });
      } else {
        if (await hasVenueAttendedSession(ticketId, session)) {
          throw Object.assign(new Error("Redeemed or checked-in bookings cannot be transferred."), { statusCode: 409 });
        }
        const current = await EventCenterBooking.exists({
          _id: ticketId,
          ...venueOwnerFilter(senderId),
          status: { $in: ["ACTIVE", "CONFIRMED"] },
          paymentStatus: "COMPLETED",
          ticketNumber: ticket.ticketNumber,
          "checkIn.isCheckedIn": { $ne: true },
          rescheduleCheckoutId: null,
          "rescheduleRequest.status": { $ne: "PENDING" },
          paymentResolutionRequired: { $ne: true },
          "refund.state": { $exists: false },
        }).session(session);
        if (!current) throw Object.assign(new Error("Booking changed. Refresh before requesting a transfer."), { statusCode: 409 });
      }
      const [request] = await TicketTransferRequest.create([{ sender: senderId, recipient: recipient._id, ticketId, ticketCategory }], { session });
      await require("../../services/refundNotifications.service").queueNotices([{
        key: `ticket-transfer-request:${request._id}`, recipient: recipient._id, sender: senderId,
        type: NOTIFICATION_TYPES.TICKET_TRANSFER_REQUEST, title: "Ticket transfer request",
        message: `${senderName} wants to transfer a ticket for ${eventTitle} to you. Open your transfers to accept or decline.`,
        data: { screen: "TransferReview", requestId: String(request._id) },
      }], session);
      return request;
    });
    const recipientName = `${recipient.firstName || ""} ${recipient.surname || ""}`.trim() || recipient.email;

    res.status(201).json({
      success: true,
      message: `Transfer request sent to ${recipientName}. They will be notified to accept or decline.`,
      data: {
        requestId: transferRequest._id,
        recipient: { id: recipient._id, name: recipientName, email: recipient.email },
      },
    });
  } catch (error) {
    console.error("[INITIATE TRANSFER ERROR]", error);
    res.status(error.statusCode || (error.code === 11000 ? 409 : 500)).json({ success: false, message: error.statusCode ? error.message : error.code === 11000 ? "A transfer request is already pending for this ticket." : "Server error initiating transfer." });
  }
};

// ============================================================================
// ACCEPT TRANSFER
// Recipient accepts — ownership transfers, new QR generated.
// ============================================================================
const acceptTransfer = async (req, res) => {
  const userId = req.user.id;
  const { requestId } = req.params;

  try {
    const outcome = await mongoose.connection.transaction(async session => {
      const request = await TicketTransferRequest.findOneAndUpdate({ _id: requestId, recipient: userId, status: "PENDING" },
        { $set: { status: "ACCEPTED" } }, { new: true, session });
      if (!request) throw Object.assign(new Error("Transfer is unavailable or no longer pending."), { statusCode: 409 });
      const { Model, ownerField, prefix, qrType } = getModelInfo(request.ticketCategory);
      const statusFilter = request.ticketCategory === "USER_EVENT"
        ? {
            status: "UNREDEEMED",
            "checkIn.isCheckedIn": { $ne: true },
            redeemedAt: null,
            refundHold: { $ne: true },
          }
        : {
            status: { $in: ["ACTIVE", "CONFIRMED"] },
            paymentStatus: "COMPLETED",
            ticketNumber: { $type: "string", $ne: "" },
            "checkIn.isCheckedIn": { $ne: true },
            rescheduleCheckoutId: null,
            "rescheduleRequest.status": { $ne: "PENDING" },
            paymentResolutionRequired: { $ne: true },
            "refund.state": { $exists: false },
          };
      const senderOwnershipFilter =
        request.ticketCategory === "USER_EVENT"
          ? { owner: request.sender }
          : venueOwnerFilter(request.sender);
      const ticket = await Model.findOne({ _id: request.ticketId, ...senderOwnershipFilter, ...statusFilter }).session(session).lean();
      if (!ticket) throw Object.assign(new Error("Ticket was used, cancelled, has a pending date change, or was transferred. Refresh your transfers."), { statusCode: 409 });
      const entityId = request.ticketCategory === "USER_EVENT" ? ticket.eventId : ticket.eventCenter;
      if (request.ticketCategory === "USER_EVENT") {
        const event = await require("../../models/client/event.schema").findOneAndUpdate({ _id: entityId, status: { $in: ["LISTED", "UNLISTED"] } },
          { $inc: { saleVersion: 1 } }, { new: true, session });
        require("../../services/eventEntry.service").assertEntryOpen(event);
        require("../../services/eventOccurrence.service").assertTicketOccurrence(ticket, event);
        if (isEventTicketExpired(ticket)) {
          throw Object.assign(new Error("Expired tickets cannot be transferred."), { statusCode: 409 });
        }
      } else {
        if (await hasVenueAttendedSession(request.ticketId, session)) {
          throw Object.assign(new Error("Redeemed or checked-in bookings cannot be transferred."), { statusCode: 409 });
        }
        require("../../services/venueLifecycle.service").assertFutureBooking(ticket);
      }
      const newTicketNumber = generateTicketNumber(prefix);
      const newQrPayload = generateQRPayload(newTicketNumber, entityId, qrType);
      const recipient = await User.findById(userId)
        .select("firstName surname email phoneNumber")
        .session(session)
        .lean();
      const changes = {
        [ownerField]: userId,
        ticketNumber: newTicketNumber,
        qrPayload: newQrPayload,
      };
      if (request.ticketCategory === "USER_EVENT") {
        changes.walkInBuyer = false;
        if (recipient) {
          Object.assign(changes, {
            "guestDetails.fullName": `${recipient.firstName || ""} ${recipient.surname || ""}`.trim(),
            "guestDetails.email": recipient.email || "",
            "guestDetails.phoneNumber": recipient.phoneNumber || "",
          });
        }
      } else {
        if (!ticket.originalBuyer) {
          changes.originalBuyer = getEffectiveVenueOwnerId(ticket) || ticket.buyer;
        }
        if (!ticket.originalGuestDetails?.fullName && ticket.guestDetails) {
          changes.originalGuestDetails = ticket.guestDetails;
        }
        changes.recipientUser = ticket.saleChannel === "MERCHANT" ? userId : null;
        if (recipient) {
          Object.assign(changes, {
            "guestDetails.fullName": `${recipient.firstName || ""} ${recipient.surname || ""}`.trim(),
            "guestDetails.email": recipient.email || "",
            "guestDetails.phoneNumber": recipient.phoneNumber || "",
          });
        }
      }
      const transferEntry = {
        fromUser: request.sender,
        toUser: userId,
        transferredAt: new Date(),
        previousTicketNumber: ticket.ticketNumber,
        ...(ticket.qrPayload
          ? { previousQrHash: crypto.createHash("sha256").update(ticket.qrPayload).digest("hex") }
          : {}),
      };
      const updatedTicket = await Model.findOneAndUpdate({ _id: request.ticketId, ticketNumber: ticket.ticketNumber, ...senderOwnershipFilter, ...statusFilter },
        { $set: changes, $push: { transferHistory: transferEntry } }, { new: true, session });
      if (!updatedTicket) throw Object.assign(new Error("Ticket changed. Refresh before accepting again."), { statusCode: 409 });
      const { recordEventActivity, recordVenueActivity } = require("../../services/recordAudit.service");
      if (request.ticketCategory === "USER_EVENT") {
        await recordEventActivity({
          event: entityId,
          action: "TICKET_TRANSFERRED",
          actorId: userId,
          actorRole: "GUEST",
          ticketNumber: newTicketNumber,
          tierName: ticket.ticketName || "",
          summary: `Transferred ticket ${ticket.ticketNumber} → ${newTicketNumber}`,
          metadata: { fromUser: request.sender, toUser: userId, previousTicketNumber: ticket.ticketNumber },
          session,
        });
      } else {
        await recordVenueActivity({
          eventCenter: entityId,
          action: "BOOKING_TRANSFERRED",
          actorId: userId,
          actorRole: "GUEST",
          bookingId: String(request.ticketId),
          summary: `Transferred venue booking pass ${ticket.ticketNumber} → ${newTicketNumber}`,
          metadata: { fromUser: request.sender, toUser: userId, previousTicketNumber: ticket.ticketNumber },
          session,
        });
      }
      if (request.ticketCategory !== "USER_EVENT") {
        const Operations = require("../../models/client/bookingOperations.schema");
        await Operations.updateOne(
          { _id: `${entityId}:${request.ticketId}` },
          { $set: { customerId: userId } },
          { session },
        );
      }
      await require("../../services/refundNotifications.service").queueNotices([{
        key: `ticket-transfer-accepted:${request._id}`, recipient: request.sender, sender: userId,
        type: NOTIFICATION_TYPES.TICKET_TRANSFER_ACCEPTED, title: "Ticket transfer accepted",
        message: "The recipient accepted your ticket transfer. Ownership and the ticket code have been updated.",
        data: { screen: "TransferDetails", requestId: String(request._id) },
      }], session);
      return { request, newTicketNumber, updatedTicket };
    });
    const { request, newTicketNumber, updatedTicket } = outcome;

    res.status(200).json({
      success: true,
      message: "Ticket successfully transferred to you.",
      data: {
        ticketId: updatedTicket._id,
        newTicketNumber,
        qrRotated: true,
      },
    });
  } catch (error) {
    console.error("[ACCEPT TRANSFER ERROR]", error);
    res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : "Server error accepting transfer." });
  }
};

// ============================================================================
// DECLINE TRANSFER
// Recipient declines the transfer request.
// ============================================================================
const declineTransfer = async (req, res) => {
  const userId = req.user.id;
  const { requestId } = req.params;

  try {
    const request = await TicketTransferRequest.findOneAndUpdate(
      { _id: requestId, recipient: userId, status: "PENDING" },
      { status: "DECLINED" },
      { new: true }
    );

    if (!request) {
      const exists = await TicketTransferRequest.findById(requestId).select("recipient status").lean();
      if (!exists) return res.status(404).json({ success: false, message: "Transfer request not found." });
      if (String(exists.recipient) !== userId) return res.status(403).json({ success: false, message: "This request is not for you." });
      return res.status(400).json({ success: false, message: `Request is no longer pending (status: ${exists.status}).` });
    }

    // Notify sender
    const recipient = await User.findById(userId).select("firstName surname").lean();
    const recipientName = `${recipient?.firstName || ""} ${recipient?.surname || ""}`.trim();
    await dispatchNotification({
      recipient: request.sender,
      sender: userId,
      type: NOTIFICATION_TYPES.TICKET_TRANSFER_DECLINED,
      title: "Transfer Declined ❌",
      message: `${recipientName} declined your ticket transfer request.`,
      referenceId: request._id,
      referenceType: "TicketTransferRequest",
      data: {
        screen: "TransferDetails",
        requestId: String(request._id),
      },
    });

    res.status(200).json({
      success: true,
      message: "Transfer request declined.",
    });
  } catch (error) {
    console.error("[DECLINE TRANSFER ERROR]", error);
    res.status(500).json({ success: false, message: "Server error declining transfer." });
  }
};

// ============================================================================
// CANCEL TRANSFER
// Sender cancels their pending transfer request.
// ============================================================================
const cancelTransfer = async (req, res) => {
  const senderId = req.user.id;
  const { requestId } = req.params;

  try {
    const request = await TicketTransferRequest.findOneAndUpdate(
      {
        _id: requestId,
        sender: senderId,
        status: "PENDING",
      },
      {
        $set: { status: "CANCELLED" },
      },
      { new: true }
    );

    if (!request) {
      const exists = await TicketTransferRequest.findById(requestId).select("sender status").lean();
      if (!exists) return res.status(404).json({ success: false, message: "Transfer request not found." });
      if (String(exists.sender) !== senderId) return res.status(403).json({ success: false, message: "You did not initiate this transfer." });
      return res.status(400).json({ success: false, message: `Request is no longer pending (status: ${exists.status}).` });
    }

    try {
      const senderUser = await User.findById(senderId).select("firstName surname").lean();
      const senderName = `${senderUser?.firstName || ""} ${senderUser?.surname || ""}`.trim() || "The sender";
      await dispatchNotification({
        recipient: request.recipient,
        sender: senderId,
        type: NOTIFICATION_TYPES.TICKET_TRANSFER_CANCELLED,
        title: "Ticket transfer cancelled",
        message: `${senderName} cancelled the pending ticket transfer request.`,
        referenceId: request._id,
        referenceType: "TicketTransferRequest",
        data: { screen: "TransferDetails", requestId: String(request._id) },
      });
    } catch (notifyErr) {
      console.error("[CANCEL TRANSFER NOTIFY ERROR]", notifyErr?.message || notifyErr);
    }

    res.status(200).json({
      success: true,
      message: "Transfer request cancelled.",
    });
  } catch (error) {
    console.error("[CANCEL TRANSFER ERROR]", error);
    res.status(500).json({ success: false, message: "Server error cancelling transfer." });
  }
};

// ============================================================================
// GET PENDING TRANSFERS (RECEIVED)
// Returns pending transfer requests for the current user (as recipient).
// Checks at query time if event has started — treats as expired if so.
// ============================================================================
const getPendingTransfers = async (req, res) => {
  const userId = req.user.id;

  try {
    const requests = await TicketTransferRequest.find({
      recipient: userId,
      status: "PENDING",
    })
      .populate("sender", "firstName surname profilePicture")
      .sort({ createdAt: -1 })
      .lean();

    // Enrich with ticket info and check expiry
    const enriched = [];
    const expiredIds = [];

    for (const request of requests) {
      let ticket;
      let eventTitle = "";
      let ticketName = "";
      let schedule = null;

      if (request.ticketCategory === "USER_EVENT") {
        ticket = await UserEventTicket.findById(request.ticketId)
          .select("eventSnapshot ticketSnapshot ticketName status eventId occurrence validSchedule owner refundHold checkIn redeemedAt")
          .populate("eventId", "status schedule occurrence")
          .lean();
        eventTitle = ticket?.eventSnapshot?.title || "Event";
        ticketName = ticket?.ticketSnapshot?.name || ticket?.ticketName || "Ticket";
        // A list read must not cancel a request using a stale snapshot. Admission
        // and transfer acceptance share the current occurrence/end-time rules.
        if (
          !ticket ||
          ["REDEEMED", "CANCELLED", "EXPIRED"].includes(ticket.status) ||
          ticket.checkIn?.isCheckedIn ||
          ticket.redeemedAt ||
          isEventTicketExpired(ticket) ||
          ticket.eventId?.status === "CANCELLED"
        ) {
          expiredIds.push(request._id);
          continue;
        }
        if (
          ticket.status !== "UNREDEEMED" ||
          ticket.refundHold ||
          String(ticket.owner) !== String(request.sender?._id || request.sender)
        ) {
          continue;
        }
        try {
          require("../../services/eventEntry.service").assertEntryOpen(ticket.eventId);
          require("../../services/eventOccurrence.service").assertTicketOccurrence(ticket, ticket.eventId);
        } catch {
          expiredIds.push(request._id);
          continue;
        }
        schedule = {
          startDate: ticket.validSchedule?.from || ticket.eventId?.schedule?.from || ticket.eventSnapshot?.schedule?.startDate,
          endDate: ticket.validSchedule?.to || ticket.eventId?.schedule?.to || ticket.eventSnapshot?.schedule?.endDate,
        };
      } else {
        ticket = await EventCenterBooking.findById(request.ticketId)
          .select("venueSnapshot eventCenter selectedDates bookingUnit status checkIn buyer recipientUser saleChannel")
          .populate("eventCenter", "venueName")
          .lean();
        if (!ticket || String(getEffectiveVenueOwnerId(ticket) || "") !== String(request.sender?._id || request.sender)) {
          continue;
        }
        const venuePres = resolveVenueTransferPresentation(ticket);
        eventTitle = venuePres.venueName;
        ticketName = "Venue Booking";
        schedule = venuePres.schedule;
        if (
          venuePres.hasStarted ||
          ticket?.checkIn?.isCheckedIn ||
          ["CANCELLED", "COMPLETED", "EXPIRED"].includes(ticket.status) ||
          (await hasVenueAttendedSession(ticket._id))
        ) {
          expiredIds.push(request._id);
          continue;
        }
      }

      // Check if ticket still valid
      if (!ticket || ticket.status === "REDEEMED" || ticket.status === "CANCELLED") {
        expiredIds.push(request._id);
        continue;
      }

      enriched.push({
        ...request,
        eventTitle,
        ticketName,
        schedule,
      });
    }

    // Mark expired requests
    if (expiredIds.length > 0) {
      await TicketTransferRequest.updateMany(
        { _id: { $in: expiredIds }, status: "PENDING" },
        { status: "CANCELLED" }
      );
    }

    res.status(200).json({
      success: true,
      data: enriched,
    });
  } catch (error) {
    console.error("[GET PENDING TRANSFERS ERROR]", error);
    res.status(500).json({ success: false, message: "Server error fetching pending transfers." });
  }
};

// ============================================================================
// GET SENT TRANSFER REQUESTS
// Returns pending transfer requests initiated by the current user.
// ============================================================================
const getSentTransferRequests = async (req, res) => {
  const senderId = req.user.id;

  try {
    const requests = await TicketTransferRequest.find({
      sender: senderId,
      status: "PENDING",
    })
      .populate("recipient", "firstName surname email profilePicture")
      .sort({ createdAt: -1 })
      .lean();

    // Enrich with ticket info
    const enriched = [];
    for (const request of requests) {
      let eventTitle = "";
      let ticketName = "";

      if (request.ticketCategory === "USER_EVENT") {
        const ticket = await UserEventTicket.findById(request.ticketId)
          .select("eventSnapshot ticketSnapshot ticketName")
          .lean();
        eventTitle = ticket?.eventSnapshot?.title || "Event";
        ticketName = ticket?.ticketSnapshot?.name || ticket?.ticketName || "Ticket";
      } else {
        const ticket = await EventCenterBooking.findById(request.ticketId)
          .select("venueSnapshot eventCenter")
          .populate("eventCenter", "venueName")
          .lean();
        eventTitle =
          ticket?.venueSnapshot?.venueName ||
          ticket?.eventCenter?.venueName ||
          "Venue";
        ticketName = "Venue Booking";
      }

      enriched.push({ ...request, eventTitle, ticketName });
    }

    res.status(200).json({
      success: true,
      data: enriched,
    });
  } catch (error) {
    console.error("[GET SENT TRANSFERS ERROR]", error);
    res.status(500).json({ success: false, message: "Server error fetching sent transfers." });
  }
};

// ============================================================================
// GET TRANSFER HISTORY
// Returns the transfer audit trail for a ticket.
// ============================================================================
const getTransferHistory = async (req, res) => {
  const userId = req.user.id;
  const { ticketId } = req.params;
  const { ticketCategory } = req.query;

  if (!ticketCategory || !["USER_EVENT", "EVENT_CENTER"].includes(ticketCategory)) {
    return res.status(400).json({
      success: false,
      message: "ticketCategory query param is required (USER_EVENT or EVENT_CENTER).",
    });
  }

  try {
    const { Model } = getModelInfo(ticketCategory);
    const accessOr =
      ticketCategory === "USER_EVENT"
        ? [
            { owner: userId },
            { "transferHistory.fromUser": userId },
            { "transferHistory.toUser": userId },
          ]
        : [
            { buyer: userId, saleChannel: { $ne: "MERCHANT" } },
            { saleChannel: "MERCHANT", recipientUser: userId },
            { "transferHistory.fromUser": userId },
            { "transferHistory.toUser": userId },
          ];
    const selectFields =
      ticketCategory === "USER_EVENT"
        ? "transferHistory ticketNumber owner"
        : "transferHistory ticketNumber buyer recipientUser saleChannel";

    const ticket = await Model.findOne({
      _id: ticketId,
      $or: accessOr,
    })
      .select(selectFields)
      .populate("transferHistory.fromUser", "firstName surname email")
      .populate("transferHistory.toUser", "firstName surname email")
      .lean();

    if (!ticket) {
      return res.status(404).json({ success: false, message: "Ticket not found." });
    }

    const isCurrentOwner =
      ticketCategory === "USER_EVENT"
        ? String(ticket.owner) === String(userId)
        : String(getEffectiveVenueOwnerId(ticket) || "") === String(userId);

    res.status(200).json({
      success: true,
      data: {
        ...(isCurrentOwner ? { currentTicketNumber: ticket.ticketNumber } : {}),
        transfers: ticket.transferHistory || [],
      },
    });
  } catch (error) {
    console.error("[GET TRANSFER HISTORY ERROR]", error);
    res.status(500).json({ success: false, message: "Server error fetching transfer history." });
  }
};

// ============================================================================
// GET TRANSFER REQUEST DETAILS
// Returns details of a specific transfer request (for the review screen).
// ============================================================================
const getTransferRequestDetails = async (req, res) => {
  const userId = req.user.id;
  const { requestId } = req.params;

  try {
    const request = await TicketTransferRequest.findOne({
      _id: requestId,
      $or: [{ recipient: userId }, { sender: userId }],
    })
      .populate("sender", "firstName surname email profilePicture")
      .populate("recipient", "firstName surname email profilePicture")
      .lean();

    if (!request) {
      return res.status(404).json({ success: false, message: "Transfer request not found." });
    }

    // Enrich with ticket info
    let ticket;
    let eventTitle = "";
    let ticketName = "";
    let ticketDetails = {};

    let ticketTransferable = true;
    let ticketUnavailableReason = null;

    if (request.ticketCategory === "USER_EVENT") {
      ticket = await UserEventTicket.findById(request.ticketId)
        .select("eventSnapshot ticketSnapshot ticketName ticketNumber status owner validSchedule checkIn redeemedAt refundHold occurrence eventId")
        .populate("eventId", "status schedule occurrence")
        .lean();
      eventTitle = ticket?.eventSnapshot?.title || "Event";
      ticketName = ticket?.ticketSnapshot?.name || ticket?.ticketName || "Ticket";
      ticketDetails = {
        schedule: {
          startDate: ticket?.validSchedule?.from || ticket?.eventSnapshot?.schedule?.startDate,
          endDate: ticket?.validSchedule?.to || ticket?.eventSnapshot?.schedule?.endDate,
        },
        location: ticket?.eventSnapshot?.location,
        coverImage: ticket?.eventSnapshot?.coverImage,
        price: ticket?.ticketSnapshot?.price,
        ...(String(ticket?.owner) === String(userId) ? { ticketNumber: ticket.ticketNumber } : {}),
        status: ticket?.status,
      };
      if (!ticket) {
        ticketTransferable = false;
        ticketUnavailableReason = "This ticket is no longer available.";
      } else if (ticket.status === "REDEEMED" || ticket.checkIn?.isCheckedIn || ticket.redeemedAt) {
        ticketTransferable = false;
        ticketUnavailableReason = "Redeemed tickets cannot be transferred.";
      } else if (ticket.status === "CANCELLED" || ticket.eventId?.status === "CANCELLED") {
        ticketTransferable = false;
        ticketUnavailableReason = "Cancelled event tickets cannot be transferred.";
      } else if (ticket.status === "EXPIRED" || isEventTicketExpired(ticket)) {
        ticketTransferable = false;
        ticketUnavailableReason = "Expired tickets cannot be transferred.";
      } else if (ticket.refundHold) {
        ticketTransferable = false;
        ticketUnavailableReason = "Tickets on refund hold cannot be transferred.";
      } else {
        try {
          require("../../services/eventEntry.service").assertEntryOpen(ticket.eventId);
          require("../../services/eventOccurrence.service").assertTicketOccurrence(ticket, ticket.eventId);
        } catch {
          ticketTransferable = false;
          ticketUnavailableReason = "This ticket is expired or no longer valid for transfer.";
        }
      }
    } else {
      ticket = await EventCenterBooking.findById(request.ticketId)
        .select(
          "venueSnapshot eventCenter selectedDates bookingUnit ticketNumber status paymentStatus checkIn refund paymentResolutionRequired rescheduleCheckoutId rescheduleRequest totalPrice buyer recipientUser saleChannel",
        )
        .populate("eventCenter", "venueName images location")
        .lean();
      const venuePres = resolveVenueTransferPresentation(ticket);
      eventTitle = venuePres.venueName;
      ticketName = "Venue Booking";
      ticketDetails = {
        schedule: venuePres.schedule,
        location: venuePres.location,
        coverImage: venuePres.coverImage,
        price: ticket?.totalPrice,
        ...(String(getEffectiveVenueOwnerId(ticket) || "") === String(userId) ? { ticketNumber: ticket.ticketNumber } : {}),
        status: ticket?.status,
      };
      if (!ticket) {
        ticketTransferable = false;
        ticketUnavailableReason = "This booking is no longer available.";
      } else if (ticket.status === "CANCELLED") {
        ticketTransferable = false;
        ticketUnavailableReason = "Cancelled bookings cannot be transferred.";
      } else if (ticket.checkIn?.isCheckedIn || (await hasVenueAttendedSession(ticket._id))) {
        ticketTransferable = false;
        ticketUnavailableReason = "Redeemed or checked-in bookings cannot be transferred.";
      } else if (["COMPLETED", "EXPIRED"].includes(ticket.status) || venuePres.hasStarted) {
        ticketTransferable = false;
        ticketUnavailableReason = "Expired or started bookings cannot be transferred.";
      } else if (ticket.paymentStatus !== "COMPLETED" || !["ACTIVE", "CONFIRMED"].includes(ticket.status)) {
        ticketTransferable = false;
        ticketUnavailableReason = "This booking is not eligible for transfer.";
      } else if (ticket.paymentResolutionRequired || ticket.refund?.state) {
        ticketTransferable = false;
        ticketUnavailableReason = "Bookings with an unresolved payment or refund cannot be transferred.";
      } else if (ticket.rescheduleCheckoutId || ticket.rescheduleRequest?.status === "PENDING") {
        ticketTransferable = false;
        ticketUnavailableReason = "Finish or withdraw pending reschedule changes before transferring this booking.";
      }
    }

    res.status(200).json({
      success: true,
      data: {
        ...request,
        eventTitle,
        ticketName,
        ticketDetails,
        ticketTransferable,
        ticketUnavailableReason,
      },
    });
  } catch (error) {
    console.error("[GET TRANSFER REQUEST DETAILS ERROR]", error);
    res.status(500).json({ success: false, message: "Server error fetching request details." });
  }
};

module.exports = {
  resolveVenueTransferPresentation,
  initiateTransfer,
  acceptTransfer,
  declineTransfer,
  cancelTransfer,
  getPendingTransfers,
  getSentTransferRequests,
  getTransferHistory,
  getTransferRequestDetails,
};
