const mongoose = require("mongoose");
const UserEventTicket = require("../../models/client/userEventTicket.schema");
const Ticket = require("../../models/client/eventTicketType.schema");
const Event = require("../../models/client/event.schema");
const CoOrganiserInvitation = require("../../models/client/coOrganiserInvitation.schema");
const StaffInvitation = require("../../models/client/staffInvitation.schema");
const { generateTicketNumber, generateQRPayload, verifyQRPayload } = require("../../utils/qr");
const {
  TRANSFERRED_QR_CODE,
  TRANSFERRED_QR_MESSAGE,
  assertQrPayloadMatchesTicket,
  findTransferredEventTicketByOldNumber,
  recordTransferredQrRejection,
} = require("../../services/ticketQrSecurity.service");

/**
 * Check if a user is authorized to scan/verify tickets for an event.
 * Owner: always has access
 * Co-organiser: SCAN_TICKET or ALL_ACCESS
 * Staff: SCAN_TICKET
 */
async function authorizeScanAccess(userId, eventId) {
  const event = await Event.findById(eventId).select("createdBy").lean();
  if (!event) return { authorized: false, error: "Event not found." };

  if (String(event.createdBy) === userId) return { authorized: true };

  const coOrganiserInvite = await CoOrganiserInvitation.findOne({
    coOrganiser: userId,
    host: event.createdBy,
    status: "ACCEPTED",
    "listings.listingId": event._id,
    permissions: { $in: ["SCAN_TICKET", "ALL_ACCESS"] },
  }).lean();
  if (coOrganiserInvite) return { authorized: true };

  const staffInvite = await StaffInvitation.findOne({
    staff: userId,
    organiser: event.createdBy,
    status: "ACCEPTED",
    "listings.listingId": event._id,
    permissions: { $in: ["SCAN_TICKET", "ALL_ACCESS"] },
  }).lean();
  if (staffInvite) return { authorized: true };

  return { authorized: false, error: "Not authorized to scan tickets for this event." };
}

// ============================================================================
// GET MY TICKETS
// ============================================================================
const getMyTickets = async (req, res) => {
  const userId = req.user.id;

  try {
    const tickets = await UserEventTicket.find({
      owner: userId,
      $or: [
        { saleChannel: { $ne: "MERCHANT" } },
        { walkInBuyer: { $ne: true } },
        { issuedBy: { $ne: userId } },
      ],
    })
      .populate("eventId", "title status images schedule location")
      .populate("ticketTypeId", "name price")
      .sort({ createdAt: -1 })
      .lean(); // .lean() for read-only performance

    res.status(200).json({
      success: true,
      data: tickets,
    });
  } catch (error) {
    console.error("[GET MY TICKETS ERROR]", error);
    res.status(500).json({ success: false, message: "Server error fetching tickets" });
  }
};

