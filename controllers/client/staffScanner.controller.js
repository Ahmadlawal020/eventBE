const UserEventTicket = require("../../models/client/userEventTicket.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const StaffInvitation = require("../../models/client/staffInvitation.schema");
const { verifyQRPayload } = require("../../utils/qr");
const {
  TRANSFERRED_QR_CODE,
  TRANSFERRED_QR_MESSAGE,
  assertQrPayloadMatchesTicket,
  findTransferredEventTicketByOldNumber,
  findTransferredVenueBookingByOldNumber,
  recordTransferredQrRejection,
} = require("../../services/ticketQrSecurity.service");
const { logActivity } = require("./staffDashboard.controller");

/**
 * Verify staff permissions for scanning tickets for a specific listing
 */
const checkStaffScannerPermission = async (staffId, listingId, listingType) => {
  const staffInvite = await StaffInvitation.findOne({
    staff: staffId,
    "listings.listingId": listingId,
    status: "ACCEPTED",
  });

  if (!staffInvite) {
    return { hasPermission: false, message: "You are not assigned to this listing." };
  }

  const hasScanPermission =
    staffInvite.permissions.includes("SCAN_TICKET") ||
    staffInvite.permissions.includes("ALL_ACCESS");
  if (!hasScanPermission) {
    return { hasPermission: false, message: "You do not have permission to scan tickets for this listing." };
  }

  // Ensure listingType matches the assignment
  const listingEntry = staffInvite.listings.find((l) => l.listingId.toString() === listingId);
  if (!listingEntry) {
    return { hasPermission: false, message: "Listing assignment not found." };
  }

  // Normalize both to PascalCase for comparison
  const normalizeType = (t) => t.toLowerCase() === "event" ? "Event" : "EventCenter";
  const assignedType = normalizeType(listingEntry.listingType);
  const requestedType = normalizeType(listingType);

  if (assignedType !== requestedType) {
    return { hasPermission: false, message: "Listing type mismatch." };
  }

  return { hasPermission: true };
};

/**
 * Verify a ticket (Non-destructive lookup for Staff)
 */
const verifyTicketStaff = async (req, res) => {
  let { listingId, listingType } = req.params;
  const { ticketNumber, qrPayload } = req.body;
  const staffId = req.user.id;

  // Normalize listingType to lowercase for consistent comparison
  listingType = listingType.toLowerCase();

  try {
    const permCheck = await checkStaffScannerPermission(staffId, listingId, listingType);
    if (!permCheck.hasPermission) {
      return res.status(403).json({ success: false, message: permCheck.message });
    }

    let lookupTicketNumber = ticketNumber;

    if (qrPayload) {
      const { valid, data } = verifyQRPayload(qrPayload);
      if (!valid) {
        return res.status(400).json({ success: false, message: "Invalid or tampered QR code." });
      }
      lookupTicketNumber = data.tn;

      // Make sure the QR code belongs to this listing
      const payloadListingId = data.eid || data.ecid;
      if (payloadListingId && payloadListingId !== listingId) {
        return res.status(400).json({ success: false, message: "This ticket does not belong to the currently active listing." });
      }
    }

    if (!lookupTicketNumber) {
      return res.status(400).json({ success: false, message: "Ticket number required." });
    }

    if (listingType === "event") {
      const ticket = await UserEventTicket.findOne({ ticketNumber: lookupTicketNumber })
        .populate("owner", "firstName surname email phoneNumber")
        .populate("eventId", "title status schedule occurrence");

      if (!ticket) {
        const transferred = await findTransferredEventTicketByOldNumber(lookupTicketNumber, listingId);
        if (transferred) {
          recordTransferredQrRejection({
            ticketType: "EVENT",
            ticket: transferred,
            presentedTicketNumber: lookupTicketNumber,
            actorId: staffId,
            actorRole: "STAFF",
            req,
          });
          return res.status(409).json({
            success: false,
            code: TRANSFERRED_QR_CODE,
            message: TRANSFERRED_QR_MESSAGE,
          });
        }
        return res.status(404).json({ success: false, message: "Ticket not found." });
      }

      const eventIdStr = (ticket.eventId?._id || ticket.eventId)?.toString();
      if (eventIdStr !== listingId) {
        return res.status(400).json({ success: false, message: "This ticket does not belong to the currently active event." });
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
          actorId: staffId,
          actorRole: "STAFF",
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

      return res.status(200).json({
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
          eventDate: ticket.validSchedule?.from || ticket.eventSnapshot?.schedule?.startDate,
          status: ticket.status,
          eventStatus: ticket.eventId?.status,
          ...require("../../services/eventEntry.service").ticketEntryPreview(ticket, ticket.eventId),
          isCheckedIn: ticket.checkIn?.isCheckedIn,
          checkedInAt: ticket.checkIn?.checkedInAt,
          type: "EVENT"
        }
      });
    } else if (listingType === "event-center") {
      const ticket = await EventCenterBooking.findOne({ ticketNumber: lookupTicketNumber })
        .populate("buyer", "firstName surname email phoneNumber")
        .populate("eventCenter", "venueName capacity checkIn checkOut");

      if (!ticket) {
        const transferred = await findTransferredVenueBookingByOldNumber(lookupTicketNumber, listingId);
        if (transferred) {
          recordTransferredQrRejection({
            ticketType: "EVENT_CENTER",
            ticket: transferred,
            presentedTicketNumber: lookupTicketNumber,
            actorId: staffId,
            actorRole: "STAFF",
            req,
          });
          return res.status(409).json({
            success: false,
            code: TRANSFERRED_QR_CODE,
            message: TRANSFERRED_QR_MESSAGE,
          });
        }
        return res.status(404).json({ success: false, message: "Booking pass not found." });
      }

      const venueIdStr = (ticket.eventCenter?._id || ticket.eventCenter)?.toString();
      if (venueIdStr !== listingId) {
        return res.status(400).json({ success: false, message: "This booking pass does not belong to the currently active event center." });
      }

      const qrMatch = assertQrPayloadMatchesTicket(qrPayload, ticket);
      if (!qrMatch.ok) {
        recordTransferredQrRejection({
          ticketType: "EVENT_CENTER",
          ticket: {
            _id: ticket._id,
            eventCenter: ticket.eventCenter?._id || ticket.eventCenter,
            ticketNumber: ticket.ticketNumber,
          },
          presentedTicketNumber: lookupTicketNumber,
          actorId: staffId,
          actorRole: "STAFF",
          reason: "QR_INVALIDATED",
          req,
        });
        return res.status(qrMatch.status).json({
          success: false,
          code: qrMatch.code,
          message: qrMatch.message,
        });
      }

      const currentCheckIn = await require("../../services/bookingAttendance.service").currentSessionCheckIn(ticket, listingId);
      const outstandingBalanceMinor = Math.max(
        0,
        Number(ticket.rescheduleSettlement?.outstandingBalanceMinor || 0)
      );
      return res.status(200).json({
        success: true,
        data: {
          ticketNumber: ticket.ticketNumber,
          guestName: ticket.buyer ? `${ticket.buyer.firstName} ${ticket.buyer.surname}` : ticket.guestDetails?.fullName || "Guest",
          guestEmail: ticket.buyer?.email || ticket.guestDetails?.email,
          guestPhone: ticket.buyer?.phoneNumber || ticket.guestDetails?.phoneNumber,
          venueName: ticket.venueSnapshot?.venueName || ticket.eventCenter?.venueName,
          liveVenueName: ticket.eventCenter?.venueName || "",
          bookedCapacity: ticket.venueSnapshot?.capacity?.max ?? ticket.eventCenter?.capacity?.max ?? null,
          bookedCheckIn: ticket.venueSnapshot?.checkIn || ticket.eventCenter?.checkIn || null,
          bookedCheckOut: ticket.venueSnapshot?.checkOut || ticket.eventCenter?.checkOut || null,
          duration: ticket.duration,
          bookingUnit: ticket.bookingUnit,
          outstandingBalanceMinor,
          outstandingCurrency: ticket.rescheduleSettlement?.currency || ticket.totalPrice?.currency || "NGN",
          selectedDates: ticket.selectedDates,
          status: ticket.status,
          paymentStatus: ticket.paymentStatus,
          isCheckedIn: currentCheckIn.isCheckedIn,
          checkedInAt: currentCheckIn.checkedInAt,
          canCheckIn: currentCheckIn.canCheckIn,
          entryReason: currentCheckIn.entryReason,
          entryClosed: currentCheckIn.entryClosed,
          attendanceSummary: currentCheckIn.summary,
          sessions: currentCheckIn.sessions,
          refundHold: Boolean(
            ticket.rescheduleCheckoutId ||
            ticket.paymentResolutionRequired ||
            ticket.refund?.state,
          ),
          type: "EVENT_CENTER"
        }
      });
    } else {
      return res.status(400).json({ success: false, message: "Invalid listing type." });
    }
  } catch (error) {
    console.error("[STAFF VERIFY TICKET ERROR]", error);
    res.status(500).json({ success: false, message: "Server error during verification." });
  }
};

/**
 * Validate and Check-in a ticket (Destructive operation for Staff)
 */
const validateTicketStaff = async (req, res) => {
  let { listingId, listingType } = req.params;
  const { ticketNumber, qrPayload } = req.body;
  const staffId = req.user.id;

  // Normalize listingType to lowercase for consistent comparison
  listingType = listingType.toLowerCase();

  try {
    const permCheck = await checkStaffScannerPermission(staffId, listingId, listingType);
    if (!permCheck.hasPermission) {
      return res.status(403).json({ success: false, message: permCheck.message });
    }

    let lookupTicketNumber = ticketNumber;

    if (qrPayload) {
      const { valid, data } = verifyQRPayload(qrPayload);
      if (!valid) {
        return res.status(400).json({ success: false, message: "Invalid or tampered QR code. This ticket may be forged." });
      }
      lookupTicketNumber = data.tn;

      // Make sure the QR code belongs to this listing
      const payloadListingId = data.eid || data.ecid;
      if (payloadListingId && payloadListingId !== listingId) {
        return res.status(400).json({ success: false, message: "This ticket does not belong to the currently active listing." });
      }
    }

    if (!lookupTicketNumber) {
      return res.status(400).json({ success: false, message: "Ticket number or QR payload is required." });
    }

    if (listingType === "event") {
      const ticket = await require("../../services/eventEntry.service").checkInEventTicket({
        eventId: listingId, ticketNumber: lookupTicketNumber, qrPayload, actor: staffId, method: qrPayload ? "QR" : "MANUAL",
      });

      if (!ticket) {
        const existingTicket = await UserEventTicket.findOne({
          ticketNumber: lookupTicketNumber,
        }).select("status redeemedAt ticketName eventId qrPayload").lean();

        if (!existingTicket) {
          const transferred = await findTransferredEventTicketByOldNumber(lookupTicketNumber, listingId);
          if (transferred) {
            recordTransferredQrRejection({
              ticketType: "EVENT",
              ticket: transferred,
              presentedTicketNumber: lookupTicketNumber,
              actorId: staffId,
              actorRole: "STAFF",
              req,
            });
            return res.status(409).json({
              success: false,
              code: TRANSFERRED_QR_CODE,
              message: TRANSFERRED_QR_MESSAGE,
            });
          }
          return res.status(404).json({ success: false, message: "Ticket not found. Please check the code and try again." });
        }

        if (existingTicket.eventId.toString() !== listingId) {
          return res.status(400).json({ success: false, message: "This ticket does not belong to the currently active event." });
        }

        const qrMatch = assertQrPayloadMatchesTicket(qrPayload, existingTicket);
        if (!qrMatch.ok) {
          recordTransferredQrRejection({
            ticketType: "EVENT",
            ticket: { ...existingTicket, ticketNumber: lookupTicketNumber },
            presentedTicketNumber: lookupTicketNumber,
            actorId: staffId,
            actorRole: "STAFF",
            reason: "QR_INVALIDATED",
            req,
          });
          return res.status(qrMatch.status).json({
            success: false,
            code: qrMatch.code,
            message: qrMatch.message,
          });
        }

        if (existingTicket.status === "REDEEMED") {
          const { recordEventActivity } = require("../../services/recordAudit.service");
          recordEventActivity({
            event: listingId,
            action: "SCAN_REJECTED",
            actorId: staffId,
            actorRole: "STAFF",
            summary: `Staff scanner rejected duplicate scan for ${lookupTicketNumber}`,
            ticketNumber: lookupTicketNumber,
            tierName: existingTicket.ticketName,
            reason: "DUPLICATE_ENTRY",
            req,
          }).catch(() => { });
          return res.status(409).json({
            success: false,
            message: "⚠️ DUPLICATE ENTRY — This ticket has already been used.",
            data: {
              redeemedAt: existingTicket.redeemedAt,
              ticketName: existingTicket.ticketName,
            },
          });
        }

        if (existingTicket.status === "CANCELLED") {
          const { recordEventActivity } = require("../../services/recordAudit.service");
          recordEventActivity({
            event: listingId,
            action: "SCAN_REJECTED",
            actorId: staffId,
            actorRole: "STAFF",
            summary: `Staff scanner rejected cancelled ticket ${lookupTicketNumber}`,
            ticketNumber: lookupTicketNumber,
            tierName: existingTicket.ticketName,
            reason: "TICKET_CANCELLED",
            req,
          }).catch(() => { });
          return res.status(400).json({ success: false, message: "This ticket has been cancelled and cannot be used for entry." });
        }

        return res.status(400).json({ success: false, message: `Ticket status: ${existingTicket.status}` });
      }

      const redeemedGuestName =
        ticket.walkInBuyer && ticket.guestDetails?.fullName
          ? ticket.guestDetails.fullName
          : ticket.owner
            ? `${ticket.owner.firstName || ""} ${ticket.owner.surname || ""}`.trim() || ticket.guestDetails?.fullName || "Guest"
            : ticket.guestDetails?.fullName || "Guest";
      res.status(200).json({
        success: true,
        message: "✅ Ticket validated — Welcome to the event!",
        data: {
          ticketNumber: ticket.ticketNumber,
          ticketName: ticket.ticketSnapshot?.name || ticket.ticketName,
          ticketPerks: ticket.ticketSnapshot?.description || "",
          additionalInstruction: ticket.ticketSnapshot?.additionalInstruction || "",
          guestName: redeemedGuestName,
          ownerName: redeemedGuestName,
          eventTitle: ticket.eventSnapshot?.title,
          eventDate: ticket.validSchedule?.from || ticket.eventSnapshot?.schedule?.startDate,
          isCheckedIn: true,
          checkedInAt: ticket.checkIn?.checkedInAt,
        },
      });

      // Log activity (fire-and-forget)
      const Event = require("../../models/client/event.schema");
      const eventDoc = await Event.findById(listingId).select("createdBy").lean();
      if (eventDoc) {
        logActivity(
          staffId,
          eventDoc.createdBy,
          "SCAN",
          "Ticket Scanned",
          `Checked in ticket ${ticket.ticketNumber} (${ticket.ticketName})`,
          { ticketId: ticket._id, eventId: listingId, method: qrPayload ? "QR" : "MANUAL" }
        );
      }

    } else if (listingType === "event-center") {
      const ticket = await EventCenterBooking.findOne({ ticketNumber: lookupTicketNumber, eventCenter: listingId })
        .populate("buyer", "firstName surname email").populate("eventCenter", "venueName");
      if (!ticket) {
        const transferred = await findTransferredVenueBookingByOldNumber(lookupTicketNumber, listingId);
        if (transferred) {
          recordTransferredQrRejection({
            ticketType: "EVENT_CENTER",
            ticket: transferred,
            presentedTicketNumber: lookupTicketNumber,
            actorId: staffId,
            actorRole: "STAFF",
            req,
          });
          return res.status(409).json({
            success: false,
            code: TRANSFERRED_QR_CODE,
            message: TRANSFERRED_QR_MESSAGE,
          });
        }
        return res.status(404).json({ success: false, message: "Booking pass not found for this venue." });
      }
      const qrMatch = assertQrPayloadMatchesTicket(qrPayload, ticket);
      if (!qrMatch.ok) {
        recordTransferredQrRejection({
          ticketType: "EVENT_CENTER",
          ticket: {
            _id: ticket._id,
            eventCenter: ticket.eventCenter?._id || ticket.eventCenter,
            ticketNumber: ticket.ticketNumber,
          },
          presentedTicketNumber: lookupTicketNumber,
          actorId: staffId,
          actorRole: "STAFF",
          reason: "QR_INVALIDATED",
          req,
        });
        return res.status(qrMatch.status).json({
          success: false,
          code: qrMatch.code,
          message: qrMatch.message,
        });
      }
      const attendance = await require("../../services/bookingAttendance.service").checkInCurrentSession({
        booking: ticket, eventCenterId: listingId, actor: staffId, method: qrPayload ? "QR" : "MANUAL", proofVerified: true,
      });

      res.status(200).json({
        success: true,
        message: "✅ Booking pass validated — Welcome!",
        data: {
          ticketNumber: ticket.ticketNumber,
          guestName: ticket.buyer ? `${ticket.buyer.firstName} ${ticket.buyer.surname}` : ticket.guestDetails?.fullName || "Guest",
          venueName: ticket.venueSnapshot?.venueName || ticket.eventCenter?.venueName,
          duration: ticket.duration,
          bookingUnit: ticket.bookingUnit,
          selectedDates: ticket.selectedDates,
          isCheckedIn: true,
          checkedInAt: attendance.recordedAt,
        },
      });

      // Log activity (fire-and-forget)
      const EventCenter = require("../../models/client/eventCenter.schema");
      const centerDoc = await EventCenter.findById(listingId).select("createdBy").lean();
      if (centerDoc) {
        logActivity(
          staffId,
          centerDoc.createdBy,
          "SCAN",
          "Booking Pass Scanned",
          `Checked in booking ${ticket.ticketNumber}`,
          { bookingId: ticket._id, eventCenterId: listingId, method: qrPayload ? "QR" : "MANUAL" }
        );
      }
    } else {
      return res.status(400).json({ success: false, message: "Invalid listing type." });
    }
  } catch (error) {
    console.error("[STAFF VALIDATE TICKET ERROR]", error);
    const status = error.statusCode || error.status || 500;
    res.status(status).json({
      success: false,
      ...(error.code ? { code: error.code } : {}),
      ...(error.startsAt ? { startsAt: error.startsAt } : {}),
      message: status < 500 ? error.message : "Server error during ticket validation.",
    });
  }
};

module.exports = {
  verifyTicketStaff,
  validateTicketStaff,
};
