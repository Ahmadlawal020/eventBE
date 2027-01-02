const {notifyPaymentCompletion}=require("../../services/paymentCompletionNotifications.service");
const { recordBookingReferral } = require("../../services/referral.service");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const User = require("../../models/client/user.schema");
const { dispatchNotification, NOTIFICATION_TYPES, emailTemplates } = require("../../services/notification");
const CoOrganiserInvitation = require("../../models/client/coOrganiserInvitation.schema");
const StaffInvitation = require("../../models/client/staffInvitation.schema");
const mongoose = require("mongoose");
const crypto = require("crypto");
const { getPaymentGateway } = require("../../services/payment");
const { generateTicketNumber, generateQRPayload, verifyQRPayload } = require("../../utils/qr");
const {
  TRANSFERRED_QR_CODE,
  TRANSFERRED_QR_MESSAGE,
  assertQrPayloadMatchesTicket,
  findTransferredVenueBookingByOldNumber,
  recordTransferredQrRejection,
} = require("../../services/ticketQrSecurity.service");
const { hasSlotConflict } = require("../../utils/slotConflict");
const { logBookingHistory } = require("./bookingHistory.controller");
const {
  calculateEventCenterPricing,
  getPlatformFees,
} = require("../../services/ticketFees.service");
const {
  getEventCenterSettings,
} = require("../../services/eventCenterSettings.service");

const gateway = getPaymentGateway();
const { venueQuote, completePayment } = require("../../services/checkoutSafety.service");

/**
 * Check if a user is authorized to scan/verify tickets for an event center.
 * Owner: always has access
 * Co-organiser: SCAN_TICKET or ALL_ACCESS
 * Staff: SCAN_TICKET
 */
async function authorizeScanAccess(userId, eventCenterId) {
  const eventCenter = await EventCenter.findById(eventCenterId).select("createdBy").lean();
  if (!eventCenter) return { authorized: false, error: "Event center not found." };

  if (String(eventCenter.createdBy) === userId) return { authorized: true };

  const coOrganiserInvite = await CoOrganiserInvitation.findOne({
    coOrganiser: userId,
    host: eventCenter.createdBy,
    status: "ACCEPTED",
    "listings.listingId": eventCenter._id,
    permissions: { $in: ["SCAN_TICKET", "ALL_ACCESS"] },
  }).lean();
  if (coOrganiserInvite) return { authorized: true };

  const staffInvite = await StaffInvitation.findOne({
    staff: userId,
    organiser: eventCenter.createdBy,
    status: "ACCEPTED",
    "listings.listingId": eventCenter._id,
    permissions: { $in: ["SCAN_TICKET", "ALL_ACCESS"] },
  }).lean();
  if (staffInvite) return { authorized: true };

  return { authorized: false, error: "Not authorized to scan tickets for this venue." };
}