// ============================================================================
// GET TICKET DETAILS
// ============================================================================
const getTicketDetails = async (req, res) => {
  const { id } = req.params;
  const userId = req.user.id;

  try {
    const ticket = await UserEventTicket.findOne({ _id: id, owner: userId })
      .populate("eventId")
      .populate("ticketTypeId")
      .populate(
        "bookingId",
        "_id buyer recipientUser guestDetails settlementModel currency subtotalAmount totalAmount platformFeeAmount organiserPayoutAmount items paymentStatus refund",
      );

    if (!ticket) {
      return res.status(404).json({ success: false, message: "Ticket not found" });
    }

    const rawObj = ticket.toObject();
    const populatedBooking =
      rawObj.bookingId && typeof rawObj.bookingId === "object"
        ? rawObj.bookingId
        : null;
    const isOriginalOrderParty =
      !populatedBooking ||
      String(populatedBooking.buyer) === String(userId) ||
      (rawObj.saleChannel === "MERCHANT" &&
        String(populatedBooking.recipientUser || "") === String(userId));
    if (!isOriginalOrderParty && rawObj.guestDetails) {
      const hasTransferHistory =
        Array.isArray(rawObj.transferHistory) &&
        rawObj.transferHistory.length > 0;
      const bookingGuest = populatedBooking.guestDetails || {};
      const matchesBookingGuest =
        (bookingGuest.email && rawObj.guestDetails.email === bookingGuest.email) ||
        (bookingGuest.phoneNumber &&
          rawObj.guestDetails.phoneNumber === bookingGuest.phoneNumber);
      if (!hasTransferHistory || matchesBookingGuest) {
        delete rawObj.guestDetails;
      }
    }
    const escrowRefund = rawObj.escrowRefund
      ? {
          ...rawObj.escrowRefund,
          hasReceipt: Boolean(rawObj.escrowRefund.receipt?.uploadedAt),
          receipt: rawObj.escrowRefund.receipt?.uploadedAt
            ? {
                format: rawObj.escrowRefund.receipt.format,
                uploadedAt: rawObj.escrowRefund.receipt.uploadedAt,
              }
            : undefined,
        }
      : undefined;

    res.status(200).json({
      success: true,
      data: {
        ...rawObj,
        bookingId: populatedBooking?._id || rawObj.bookingId,
        escrowRefund,
        bookingSummary:
          isOriginalOrderParty && populatedBooking
            ? {
                _id: populatedBooking._id,
                buyer: populatedBooking.buyer,
                settlementModel: populatedBooking.settlementModel,
                currency: populatedBooking.currency,
                totalAmount: populatedBooking.totalAmount,
                platformFeeAmount: populatedBooking.platformFeeAmount,
                organiserPayoutAmount: populatedBooking.organiserPayoutAmount,
                paymentStatus: populatedBooking.paymentStatus,
                refund: populatedBooking.refund,
              }
            : null,
      },
    });
  } catch (error) {
    console.error("[GET TICKET DETAILS ERROR]", error);
    res.status(500).json({ success: false, message: "Server error fetching ticket details" });
  }
};

// ============================================================================
// CREATE TICKETS FOR BOOKING
// Called internally after successful payment verification.
// Designed for high throughput — batches DB writes, minimizes round trips.
// ============================================================================
const createTicketsForBooking = async (booking, session = null) => {
  try {
    const userEventTickets = [];

    // 1. Fetch Event for Snapshot (single DB call)
    const event = await Event.findById(booking.eventId)
      .session(session)
      .populate("createdBy", "firstName surname email phoneNumber")
      .lean();
    if (!event) throw new Error("Event not found for snapshotting");

    const eventSnapshot = {
      title: event.title,
      shortDescription: event.shortDescription,
      coverImage: event.images?.[0]?.url || "",
      eventType: event.eventType,
      organiser: {
        name: `${event.createdBy?.firstName || ""} ${event.createdBy?.surname || ""}`.trim() || "Munasaba Organiser",
        email: event.createdBy?.email || "",
        phoneNumber: event.createdBy?.phoneNumber || "",
      },
      location: {
        addressString: event.location?.addressString || "",
        street: event.location?.street || "",
        building: event.location?.building || "",
        area: event.location?.area || "",
        city: event.location?.city || "",
        state: event.location?.state || event.location?.district || "",
        postcode: event.location?.postcode || "",
        country: event.location?.country || "",
        countryCode: event.location?.countryCode || "",
        coordinates: {
          latitude: event.location?.coordinates?.latitude,
          longitude: event.location?.coordinates?.longitude,
        },
      },
      performers: (event.performers || []).map((p) => ({
        name: p.name || "",
        role: p.role || "",
      })),
      schedule: {
        startDate: event.schedule?.from || event.schedule?.startDate || new Date(),
        endDate: event.schedule?.to || event.schedule?.endDate || new Date(),
      },
      arrivalGuide: {
        notes: event.arrivalGuide?.notes,
        parking: event.arrivalGuide?.parking,
        checkInInstructions: event.arrivalGuide?.checkInInstructions,
      },
    };

    // 2. Batch-fetch all ticket types in one query (avoids N+1)
    const mongoose = require("mongoose");
    const ticketTypeIds = (booking.items || [])
      .map((item) => item.ticketId)
      .filter((id) => mongoose.isValidObjectId(id))
      .map((id) => new mongoose.Types.ObjectId(id));
    const ticketTypes = await Ticket.find({ _id: { $in: ticketTypeIds } }).session(session).lean();
    const ticketTypeMap = {};
    ticketTypes.forEach((tt) => {
      ticketTypeMap[tt._id.toString()] = tt;
    });

    // 3. Build all ticket documents
    for (const item of booking.items) {
      const ticketType = ticketTypeMap[item.ticketId.toString()];
      if (!ticketType) continue;

      // soldQuantity is already atomically incremented at booking creation time.
      // No additional inventory update needed here.

      const ticketSnapshot = {
        name: ticketType.name,
        description: ticketType.description,
        additionalInstruction: ticketType.additionalInstruction,
        ticketType: ticketType.ticketType,
        price: {
          amount: (item.pricePerUnit || 0) / 100,
          currency: ticketType.currency?.code || "NGN",
          symbol: ticketType.currency?.symbol || "₦",
        },
      };

      // Create N individual tickets based on quantity
      for (let i = 0; i < item.quantity; i++) {
        const ticketNumber = generateTicketNumber();
        const qrPayload = generateQRPayload(ticketNumber, booking.eventId, "EVENT");

        userEventTickets.push({
          bookingId: booking._id,
          occurrence: booking.occurrence || 0,
          validSchedule: event.schedule,
          eventId: booking.eventId,
          ticketTypeId: item.ticketId,
          owner: booking.recipientUser || booking.buyer,
          issuedBy: booking.issuedBy || null,
          saleChannel: booking.saleChannel || "ONLINE",
          walkInBuyer: Boolean(booking.walkInBuyer),
          guestDetails: booking.guestDetails
            ? {
                fullName: booking.guestDetails.fullName,
                email: booking.guestDetails.email,
                phoneNumber: booking.guestDetails.phoneNumber,
              }
            : undefined,
          ticketName: item.name,
          ticketNumber,
          qrPayload,
          status: "UNREDEEMED",
          eventSnapshot,
          ticketSnapshot,
        });
      }
    }

    // 4. Execute bulk insert for tickets
    const savedTickets = userEventTickets.length > 0
      ? await UserEventTicket.insertMany(userEventTickets, { ordered: true, session })
      : [];

    return savedTickets;
  } catch (error) {
    console.error("[CREATE TICKETS FOR BOOKING ERROR]", error);
    throw error;
  }
};

// ============================================================================
// VALIDATE TICKET (FOR ENTRY CONTROL)
// Uses atomic findOneAndUpdate to prevent race conditions when
// multiple scanners hit the same ticket simultaneously.
// Supports both QR payload (signed) and plain ticket number (manual).
// ============================================================================
const validateTicket = async (req, res) => {
  const { ticketNumber, qrPayload } = req.body;
  const staffId = req.user.id;

  try {
    let lookupTicketNumber = ticketNumber;

    // If QR payload is provided, verify signature first (tamper-proofing)
    if (qrPayload) {
      const { valid, data } = verifyQRPayload(qrPayload);
      if (!valid) {
        return res.status(400).json({
          success: false,
          message: "Invalid or tampered QR code. This ticket may be forged.",
        });
      }
      lookupTicketNumber = data.tn;
    }

    if (!lookupTicketNumber) {
      return res.status(400).json({
        success: false,
        message: "Ticket number or QR payload is required.",
      });
    }

    // Ownership check: verify caller is authorised to scan for this event
    const existingTicket = await UserEventTicket.findOne({ ticketNumber: lookupTicketNumber })
      .select("eventId ticketNumber ticketName qrPayload")
      .lean();

    if (!existingTicket) {
      const transferred = await findTransferredEventTicketByOldNumber(lookupTicketNumber);
      if (transferred) {
        const transferAuth = await authorizeScanAccess(req.user.id, transferred.eventId);
        if (transferAuth.authorized) {
          recordTransferredQrRejection({
            ticketType: "EVENT",
            ticket: transferred,
            presentedTicketNumber: lookupTicketNumber,
            actorId: staffId,
            req,
          });
          return res.status(409).json({
            success: false,
            code: TRANSFERRED_QR_CODE,
            message: TRANSFERRED_QR_MESSAGE,
          });
        }
      }
      return res.status(404).json({
        success: false,
        message: "Ticket not found. Please check the code and try again.",
      });
    }

    const auth = await authorizeScanAccess(req.user.id, existingTicket.eventId);
    if (!auth.authorized) {
      return res.status(403).json({ success: false, message: auth.error });
    }

    const qrMatch = assertQrPayloadMatchesTicket(qrPayload, existingTicket);
    if (!qrMatch.ok) {
      recordTransferredQrRejection({
        ticketType: "EVENT",
        ticket: existingTicket,
        presentedTicketNumber: lookupTicketNumber,
        actorId: staffId,
        reason: "QR_INVALIDATED",
        req,
      });
      return res.status(qrMatch.status).json({
        success: false,
        code: qrMatch.code,
        message: qrMatch.message,
      });
    }

    const event = await Event.findById(existingTicket.eventId).select("status").lean();
    if (event?.status === "CANCELLED") {
      return res.status(400).json({ success: false, message: "This event has been cancelled. Entry is not permitted." });
    }

    const ticket = await require("../../services/eventEntry.service").checkInEventTicket({
      eventId: existingTicket.eventId, ticketNumber: lookupTicketNumber, qrPayload, actor: staffId, method: qrPayload ? "QR" : "MANUAL",
    });

    if (!ticket) {
      // Check why it failed — ticket doesn't exist, or already redeemed?
      const failedTicket = await UserEventTicket.findOne({
        ticketNumber: lookupTicketNumber,
      }).select("eventId status redeemedAt ticketName").lean();

      if (!failedTicket) {
        return res.status(404).json({
          success: false,
          message: "Ticket not found. Please check the code and try again.",
        });
      }

      const ticketEventId = failedTicket.eventId || existingTicket.eventId;

      if (failedTicket.status === "REDEEMED") {
        const { recordEventActivity } = require("../../services/recordAudit.service");
        recordEventActivity({
          event: ticketEventId,
          action: "SCAN_REJECTED",
          actorId: staffId,
          summary: `Rejected duplicate scan for ${lookupTicketNumber} (${failedTicket.ticketName})`,
          ticketNumber: lookupTicketNumber,
          tierName: failedTicket.ticketName,
          reason: "DUPLICATE_ENTRY",
          req,
        }).catch(() => { });
        return res.status(409).json({
          success: false,
          message: "⚠️ DUPLICATE ENTRY — This ticket has already been used.",
          data: {
            redeemedAt: failedTicket.redeemedAt,
            ticketName: failedTicket.ticketName,
          },
        });
      }

      if (failedTicket.status === "CANCELLED") {
        const { recordEventActivity } = require("../../services/recordAudit.service");
        recordEventActivity({
          event: ticketEventId,
          action: "SCAN_REJECTED",
          actorId: staffId,
          summary: `Rejected cancelled ticket scan for ${lookupTicketNumber}`,
          ticketNumber: lookupTicketNumber,
          tierName: failedTicket.ticketName,
          reason: "TICKET_CANCELLED",
          req,
        }).catch(() => { });
        return res.status(400).json({
          success: false,
          message: "This ticket has been cancelled and cannot be used for entry.",
        });
      }

      return res.status(400).json({
        success: false,
        message: `Ticket status: ${failedTicket.status}`,
      });
    }

    // Success — entry granted (EventActivity + checkInHistory already recorded transactionally in checkInEventTicket)

    res.status(200).json({
      success: true,
      message: "✅ Ticket validated — Welcome to the event!",
      data: {
        ticketNumber: ticket.ticketNumber,
        ticketName: ticket.ticketSnapshot?.name || ticket.ticketName,
        ticketPerks: ticket.ticketSnapshot?.description || "",
        additionalInstruction: ticket.ticketSnapshot?.additionalInstruction || "",
        ownerName:
          ticket.guestDetails?.fullName ||
          (ticket.owner ? `${ticket.owner.firstName} ${ticket.owner.surname}` : "Guest"),
        eventTitle: ticket.eventSnapshot?.title,
        checkedInAt: ticket.checkIn?.checkedInAt,
      },
    });
  } catch (error) {
    console.error("[VALIDATE TICKET ERROR]", error);
    res.status(error.statusCode || 500).json({
      success: false,
      ...(error.code ? { code: error.code } : {}),
      ...(error.startsAt ? { startsAt: error.startsAt } : {}),
      message: error.statusCode ? error.message : "Server error during ticket validation.",
    });
  }
};