// ===================== CREATE TICKET (PENDING) =====================
const createTicket = async (req, res) => {
  const { eventCenterId, selectedDates, bookingUnit, duration, totalPrice } =
    req.body;
  const buyerId = req.user.id;
  if (req.body.paymentMethod && req.body.paymentMethod !== "paystack") return res.status(400).json({ success: false, message: "Use secure online checkout. Offline bookings must be recorded by the organiser." });

  try {
    // 1. Fetch User details for automated filling
    const user = await User.findById(buyerId);
    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "User not found." });
    }

    const fullName = `${user.firstName} ${user.surname}`.trim();
    const phoneNumber = user.phoneNumber || "Not Provided";
    const email = user.email;

    // 2. Fetch Event Center details to verify owner and prevent request body tampering
    const eventCenter = await EventCenter.findById(eventCenterId);
    if (!eventCenter) {
      return res
        .status(404)
        .json({ success: false, message: "Event Center not found." });
    }

    if (eventCenter.status !== "LISTED" || eventCenter.archivedAt) return res.status(409).json({ success: false, message: "This event center is not accepting new bookings." });

    // Match this exact reservation, including hourly slots, before quoting occupied dates.
    const normalizedDates = (selectedDates || []).map(d => ({ date: new Date(d.date),
      ...(bookingUnit === "hour" ? { startTime: d.startTime, endTime: d.endTime === "00:00" ? "24:00" : d.endTime } : {}) }));
    if (normalizedDates.length && normalizedDates.every(d => !isNaN(+d.date))) {
      const existingPending = await EventCenterBooking.findOne({ buyer: buyerId, eventCenter: eventCenterId,
        paymentStatus: { $in: ["PENDING", "COMPLETED"] }, status: { $in: ["ACTIVE", "PENDING_REVIEW", "CONFIRMED"] }, bookingUnit,
        selectedDates: { $size: normalizedDates.length, $all: normalizedDates.map(d => ({ $elemMatch: d })) },
      }).sort({ createdAt: -1 });
      if (existingPending) {
        const isExpiredPending =
          existingPending.paymentStatus === "PENDING" &&
          new Date(
            existingPending.reservationExpiresAt ||
              +new Date(existingPending.createdAt) + 30 * 60000,
          ) <= new Date();
        if (isExpiredPending) {
          await require("../../services/venueCheckout.service").expireVenueCheckout(
            existingPending._id,
          );
          const refreshedVenue = await EventCenter.findById(eventCenterId)
            .select("updatedAt")
            .lean();
          if (refreshedVenue) eventCenter.updatedAt = refreshedVenue.updatedAt;
        } else {
          const result = await require("../../services/venueCheckoutAttempt.service").resumeVenueCheckout(existingPending._id, gateway);
          return res.status(result.data.checkoutPending ? 202 : 201).json(result);
        }
      }
    }

    // 2a. Validate against platform venue settings
    const platformSettings = await getEventCenterSettings();
    if (eventCenter.bookingSettings === "INSTANT" && !platformSettings.booking.instantBookingEnabled) {
      return res.status(400).json({ success: false, message: "Instant booking is currently disabled on the platform." });
    }
    if (eventCenter.bookingSettings === "REVIEW" && !platformSettings.booking.reviewBookingEnabled) {
      return res.status(400).json({ success: false, message: "Host review booking is currently disabled on the platform." });
    }

    const quote = venueQuote(eventCenter, req.body);
    if (selectedDates && selectedDates.length > 0) {
      const maxMonths = platformSettings.booking?.maximumBookingWindowMonths || 12;
      const maximumBookingDate = platformSettings.booking?.maximumBookingDate;
      const venueTz = require("../../services/locationTimeZone").resolveVenueTimeZone(eventCenter);
      const horizon = maximumBookingDate || require("../../services/venueBookingRules.service").lastBookableDay(require("../../services/bookingAttendance.service").dayOf(new Date(), venueTz), maxMonths);
      const horizonDate = new Date(`${horizon}T23:59:59.999Z`);

      const exceedsWindow = selectedDates.some((d) => {
        const target = new Date(d.date || d);
        return !isNaN(target.getTime()) && target > horizonDate;
      });

      if (exceedsWindow) {
        return res.status(400).json({
          success: false,
          message: maximumBookingDate
            ? `Bookings cannot be made after ${maximumBookingDate}.`
            : `Bookings cannot be made more than ${maxMonths} months in advance.`,
        });
      }
    }

    // venueQuote enforces shared occupancy, expired-hold, timing and preparation rules.

    const pricing = calculateEventCenterPricing({
      subtotalAmount:quote.subtotalAmount, currency:quote.currency,
      fees:await getPlatformFees(), feeMode:eventCenter.basePrice?.feeMode,
      feeCollectionMode:platformSettings.pricing?.feeCollectionMode,
    });
    const bookingPricing = {
      totalPrice: {
        amount: pricing.totalAmount,
        currency: quote.currency,
      },
      subtotalPrice: {
        amount: pricing.subtotalAmount,
        currency: quote.currency,
      },
      platformFeeAmount: pricing.platformFeeAmount,
      buyerGatewayFeeAmount: pricing.gatewayFeeAmount || 0,
      buyerFeeAmount: pricing.buyerFeeAmount,
      organiserFeeAmount: pricing.organiserFeeAmount,
      organiserPayoutAmount: pricing.organiserPayoutAmount,
      feePercentage: pricing.percentage,
      feeMode: pricing.mode,
    };

    // 3. Initialize logic based on payment method
    const reference = `MNS-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const { paymentMethod } = req.body;

    if (paymentMethod === "paystack" || !paymentMethod) {
      // Get the authentic event center owner's subaccount details
      const owner = await User.findById(eventCenter.createdBy).select(
        "vendorAccountCode bankDetails",
      );

      const isReviewMode = eventCenter.bookingSettings === "REVIEW";
      if (isReviewMode) require("../../services/venueReviewPolicy.service").assertReviewOpen({ selectedDates: quote.selectedDates, bookingUnit });
      const settlement = require("../../services/settlementRouting.service").resolveVenueCheckoutSettlement({
        venue: eventCenter,
        owner,
        bookingMode: isReviewMode ? "REVIEW" : "INSTANT",
        currency: quote.currency,
      });

      // Sweep any expired pending reservations by this buyer on this venue before attempting a new hold,
      // and resume an active in-window pending reservation for the same dates if one already exists.
      const existingPending = mongoose.isValidObjectId(buyerId) && mongoose.isValidObjectId(eventCenterId)
        ? await EventCenterBooking.find({
            buyer: buyerId,
            eventCenter: eventCenterId,
            status: "ACTIVE",
            paymentStatus: "PENDING",
          }).lean()
        : [];
      let sweptAny = false;
      for (const oldBooking of existingPending) {
        if (new Date(oldBooking.reservationExpiresAt || (+new Date(oldBooking.createdAt) + 30 * 60000)) <= new Date()) {
          const swept = await require("../../services/venueCheckout.service").expireVenueCheckout(oldBooking._id);
          if (swept) sweptAny = true;
        } else {
          const oldDatesKey = JSON.stringify((oldBooking.selectedDates || []).map(d => ({
            date: new Date(d.date).toISOString().slice(0, 10),
            startTime: d.startTime || undefined,
            endTime: d.endTime || undefined,
          })));
          const newDatesKey = JSON.stringify((quote.selectedDates || []).map(d => ({
            date: new Date(d.date).toISOString().slice(0, 10),
            startTime: d.startTime || undefined,
            endTime: d.endTime || undefined,
          })));
          if (oldBooking.bookingUnit === bookingUnit && oldDatesKey === newDatesKey) {
            const resumed = await require("../../services/venueCheckoutAttempt.service").resumeVenueCheckout(oldBooking._id, gateway);
            return res.status(resumed.data.checkoutPending ? 202 : 201).json(resumed);
          }
        }
      }
      if (sweptAny) {
        const refreshedVenue = await EventCenter.findById(eventCenterId);
        if (refreshedVenue) eventCenter.updatedAt = refreshedVenue.updatedAt;
      }

      // Persist immutable checkout details before contacting the payment provider.
      const pending = await require("../../services/venueCheckout.service").reserveVenueCheckout(eventCenterId, eventCenter.updatedAt, {
        buyer: buyerId, organiser: eventCenter.createdBy, guestDetails: { fullName, phoneNumber, email }, selectedDates: quote.selectedDates,
        venueSnapshot: {
          venueName: eventCenter.venueName || "",
          coverImage: eventCenter.images?.[0]?.url || "",
          location: {
            addressString: eventCenter.location?.addressString || "",
            city: eventCenter.location?.city || "",
            state: eventCenter.location?.state || "",
            country: eventCenter.location?.country || "",
          },
          venueRules: Array.isArray(eventCenter.venueRules) ? [...eventCenter.venueRules] : [],
        },
        bookingUnit, duration: quote.duration, ...bookingPricing, paymentReference: reference, paymentStatus: "PENDING",
        checkoutSnapshotVersion: 1,
        checkoutSubaccount: settlement.checkoutSubaccount,
        settlementModel: settlement.settlementModel,
        verificationTierSnapshot: settlement.verificationTierSnapshot,
        bookingMode: isReviewMode ? "REVIEW" : "INSTANT",
        payoutDestination: settlement.payoutDestination,
      });
      const result = await require("../../services/venueCheckoutAttempt.service").resumeVenueCheckout(pending._id, gateway);
      return res.status(result.data.checkoutPending ? 202 : 201).json(result);
    }
  } catch (err) {
    console.error("[CREATE EVENT CENTER TICKET ERROR]", err);
    res.status(err.statusCode || 500).json({
      success: false,
      message: err.statusCode ? err.message : "Server error during ticket creation",
    });
  }
};

// ===================== VERIFY PAYMENT & FINALIZE BOOKING =====================
const verifyPayment = async (req, res) => {
  try {
    const existing = await EventCenterBooking.findOne({ paymentReference: req.params.reference, buyer: req.user.id }).lean();
    if (!existing) return res.status(404).json({ success: false, message: "Booking not found." });
    if (["REFUNDED", "FAILED_REFUND"].includes(existing.paymentStatus) || existing.cancellation?.refundMode === "DIRECT") return res.status(409).json({ success: false,
      message: existing.cancellation?.refundMode === "DIRECT" ? "This booking was cancelled. Track the organiser's manual refund from the booking." : existing.paymentStatus === "REFUNDED" ? "This booking was not confirmed and its automatic reversal is complete." : "The automatic reversal needs support review. Check payment history; do not pay again.", data: existing });
    const payment = await gateway.verifyPayment(req.params.reference);
    if (
      existing.paymentStatus === "PENDING" &&
      existing.status === "ACTIVE" &&
      ["failed", "reversed"].includes(String(payment?.status || "").toLowerCase())
    ) {
      await require("../../services/venueCheckout.service").expireVenueCheckout(existing._id, {
        force: true,
        reason: "Payment was declined. No booking was confirmed.",
      });
      return res.status(409).json({
        success: false,
        paymentFailed: true,
        clearPending: true,
        message: "Payment was declined. No booking was created and your dates have been released.",
      });
    }
    const result = await completePayment(req.params.reference,payment,{buyerId:req.user.id,kind:"EVENT_CENTER"});
    if(result.conflict) return res.status(409).json({success:false,message:"Payment received, but the booking could not be confirmed. An automatic reversal is being tracked in payment history. Do not pay again.",data:result.booking});
    await recordBookingReferral(result.booking._id,"EVENT_CENTER_BOOKING");
    await notifyPaymentCompletion(result);
    return res.json({success:true,message:"Payment verified",data:result.booking});
  } catch(error) {
    return res.status(error.statusCode || 502).json({success:false,message:error.statusCode ? error.message : "Could not verify payment. Please try again."});
  }
};

const getMyTickets = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));
    const skip = (page - 1) * limit;

    const ownerClause = {
      $or: [
        { buyer: req.user.id, saleChannel: { $ne: "MERCHANT" } },
        { recipientUser: req.user.id },
      ],
    };
    const filter = req.query.needsAttention === "true"
      ? {
          $and: [
            ownerClause,
            {
              $or: [
                { paymentResolutionRequired: true },
                { paymentStatus: "FAILED_REFUND" },
                { "refund.state": { $in: ["PENDING_APPROVAL", "QUEUED", "PENDING", "NEEDS_ATTENTION"] } },
              ],
            },
          ],
        }
      : ownerClause;

    const [tickets, total] = await Promise.all([
      EventCenterBooking.find(filter)
        .populate("eventCenter", "venueName images location timeZone")
        .select("buyer guestDetails eventCenter venueSnapshot selectedDates bookingUnit bookingTimeZone duration totalPrice rescheduledPrice paymentStatus status paymentReference paymentResolutionRequired paymentResolution.resolvedAt paymentResolution.settlementReference paymentResolution.refundBankDetails paymentResolution.receipt.uploadedAt refund.state refund.amountMinor ticketNumber qrPayload bookingMode reviewDeadline createdAt")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      EventCenterBooking.countDocuments(filter),
    ]);

    res.json({
      success: true,
      data: tickets,
      pagination: { total, page, limit, pages: Math.ceil(total / limit) },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// ============================================================================
// VALIDATE TICKET (FOR ENTRY CONTROL)
// Atomic findOneAndUpdate prevents race conditions at scale.
// ============================================================================
const validateTicket = async (req, res) => {
  const { ticketNumber, qrPayload } = req.body;
  const staffId = req.user.id;

  try {
    let lookupTicketNumber = ticketNumber;

    // If QR payload is provided, verify signature first
    if (qrPayload) {
      const { valid, data } = verifyQRPayload(qrPayload);
      if (!valid) {
        return res.status(400).json({
          success: false,
          message:
            "Invalid or tampered QR code. This booking pass may be forged.",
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

    // Ownership check: verify caller is authorised to scan for this venue
    const existingTicket = await EventCenterBooking.findOne({ ticketNumber: lookupTicketNumber })
      .select("eventCenter ticketNumber qrPayload")
      .lean();

    if (!existingTicket) {
      const transferred = await findTransferredVenueBookingByOldNumber(lookupTicketNumber);
      if (transferred) {
        const transferAuth = await authorizeScanAccess(req.user.id, transferred.eventCenter);
        if (transferAuth.authorized) {
          recordTransferredQrRejection({
            ticketType: "EVENT_CENTER",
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
        message: "Booking pass not found. Please check the code and try again.",
      });
    }

    const auth = await authorizeScanAccess(req.user.id, existingTicket.eventCenter);
    if (!auth.authorized) {
      return res.status(403).json({ success: false, message: auth.error });
    }

    const qrMatch = assertQrPayloadMatchesTicket(qrPayload, existingTicket);
    if (!qrMatch.ok) {
      recordTransferredQrRejection({
        ticketType: "EVENT_CENTER",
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

    const ticket = await EventCenterBooking.findOne({ ticketNumber: lookupTicketNumber })
      .populate("buyer", "firstName surname email").populate("eventCenter", "venueName");
    const attendance = await require("../../services/bookingAttendance.service").checkInCurrentSession({
      booking: ticket, eventCenterId: String(ticket.eventCenter?._id || ticket.eventCenter),
      actor: staffId, method: qrPayload ? "QR" : "MANUAL", proofVerified: true,
    });

    res.status(200).json({
      success: true,
      message: "✅ Booking pass validated — Welcome!",
      data: {
        ticketNumber: ticket.ticketNumber,
        guestName:
          ticket.saleChannel === "MERCHANT"
            ? ticket.guestDetails?.fullName || "Guest"
            : ticket.buyer
              ? `${ticket.buyer.firstName} ${ticket.buyer.surname}`
              : ticket.guestDetails?.fullName || "Guest",
        venueName: ticket.venueSnapshot?.venueName || ticket.eventCenter?.venueName,
        checkedInAt: attendance.recordedAt,
      },
    });
  } catch (error) {
    console.error("[VALIDATE EVENT CENTER TICKET ERROR]", error);
    res.status(error.status || 500).json({
      success: false,
      message: error.status ? error.message : "Server error during ticket validation.",
    });
  }
};

// ============================================================================
// GET SINGLE TICKET BY ID
// ============================================================================
const getTicketById = async (req, res) => {
  const { id } = req.params;
  const userId = req.user.id;

  try {
    const ticket = await EventCenterBooking.findOne({
      _id: id,
      $or: [
        { buyer: userId, saleChannel: { $ne: "MERCHANT" } },
        { recipientUser: userId },
      ],
    })
      .populate({
        path: "eventCenter",
        populate: {
          path: "createdBy",
          select: "firstName surname email profilePicture isIdentityVerified isPhoneVerified",
        },
      })
      .populate("buyer", "firstName surname email phoneNumber");

    if (!ticket) {
      return res
        .status(404)
        .json({ success: false, message: "Booking not found." });
    }

    const BookingAttendance = require("../../models/client/bookingAttendance.schema");
    const { bookingSessions } = require("../../services/bookingAttendance.service");
    const { resolveVenueTimeZone } = require("../../services/locationTimeZone");
    const tz = resolveVenueTimeZone(ticket);
    const sessions = bookingSessions(ticket, tz);
    const hasAttendedSession = Boolean(
      await BookingAttendance.exists({
        bookingId: String(ticket._id),
        status: "ATTENDED",
      }),
    );

    res.status(200).json({
      success: true,
      data: {
        ...require("../../services/guestVenueBooking.service").guestVenueBooking(ticket),
        bookingTimeZone: tz,
        bookingStartsAt: sessions[0]?.startsAt || null,
        bookingEndsAt: sessions.at(-1)?.endsAt || null,
        hasAttendedSession,
      },
    });
  } catch (error) {
    console.error("[GET EVENT CENTER TICKET BY ID ERROR]", error);
    res
      .status(500)
      .json({
        success: false,
        message: "Server error fetching booking details",
      });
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
        return res
          .status(400)
          .json({ success: false, message: "Invalid or tampered QR code." });
      }
      lookupTicketNumber = data.tn;
    }

    if (!lookupTicketNumber) {
      return res
        .status(400)
        .json({ success: false, message: "Ticket number required." });
    }

    const ticket = await EventCenterBooking.findOne({
      ticketNumber: lookupTicketNumber,
    })
      .populate("buyer", "firstName surname email phoneNumber")
      .populate("eventCenter", "venueName timeZone location totalPrice bookingUnit capacity checkIn checkOut");

    if (!ticket) {
      const transferred = await findTransferredVenueBookingByOldNumber(lookupTicketNumber);
      if (transferred) {
        const transferAuth = await authorizeScanAccess(req.user.id, transferred.eventCenter);
        if (transferAuth.authorized) {
          recordTransferredQrRejection({
            ticketType: "EVENT_CENTER",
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
      return res
        .status(404)
        .json({ success: false, message: "Booking pass not found." });
    }

    const auth = await authorizeScanAccess(req.user.id, ticket.eventCenter?._id || ticket.eventCenter);
    if (!auth.authorized) {
      return res.status(403).json({ success: false, message: auth.error });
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

    const venueId = String(ticket.eventCenter?._id || ticket.eventCenter);
    const [current, opsRecord] = await Promise.all([
      require("../../services/bookingAttendance.service").currentSessionCheckIn(ticket, venueId),
      require("../../models/client/bookingOperations.schema").findById(`${venueId}:${ticket._id}`).lean(),
    ]);
    const paySummary = require("../../services/bookingOperations.service").paymentSummary(ticket, opsRecord || {});
    res.status(200).json({
      success: true,
      data: {
        bookingId: String(ticket._id),
        venueId,
        ticketNumber: ticket.ticketNumber,
        guestName:
          ticket.saleChannel === "MERCHANT"
            ? ticket.guestDetails?.fullName || "Guest"
            : ticket.buyer
              ? `${ticket.buyer.firstName} ${ticket.buyer.surname}`
              : ticket.guestDetails?.fullName || "Guest",
        guestEmail:
          ticket.saleChannel === "MERCHANT"
            ? ticket.guestDetails?.email || ""
            : ticket.buyer?.email || ticket.guestDetails?.email,
        guestPhone:
          ticket.saleChannel === "MERCHANT"
            ? ticket.guestDetails?.phoneNumber || ""
            : ticket.buyer?.phoneNumber || ticket.guestDetails?.phoneNumber,
        venueName: ticket.venueSnapshot?.venueName || ticket.eventCenter?.venueName,
        liveVenueName: ticket.eventCenter?.venueName || "",
        bookedCapacity: ticket.venueSnapshot?.capacity?.max ?? ticket.eventCenter?.capacity?.max ?? null,
        bookedCheckIn: ticket.venueSnapshot?.checkIn || ticket.eventCenter?.checkIn || null,
        bookedCheckOut: ticket.venueSnapshot?.checkOut || ticket.eventCenter?.checkOut || null,
        status: ticket.status,
        paymentStatus: ticket.paymentStatus,
        totalPrice: ticket.rescheduledPrice?.amount != null ? ticket.rescheduledPrice : ticket.totalPrice,
        outstandingBalanceMinor: paySummary.balanceMinor || 0,
        outstandingCurrency: paySummary.currency || ticket.totalPrice?.currency || "NGN",
        bookingUnit: ticket.bookingUnit,
        duration: ticket.duration,
        selectedDates: ticket.selectedDates,
        isCheckedIn: current.isCheckedIn,
        checkedInAt: current.checkedInAt,
        canCheckIn: current.canCheckIn,
        entryReason: current.entryReason,
        entryClosed: current.entryClosed,
        attendanceSummary: current.summary,
        sessions: current.sessions,
        refundHold: Boolean(
          ticket.rescheduleCheckoutId ||
            ticket.paymentResolutionRequired ||
            ticket.refund?.state,
        ),
        type: "EVENT_CENTER",
      },
    });
  } catch (error) {
    console.error("[VERIFY EVENT CENTER TICKET ERROR]", error);
    res
      .status(500)
      .json({ success: false, message: "Server error during verification." });
  }
};

// ===================== ACCEPT BOOKING (REVIEW MODE) =====================
const acceptBooking = async (req, res) => {
  const { id } = req.params;
  const organiserId = req.user.id;

  try {
    const {confirmReviewBooking}=require("../../services/venuePayout.service");
    const {booking:updated,changed}=await confirmReviewBooking(id,organiserId);
    if(!changed)return res.json({success:true,message:"Booking already confirmed. Payout is tracked separately.",data:updated});
    await recordBookingReferral(updated._id, "EVENT_CENTER_BOOKING");

    return res.status(200).json({
      success: true,
      message: "Booking accepted and confirmed. Organiser payout has been queued.",
      data: updated,
    });
  } catch (err) {
    console.error("[ACCEPT BOOKING ERROR]", err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.statusCode ? err.message : "Server error accepting booking." });
  }
};

// ===================== DECLINE BOOKING (REVIEW MODE) =====================
const declineBooking = async (req, res) => {
  try {
    const ticket = await EventCenterBooking.findById(req.params.id);
    if (!ticket) return res.status(404).json({ success: false, message: "Booking not found." });
    const venue = await EventCenter.findById(ticket.eventCenter).select("createdBy coOrganisers").lean();
    const isOwner = String(ticket.organiser) === req.user.id;
    const CoOrganiserInvitation = require("../../models/client/coOrganiserInvitation.schema");
    const hasCoOrgManageAccess = !isOwner && Boolean(venue && await CoOrganiserInvitation.exists({
      coOrganiser: req.user.id,
      host: venue.createdBy || ticket.organiser,
      status: "ACCEPTED",
      "listings.listingId": venue._id,
      permissions: { $in: ["MANAGE_BOOKINGS", "ALL_ACCESS"] },
    }));
    if (!isOwner && !hasCoOrgManageAccess) return res.status(403).json({ success: false, message: "Not authorized to decline this booking." });
    const updated = await require("../../services/venueLifecycle.service").cancelVenueBooking(ticket._id, { actor: req.user.id, mode: "decline", reason: req.body.reason });
    return res.json({ success: true, message: "Booking declined. Any refund is tracked separately.", data: updated });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : "Could not decline booking." });
  }
};

module.exports = {
  createTicket,
  verifyPayment,
  getMyTickets,
  validateTicket,
  verifyTicket,
  getTicketById,
  acceptBooking,
  declineBooking,
};