// ============================================================================
// UNDO CHECK-IN / REVERT REDEMPTION
// Allows authorized gate staff / organisers to revert an accidental check-in
// back to UNREDEEMED status.
// ============================================================================
const uncheckInTicket = async (req, res) => {
  const { ticketNumber, qrPayload } = req.body;
  const staffId = req.user.id;

  try {
    let lookupTicketNumber = ticketNumber;

    if (qrPayload) {
      const { valid, data } = verifyQRPayload(qrPayload);
      if (!valid) {
        return res.status(400).json({
          success: false,
          message: "Invalid or tampered QR code.",
        });
      }
      lookupTicketNumber = data.tn;
    }

    if (!lookupTicketNumber) {
      return res.status(400).json({
        success: false,
        message: "Ticket number or QR payload is required.",
      });
    }

    const existingTicket = await UserEventTicket.findOne({ ticketNumber: lookupTicketNumber })
      .select("eventId ticketNumber ticketName qrPayload status occurrence validSchedule eventSnapshot.schedule redeemedAt redeemedBy checkIn")
      .lean();

    if (!existingTicket) {
      const transferred = await findTransferredEventTicketByOldNumber(lookupTicketNumber);
      if (transferred) {
        const transferAuth = await authorizeScanAccess(staffId, transferred.eventId);
        if (transferAuth.authorized) {
          recordTransferredQrRejection({
            ticketType: "EVENT",
            ticket: transferred,
            presentedTicketNumber: lookupTicketNumber,
            actorId: staffId,
            req,
          });
          return res.status(409).json({
            success: false,
            code: TRANSFERRED_QR_CODE,
            message: TRANSFERRED_QR_MESSAGE,
          });
        }
      }
      return res.status(404).json({
        success: false,
        message: "Ticket not found.",
      });
    }

    const auth = await authorizeScanAccess(staffId, existingTicket.eventId);
    if (!auth.authorized) {
      return res.status(403).json({ success: false, message: auth.error });
    }

    const qrMatch = assertQrPayloadMatchesTicket(qrPayload, existingTicket);
    if (!qrMatch.ok) {
      recordTransferredQrRejection({
        ticketType: "EVENT",
        ticket: existingTicket,
        presentedTicketNumber: lookupTicketNumber,
        actorId: staffId,
        reason: "QR_INVALIDATED",
        req,
      });
      return res.status(qrMatch.status).json({
        success: false,
        code: qrMatch.code,
        message: qrMatch.message,
      });
    }

    const event = await Event.findById(existingTicket.eventId).select("status").lean();
    if (!event || ["CANCELLED", "COMPLETED"].includes(event.status)) {
      return res.status(400).json({ success: false, message: "Check-in cannot be changed for a cancelled or unavailable event." });
    }

    if (existingTicket.status !== "REDEEMED") {
      return res.status(400).json({
        success: false,
        message: `Cannot revert check-in. Current ticket status is ${existingTicket.status}.`,
      });
    }

    const uncheckReason =
      typeof req.body?.reason === "string" && req.body.reason.trim()
        ? req.body.reason.trim().slice(0, 500)
        : "Reverted check-in";

    // Atomic update from REDEEMED back to UNREDEEMED with preserved checkInHistory & transactional EventActivity
    const ticket = await require("mongoose").connection.transaction(async session => {
      const activeEvent = await Event.findOneAndUpdate(
        { _id: existingTicket.eventId, status: { $nin: ["CANCELLED", "COMPLETED"] } },
        { $inc: { saleVersion: 1 } }, { new: true, session });
      if (!activeEvent || (activeEvent.occurrence || 0) !== (existingTicket.occurrence || 0)) return null;
      require("../../services/eventEntry.service").assertEntryOpen(activeEvent);
      require("../../services/eventOccurrence.service").assertTicketOccurrence(existingTicket, activeEvent);
      const { resolveActorContext, recordEventActivity } = require("../../services/recordAudit.service");
      const actorCtx = await resolveActorContext({
        actorId: staffId,
        listing: activeEvent,
        listingType: "Event",
        listingId: existingTicket.eventId,
        req,
        session,
      });
      const prevCheckedInAt = existingTicket.checkIn?.checkedInAt || existingTicket.redeemedAt || null;
      const prevCheckedInBy = existingTicket.checkIn?.checkedInBy || existingTicket.redeemedBy || null;
      const prevMethod = existingTicket.checkIn?.method || "";

      const reverted = await UserEventTicket.findOneAndUpdate(
        {
          ticketNumber: lookupTicketNumber,
          status: "REDEEMED",
          ...(qrPayload ? { $or: [{ qrPayload }, { qrPayload: { $exists: false } }, { qrPayload: null }] } : {}),
        },
        {
          $set: {
            status: "UNREDEEMED",
            "checkIn.isCheckedIn": false,
          },
          $unset: {
            redeemedAt: 1,
            redeemedBy: 1,
            "checkIn.checkedInAt": 1,
            "checkIn.checkedInBy": 1,
            "checkIn.method": 1,
          },
          $push: {
            checkInHistory: {
              action: "UNCHECKED_IN",
              actor: staffId,
              actorRole: actorCtx.actorRole,
              actorSnapshot: actorCtx.actorSnapshot,
              method: prevMethod,
              reason: uncheckReason,
              previousCheckedInAt: prevCheckedInAt,
              previousCheckedInBy: prevCheckedInBy,
              at: new Date(),
            },
          },
        },
        { new: true, session }
      ).populate("owner", "firstName surname email");

      if (reverted) {
        const guestLabel =
          reverted.guestDetails?.fullName ||
          (reverted.owner
            ? `${reverted.owner.firstName || ""} ${reverted.owner.surname || reverted.owner.lastName || ""}`.trim()
            : "Guest");
        await recordEventActivity({
          event: existingTicket.eventId,
          eventDoc: activeEvent,
          action: "TICKET_UNCHECKED_IN",
          actorId: staffId,
          actorRole: actorCtx.actorRole,
          summary: `Reverted check-in for ${guestLabel} (${reverted.ticketName})`,
          ticketNumber: reverted.ticketNumber,
          tierName: reverted.ticketName,
          guestName: guestLabel,
          reason: uncheckReason,
          previousValue: {
            checkedInAt: prevCheckedInAt,
            checkedInBy: prevCheckedInBy,
            method: prevMethod,
          },
          req,
          session,
        });
      }
      return reverted;
    });

    if (!ticket) {
      return res.status(409).json({
        success: false,
        message: "Failed to revert check-in. Ticket is no longer in redeemed status.",
      });
    }

    res.status(200).json({
      success: true,
      message: "Check-in reverted successfully. Ticket is now unredeemed.",
      data: {
        ticketNumber: ticket.ticketNumber,
        ticketName: ticket.ticketName,
        status: ticket.status,
        ownerName:
          ticket.guestDetails?.fullName ||
          (ticket.owner
            ? `${ticket.owner.firstName} ${ticket.owner.surname || ticket.owner.lastName || ""}`.trim()
            : "Guest"),
      },
    });
  } catch (error) {
    console.error("[UNCHECK-IN TICKET ERROR]", error);
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
    res.status(500).json({
      success: false,
      message: "Failed to revert check-in. Please try again.",
    });
  }
};


// ============================================================================
// GET EVENT CHECK-IN STATS (Analytics for organisers)
// ============================================================================
const getEventCheckInStats = async (req, res) => {
  const { eventId } = req.params;

  try {
    // Authorization check: only event owner/co-organiser/staff can view stats
    const auth = await authorizeScanAccess(req.user.id, eventId);
    if (!auth.authorized) {
      return res.status(403).json({ success: false, message: auth.error });
    }

    const [total, redeemed, unredeemed, cancelled] = await Promise.all([
      UserEventTicket.countDocuments({ eventId }),
      UserEventTicket.countDocuments({ eventId, status: "REDEEMED" }),
      UserEventTicket.countDocuments({ eventId, status: "UNREDEEMED" }),
      UserEventTicket.countDocuments({ eventId, status: "CANCELLED" }),
    ]);

    res.status(200).json({
      success: true,
      data: {
        total,
        redeemed,
        unredeemed,
        cancelled,
        checkInRate: total > 0 ? ((redeemed / total) * 100).toFixed(1) + "%" : "0%",
      },
    });
  } catch (error) {
    console.error("[CHECK-IN STATS ERROR]", error);
    res.status(500).json({ success: false, message: "Server error fetching stats" });
  }
};

/**
 * VERIFY TICKET (NON-DESTRUCTIVE LOOKUP)
 * Returns ticket info without marking it as redeemed.
 */
const verifyTicket = async (req, res) => {
  const { ticketNumber, qrPayload } = req.body;

  try {
    let lookupTicketNumber = ticketNumber;

    if (qrPayload) {
      const { valid, data } = verifyQRPayload(qrPayload);
      if (!valid) {
        return res.status(400).json({ success: false, message: "Invalid or tampered QR code." });
      }
      lookupTicketNumber = data.tn;
    }

    if (!lookupTicketNumber) {
      return res.status(400).json({ success: false, message: "Ticket number required." });
    }

    const ticket = await UserEventTicket.findOne({ ticketNumber: lookupTicketNumber })
      .populate("owner", "firstName surname email phoneNumber")
      .populate("eventId", "title status schedule occurrence coverImage startDateTime venue location")
      .populate("ticketTypeId", "name price");

    if (!ticket) {
      const transferred = await findTransferredEventTicketByOldNumber(lookupTicketNumber);
      if (transferred) {
        const transferAuth = await authorizeScanAccess(req.user.id, transferred.eventId);
        if (transferAuth.authorized) {
          recordTransferredQrRejection({
            ticketType: "EVENT",
            ticket: transferred,
            presentedTicketNumber: lookupTicketNumber,
            actorId: req.user.id,
            req,
          });
          return res.status(409).json({
            success: false,
            code: TRANSFERRED_QR_CODE,
            message: TRANSFERRED_QR_MESSAGE,
          });
        }
      }
      return res.status(404).json({ success: false, message: "Ticket not found." });
    }

    const auth = await authorizeScanAccess(req.user.id, ticket.eventId?._id || ticket.eventId);
    if (!auth.authorized) {
      return res.status(403).json({ success: false, message: auth.error });
    }

    const qrMatch = assertQrPayloadMatchesTicket(qrPayload, ticket);
    if (!qrMatch.ok) {
      recordTransferredQrRejection({
        ticketType: "EVENT",
        ticket: {
          _id: ticket._id,
          eventId: ticket.eventId?._id || ticket.eventId,
          ticketNumber: ticket.ticketNumber,
          ticketName: ticket.ticketName,
        },
        presentedTicketNumber: lookupTicketNumber,
        actorId: req.user.id,
        reason: "QR_INVALIDATED",
        req,
      });
      return res.status(qrMatch.status).json({
        success: false,
        code: qrMatch.code,
        message: qrMatch.message,
      });
    }

    const isWalkIn = Boolean(ticket.walkInBuyer && ticket.guestDetails?.fullName);
    const guestName = isWalkIn
      ? ticket.guestDetails.fullName
      : ticket.owner
        ? `${ticket.owner.firstName || ""} ${ticket.owner.surname || ""}`.trim() || ticket.guestDetails?.fullName || "Guest"
        : ticket.guestDetails?.fullName || "Guest";
    const guestEmail = isWalkIn
      ? ticket.guestDetails?.email
      : ticket.owner?.email || ticket.guestDetails?.email;
    const guestPhone = isWalkIn
      ? ticket.guestDetails?.phoneNumber
      : ticket.owner?.phoneNumber || ticket.guestDetails?.phoneNumber;

    res.status(200).json({
      success: true,
      data: {
        ticketNumber: ticket.ticketNumber,
        ticketName: ticket.ticketSnapshot?.name || ticket.ticketName,
        ticketPerks: ticket.ticketSnapshot?.description || "",
        additionalInstruction: ticket.ticketSnapshot?.additionalInstruction || "",
        ticketType: ticket.ticketSnapshot?.ticketType || "",
        guestName,
        guestEmail,
        guestPhone,
        eventTitle: ticket.eventSnapshot?.title || ticket.eventId?.title,
        status: ticket.status,
        eventStatus: ticket.eventId?.status,
        eventDate: ticket.validSchedule?.from || ticket.eventSnapshot?.schedule?.startDate || ticket.eventId?.schedule?.from,
        ...require("../../services/eventEntry.service").ticketEntryPreview(ticket, ticket.eventId),
        isCheckedIn: ticket.checkIn?.isCheckedIn,
        checkedInAt: ticket.checkIn?.checkedInAt,
        price: ticket.ticketSnapshot?.price || ticket.ticketTypeId?.price,
        type: "EVENT"
      }
    });
  } catch (error) {
    console.error("[VERIFY TICKET ERROR]", error);
    res.status(500).json({ success: false, message: "Server error during verification." });
  }
};

const submitTransferredEscrowBankDetails = async (req, res) => {
  try {
    const { id } = req.params;
    const { bankCode, bankName, accountNumber } = req.body || {};
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid ticket ID." });
    }
    const cleanBankCode = String(bankCode || "").trim();
    const cleanAccountNumber = String(accountNumber || "").replace(/\D/g, "");
    if (!cleanBankCode || !cleanAccountNumber) {
      return res.status(400).json({
        success: false,
        message: "Bank code and account number are required.",
      });
    }

    const ticket = await UserEventTicket.findOne({ _id: id, owner: req.user.id });
    if (!ticket) {
      return res.status(404).json({ success: false, message: "Ticket not found." });
    }
    if (ticket.escrowRefund?.required !== true) {
      return res.status(409).json({
        success: false,
        message: "Only transferred tickets on cancelled escrow events require bank details.",
      });
    }
    if (ticket.escrowRefund.status === "SETTLED") {
      return res.status(409).json({
        success: false,
        message: "This transferred ticket refund has already been settled.",
      });
    }
    if (["TRANSFER_OTP_REQUIRED", "TRANSFER_PENDING"].includes(ticket.escrowRefund.status)) {
      return res.status(409).json({
        success: false,
        message: "A Paystack transfer is already in progress for this refund.",
      });
    }
    const currency = String(ticket.escrowRefund.currency || "NGN").toUpperCase();
    if (currency === "NGN" && cleanAccountNumber.length !== 10) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid 10-digit NGN account number.",
      });
    }

    let resolvedAccount;
    try {
      const { getPaymentGateway } = require("../../services/payment");
      resolvedAccount = await getPaymentGateway().resolveBankAccount(
        cleanAccountNumber,
        cleanBankCode,
      );
    } catch {
      return res.status(400).json({
        success: false,
        message: "Could not verify bank account details. Check the account number and selected bank.",
      });
    }
    const resolvedAccountName = String(resolvedAccount?.account_name || "").trim();
    if (!resolvedAccountName) {
      return res.status(400).json({
        success: false,
        message: "Could not resolve bank account holder name.",
      });
    }

    ticket.escrowRefund.bankDetails = {
      bankName: String(bankName || cleanBankCode).trim(),
      bankCode: cleanBankCode,
      accountName: resolvedAccountName,
      accountNumber: String(resolvedAccount?.account_number || cleanAccountNumber).trim(),
      submittedAt: new Date(),
    };
    ticket.escrowRefund.status = "PENDING_MANAGEMENT_TRANSFER";
    if (ticket.escrowRefund.paystackTransfer) {
      ticket.escrowRefund.paystackTransfer.recipientCode = undefined;
      ticket.escrowRefund.paystackTransfer.lastError = "";
    }
    await ticket.save();

    return res.json({
      success: true,
      message: "Bank details saved. Munasaba management will transfer your refund and upload the receipt.",
      data: ticket.escrowRefund,
    });
  } catch (error) {
    console.error("[SUBMIT TRANSFERRED ESCROW BANK DETAILS]", error);
    return res.status(500).json({
      success: false,
      message: "Could not save refund bank details.",
    });
  }
};

const getTransferredEscrowRefundReceipt = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid ticket ID." });
    }
    const ticket = await UserEventTicket.findOne({ _id: id, owner: req.user.id })
      .select("+escrowRefund.receipt.publicId")
      .lean();
    if (!ticket) {
      return res.status(404).json({ success: false, message: "Ticket not found." });
    }
    const receipt = ticket.escrowRefund?.receipt;
    if (!receipt?.publicId) {
      return res.status(404).json({
        success: false,
        message: "No refund transfer receipt has been uploaded yet.",
      });
    }
    const { getSignedReceiptUrl } = require("../../services/management/settlementReceipt.service");
    const url = getSignedReceiptUrl(receipt);
    res.set("Cache-Control", "no-store");
    return res.json({
      success: true,
      data: {
        url,
        uploadedAt: receipt.uploadedAt,
        settlementReference: ticket.escrowRefund.settlementReference || "",
      },
    });
  } catch (error) {
    console.error("[GET TRANSFERRED ESCROW REFUND RECEIPT]", error);
    return res.status(500).json({
      success: false,
      message: "Could not load refund receipt.",
    });
  }
};

module.exports = {
  getMyTickets,
  getTicketDetails,
  submitTransferredEscrowBankDetails,
  getTransferredEscrowRefundReceipt,
  createTicketsForBooking,
  validateTicket,
  uncheckInTicket,
  verifyTicket,
  getEventCheckInStats,
};
