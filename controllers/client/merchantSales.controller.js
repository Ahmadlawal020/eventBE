const crypto = require("crypto");
const mongoose = require("mongoose");
const Event = require("../../models/client/event.schema");
const Ticket = require("../../models/client/eventTicketType.schema");
const EventBooking = require("../../models/client/eventBooking.schema");
const UserEventTicket = require("../../models/client/userEventTicket.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const User = require("../../models/client/user.schema");
const listingsController = require("./listings.controller");
const eventBookingController = require("./eventBooking.controller");
const { getPaymentGateway } = require("../../services/payment");
const {
  currencyForCheckout,
  reserveEventBooking,
  venueQuote,
  completePayment,
} = require("../../services/checkoutSafety.service");
const {
  calculateTicketPricing,
  calculateEventCenterPricing,
  getPlatformFees,
} = require("../../services/ticketFees.service");
const {
  getEffectiveEventSettings: getEventSettings,
} = require("../../services/eventSettings.service");
const {
  getEventCenterSettings,
} = require("../../services/eventCenterSettings.service");
const { publicVenue } = require("../../services/publicVenue.service");
const discoveryService = require("../../services/discovery.service");
const {
  notifyPaymentCompletion,
} = require("../../services/paymentCompletionNotifications.service");
const { recordBookingReferral } = require("../../services/referral.service");
const { isListingMunasabaVerified } = require("../../services/munasabaVerification.service");

const gateway = getPaymentGateway();

function sanitizeMerchantEventTicket(ticket) {
  if (!ticket) return ticket;
  if (Array.isArray(ticket.transferHistory) && ticket.transferHistory.length > 0) {
    return {
      ...ticket,
      ticketNumber: null,
      qrPayload: null,
      guestDetails: undefined,
      transferredToAnotherUser: true,
    };
  }
  return ticket;
}

function sanitizeMerchantVenueBooking(booking) {
  if (!booking) return booking;
  if (Array.isArray(booking.transferHistory) && booking.transferHistory.length > 0) {
    return {
      ...booking,
      ticketNumber: null,
      qrPayload: null,
      guestDetails: booking.originalGuestDetails?.fullName
        ? booking.originalGuestDetails
        : undefined,
      transferredToAnotherUser: true,
    };
  }
  return booking;
}

function escapeRegex(str = "") {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function resolveRecipientUser(email) {
  const normalized = typeof email === "string" ? email.trim().toLowerCase() : "";
  if (!normalized) return null;
  const user = await User.findOne({ email: normalized, isActive: { $ne: false } })
    .select("_id firstName")
    .lean();
  return user || null;
}

function normalizeGuestDetails(input = {}) {
  const email =
    typeof input.email === "string" && input.email.trim()
      ? input.email.trim().toLowerCase()
      : undefined;
  return {
    fullName: String(input.fullName || "").trim(),
    phoneNumber: String(input.phoneNumber || "").trim(),
    ...(email ? { email } : {}),
  };
}

// ============================================================================
// CATALOGUE & CUSTOMER LOOKUP
// ============================================================================

const getMerchantListings = (req, res) => {
  return listingsController.getListings(req, res, { munasabaVerifiedOnly: true });
};

const getMerchantDiscoveryHome = async (req, res) => {
  try {
    // Pass null userId so walk-in tickets owned by the merchant never hide events
    // from the merchant's Sell catalogue and consumer telemetry stays isolated.
    const data = await discoveryService.home(null, req.query, { munasabaVerifiedOnly: true });
    return res.json(data);
  } catch (error) {
    console.error("[MERCHANT DISCOVERY HOME ERROR]", error);
    return res.status(error.statusCode || error.status || 500).json({
      success: false,
      message: error.statusCode || error.status ? error.message : "Could not load discovery feed.",
    });
  }
};

const getMerchantEventById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid event ID." });
    }

    const event = await Event.findOne({
      _id: id,
      status: "LISTED",
      "moderation.status": { $nin: ["UNLISTED", "CANCELLED"] },
      "munasabaVerification.status": "VERIFIED",
    })
      .populate("createdBy", "firstName surname preferredFirstName profilePicture isIdentityVerified isTopHost")
      .lean();

    if (!event || !isListingMunasabaVerified(event, "event")) {
      return res.status(404).json({ success: false, message: "Event not found or unavailable." });
    }

    const tickets = await Ticket.find({ eventId: event._id })
      .sort({ "price.amountCents": 1, createdAt: 1 })
      .lean();

    const now = Date.now();
    const enrichedTickets = tickets.map((ticket) => {
      const remaining = Math.max(0, (ticket.totalQuantity || 0) - (ticket.soldQuantity || 0));
      const startsAt = ticket.salesStartAt ? new Date(ticket.salesStartAt).getTime() : null;
      const endsAt = ticket.salesEndAt ? new Date(ticket.salesEndAt).getTime() : null;
      const onSale =
        remaining > 0 &&
        (!startsAt || startsAt <= now) &&
        (!endsAt || endsAt > now);
      return {
        ...ticket,
        remaining,
        onSale,
      };
    });

    return res.json({
      success: true,
      data: {
        event,
        tickets: enrichedTickets,
      },
    });
  } catch (error) {
    console.error("[MERCHANT GET EVENT ERROR]", error);
    return res.status(500).json({ success: false, message: "Could not load event details." });
  }
};

const getMerchantVenueById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid venue ID." });
    }

    const center = await EventCenter.findOne({
      _id: id,
      status: "LISTED",
      archivedAt: null,
      "moderation.status": { $nin: ["UNLISTED", "CANCELLED"] },
      "munasabaVerification.status": "VERIFIED",
    })
      .populate("createdBy", "firstName surname preferredFirstName profilePicture isIdentityVerified isTopHost")
      .lean();

    if (!center || !isListingMunasabaVerified(center, "event-center")) {
      return res.status(404).json({ success: false, message: "Venue not found or unavailable." });
    }

    const [settings, platformFees] = await Promise.all([
      getEventCenterSettings(),
      getPlatformFees(),
    ]);

    return res.json({
      success: true,
      data: {
        venue: publicVenue(center),
        bookingRules: {
          maximumBookingWindowMonths: settings.booking?.maximumBookingWindowMonths || 12,
          maximumBookingDate: settings.booking?.maximumBookingDate || null,
          feeCollectionMode: settings.pricing?.feeCollectionMode || "ORGANISER_CHOICE",
          venueCommission: Number.isFinite(Number(platformFees?.eventCenterCommission))
            ? Number(platformFees.eventCenterCommission)
            : 15,
          instantBookingEnabled: settings.booking?.instantBookingEnabled !== false,
        },
      },
    });
  } catch (error) {
    console.error("[MERCHANT GET VENUE ERROR]", error);
    return res.status(500).json({ success: false, message: "Could not load venue details." });
  }
};

const lookupCustomerByEmail = async (req, res) => {
  try {
    const email = String(req.query.email || "").trim().toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, message: "Provide a valid email address." });
    }

    const user = await User.findOne({ email, isActive: { $ne: false } })
      .select("_id firstName")
      .lean();

    return res.json({
      success: true,
      data: {
        found: Boolean(user),
        firstName: user?.firstName || null,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Could not check customer email." });
  }
};

// ============================================================================
// EVENT TICKET SALES
// ============================================================================

const quoteMerchantEventSale = async (req, res) => {
  try {
    const eventId = req.body?.eventId;
    if (!eventId || !mongoose.isValidObjectId(eventId)) {
      return res.status(400).json({ success: false, message: "Invalid event ID." });
    }
    const event = await Event.findById(eventId)
      .select("status moderation occurrence munasabaVerification")
      .lean();
    if (!event || !isListingMunasabaVerified(event, "event")) {
      return res.status(403).json({
        success: false,
        code: "MUNASABA_VERIFIED_REQUIRED",
        message: "Only Munasaba Verified events are available for merchant sales.",
      });
    }
    return eventBookingController.quoteBooking(req, res);
  } catch (error) {
    console.error("[MERCHANT EVENT QUOTE ERROR]", error);
    return res.status(500).json({ success: false, message: "Could not calculate event quote." });
  }
};

const createMerchantEventSale = async (req, res) => {
  const {
    eventId,
    items,
    paymentMethod,
    settlementSource = "GATEWAY",
    customerPaymentMethod,
    guestDetails: rawGuestDetails,
    notes,
  } = req.body;
  const merchantId = req.user.id;
  let checkoutCurrency = null;
  let attempt;

  if (settlementSource === "WALLET") {
    return res.status(501).json({
      success: false,
      code: "WALLET_COMING_SOON",
      message: "Prepaid merchant wallet is coming soon. Please use Paystack gateway checkout.",
    });
  }

  try {
    const attempts = require("../../services/eventCheckoutAttempt.service");
    attempt = attempts.identity(req.body);
    const existing = await attempts.findAttempt(merchantId, attempt);
    if (existing) return await attempts.respond(existing._id, res);

    const merchant = await User.findById(merchantId).select("email isActive merchantProfile.status").lean();
    if (!merchant || merchant.isActive === false) {
      return res.status(403).json({ success: false, message: "Merchant account unavailable." });
    }

    const event = await Event.findById(eventId);
    if (!event) {
      return res.status(404).json({ success: false, message: "Event not found." });
    }
    if (
      event.status !== "LISTED" ||
      ["UNLISTED", "CANCELLED"].includes(event.moderation?.status)
    ) {
      return res.status(409).json({
        success: false,
        message: "This event is not accepting new bookings.",
      });
    }
    if (!isListingMunasabaVerified(event, "event")) {
      return res.status(403).json({
        success: false,
        code: "MUNASABA_VERIFIED_REQUIRED",
        message: "Only Munasaba Verified events can be sold by merchants.",
      });
    }

    const settings = await getEventSettings(event.managementLocation);
    const requestedQuantity = items.reduce((total, item) => total + Number(item.quantity || 0), 0);
    if (requestedQuantity > settings.ticketing.maxTicketsPerOrder) {
      return res.status(400).json({
        success: false,
        message: `A single order can contain at most ${settings.ticketing.maxTicketsPerOrder} tickets.`,
      });
    }

    const validation = require("../../services/eventOrderValidation.service");
    validation.validateEventOrderItems(items, settings.ticketing.maxTicketsPerOrder);

    const quotedTicketVersions = [];
    const processedItems = [];

    for (const item of items) {
      const ticketType = await Ticket.findById(item.product);
      if (!ticketType) {
        return res.status(404).json({ success: false, message: `Ticket type ${item.product} not found.` });
      }
      if (String(ticketType.eventId) !== String(eventId)) {
        return res.status(400).json({
          success: false,
          message: `Ticket type ${item.product} does not belong to this event.`,
        });
      }

      validation.assertTierOrderLimit(ticketType, item.quantity);
      quotedTicketVersions.push({ ticketId: String(ticketType._id), updatedAt: ticketType.updatedAt });

      const now = new Date();
      if (ticketType.salesStartAt && now < new Date(ticketType.salesStartAt)) {
        return res.status(400).json({
          success: false,
          message: `Ticket "${ticketType.name}" is not on sale yet.`,
        });
      }
      if (ticketType.salesEndAt && now >= new Date(ticketType.salesEndAt)) {
        return res.status(400).json({
          success: false,
          message: `Ticket sales for "${ticketType.name}" have ended.`,
        });
      }

      const itemCurrency = currencyForCheckout(ticketType.currency?.code);
      if (checkoutCurrency && checkoutCurrency !== itemCurrency) {
        return res.status(400).json({
          success: false,
          message: "All tickets in an order must use the same currency.",
        });
      }
      checkoutCurrency = itemCurrency;

      let pricePerUnit = 0;
      if (ticketType.ticketType === "FREE") {
        pricePerUnit = 0;
      } else if (ticketType.ticketType === "DONATION") {
        pricePerUnit = Number(item.pricePerUnit || 0);
        if (
          ticketType.donationRange &&
          (pricePerUnit < ticketType.donationRange.minCents ||
            pricePerUnit > ticketType.donationRange.maxCents)
        ) {
          return res.status(400).json({
            success: false,
            message: `Donation for ${ticketType.name} is outside the allowed range.`,
          });
        }
      } else {
        pricePerUnit = ticketType.price?.amountCents || 0;
      }

      if (!Number.isSafeInteger(pricePerUnit) || pricePerUnit < 0) {
        return res.status(400).json({ success: false, message: "Invalid ticket amount." });
      }

      const itemTotal = pricePerUnit * item.quantity;
      processedItems.push({
        ticketId: ticketType._id,
        name: ticketType.name,
        quantity: item.quantity,
        pricePerUnit,
        totalPrice: itemTotal,
        subtotalAmount: itemTotal,
        commissionType: ticketType.commission?.type,
      });
    }

    const pricing = calculateTicketPricing({
      items: processedItems,
      fees: await getPlatformFees(),
      currency: { code: checkoutCurrency, symbol: "₦" },
    });

    const pricedItems = pricing.items.map((pricedItem, index) => ({
      ...processedItems[index],
      subtotalAmount: pricedItem.subtotalAmount,
      feeMode: pricedItem.feeMode,
      feeAmount: pricedItem.feeAmount,
      buyerFeeAmount: pricedItem.buyerFeeAmount,
      organiserFeeAmount: pricedItem.organiserFeeAmount,
    }));

    const bookingPricing = {
      subtotalAmount: pricing.subtotalAmount,
      platformFeeAmount: pricing.platformFeeAmount,
      buyerGatewayFeeAmount: pricing.gatewayFeeAmount || 0,
      buyerFeeAmount: pricing.buyerFeeAmount,
      organiserFeeAmount: pricing.organiserFeeAmount,
      organiserPayoutAmount: pricing.organiserPayoutAmount,
      feePercentage: pricing.percentage,
      feeMode: pricing.mode,
      fixedFeeAmount: pricing.fixedFeeAmount,
    };

    if (paymentMethod === "FREE" && pricing.totalAmount > 0) {
      return res.status(400).json({ success: false, message: "This booking requires payment." });
    }

    const organiser =
      paymentMethod === "CARD" && pricing.totalAmount > 0
        ? await User.findById(event.createdBy).select("vendorAccountCode bankDetails").lean()
        : null;
    const settlement =
      paymentMethod === "CARD"
        ? require("../../services/settlementRouting.service").resolveEventCheckoutSettlement({
            event,
            organiser,
            amountMinor: pricing.totalAmount,
            currency: checkoutCurrency,
          })
        : {
            settlementModel: "NONE",
            verificationTierSnapshot: require("../../services/munasabaVerification.service").isListingMunasabaVerified(event, "event")
              ? "MUNASABA_VERIFIED"
              : "STANDARD_KYC",
            checkoutSubaccount: undefined,
            payoutDestination: undefined,
          };

    const guestDetails = normalizeGuestDetails(rawGuestDetails);
    const matchedRecipient = await resolveRecipientUser(guestDetails.email);
    const reference = `MNB_MCH_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;

    const savedBooking = await reserveEventBooking({
      ...attempt,
      checkoutPricing: pricing,
      checkoutSubaccount: settlement.checkoutSubaccount,
      settlementModel: settlement.settlementModel,
      verificationTierSnapshot: settlement.verificationTierSnapshot,
      payoutDestination: settlement.payoutDestination,
      quotedTicketVersions,
      eventId,
      buyer: merchantId,
      issuedBy: merchantId,
      recipientUser: matchedRecipient?._id || null,
      payerEmail: merchant.email,
      saleChannel: "MERCHANT",
      walkInBuyer: !matchedRecipient,
      customerPaymentMethod,
      settlementSource: pricing.totalAmount === 0 ? "FREE" : "GATEWAY",
      guestDetails,
      notes: notes ? String(notes).trim() : undefined,
      ticketGuideSnapshot: event.ticketGuide ? event.toObject().ticketGuide : undefined,
      items: pricedItems,
      ...bookingPricing,
      totalAmount: pricing.totalAmount,
      currency: checkoutCurrency,
      paymentMethod: pricing.totalAmount === 0 ? "FREE" : paymentMethod,
      paymentReference: reference,
      paymentStatus: pricing.totalAmount === 0 ? "COMPLETED" : "PENDING",
    });

    return await attempts.respond(savedBooking._id, res);
  } catch (error) {
    if (error.code === 11000 && attempt) {
      try {
        const attempts = require("../../services/eventCheckoutAttempt.service");
        const existing = await attempts.findAttempt(merchantId, attempt);
        if (existing) return await attempts.respond(existing._id, res);
      } catch (retryError) {
        error = retryError;
      }
    }
    console.error("[MERCHANT CREATE EVENT SALE ERROR]", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode ? error.message : "Server error during merchant checkout",
      terminal: error.terminal || false,
      paymentReference: error.paymentReference,
    });
  }
};

const getMerchantEventSaleStatus = async (req, res) => {
  try {
    const booking = await EventBooking.findOne({
      paymentReference: req.params.reference,
      issuedBy: req.user.id,
      saleChannel: "MERCHANT",
    })
      .select("paymentStatus paymentMethod totalAmount status paymentReference paymentResolutionRequired")
      .lean();
    if (!booking) {
      return res.status(404).json({ success: false, message: "Sale booking not found." });
    }
    return res.json({ success: true, data: { booking } });
  } catch {
    return res.status(500).json({ success: false, message: "Could not read sale status." });
  }
};

const verifyMerchantEventSale = async (req, res) => {
  try {
    const existing = await EventBooking.findOne({
      paymentReference: req.params.reference,
      issuedBy: req.user.id,
      saleChannel: "MERCHANT",
    });
    if (!existing) {
      return res.status(404).json({ success: false, message: "Merchant sale not found." });
    }
    if (existing.status === "CANCELLED" || existing.paymentResolutionRequired) {
      return res.status(409).json({
        success: false,
        message: "This booking is closed or requires payment review.",
        data: { booking: existing },
      });
    }
    if (existing.paymentStatus === "COMPLETED") {
      const tickets = await UserEventTicket.find({ bookingId: existing._id }).lean();
      return res.json({
        success: true,
        message: "Tickets are ready.",
        data: { booking: existing, tickets: tickets.map(sanitizeMerchantEventTicket) },
      });
    }
    if (existing.totalAmount === 0 || existing.paymentMethod === "FREE") {
      return res.status(409).json({
        success: false,
        message: "This free booking does not require payment verification.",
      });
    }

    const payment = await gateway.verifyPayment(req.params.reference);
    const result = await completePayment(req.params.reference, payment, {
      buyerId: req.user.id,
      kind: "EVENT_TICKET",
    });
    if (result.conflict) {
      return res.status(409).json({
        success: false,
        message: "Payment received for a cancelled or expired booking. Please contact the organiser.",
        data: { booking: result.booking },
      });
    }

    await recordBookingReferral(result.booking._id, "EVENT_TICKET");
    await notifyPaymentCompletion(result);
    const tickets = await UserEventTicket.find({ bookingId: result.booking._id }).lean();

    return res.json({
      success: true,
      message: "Payment verified and tickets generated",
      data: { booking: result.booking, tickets: tickets.map(sanitizeMerchantEventTicket) },
    });
  } catch (error) {
    return res.status(error.statusCode || 502).json({
      success: false,
      message: error.statusCode ? error.message : "Could not verify payment. Please try again.",
    });
  }
};

// ============================================================================
// VENUE (EVENT CENTER) SALES
// ============================================================================

async function validateVenueWindow(eventCenter, selectedDates, platformSettings) {
  if (eventCenter.bookingSettings === "INSTANT" && !platformSettings.booking.instantBookingEnabled) {
    const err = new Error("Instant booking is currently disabled on the platform.");
    err.statusCode = 400;
    throw err;
  }
  if (eventCenter.bookingSettings === "REVIEW" && !platformSettings.booking.reviewBookingEnabled) {
    const err = new Error("Host review booking is currently disabled on the platform.");
    err.statusCode = 400;
    throw err;
  }

  if (selectedDates?.length) {
    const maxMonths = platformSettings.booking?.maximumBookingWindowMonths || 12;
    const maximumBookingDate = platformSettings.booking?.maximumBookingDate;
    const venueTz = require("../../services/locationTimeZone").resolveVenueTimeZone(eventCenter);
    const horizon =
      maximumBookingDate ||
      require("../../services/venueBookingRules.service").lastBookableDay(
        require("../../services/bookingAttendance.service").dayOf(new Date(), venueTz),
        maxMonths,
      );
    const horizonDate = new Date(`${horizon}T23:59:59.999Z`);
    const exceedsWindow = selectedDates.some((d) => {
      const target = new Date(d.date || d);
      return !isNaN(target.getTime()) && target > horizonDate;
    });
    if (exceedsWindow) {
      const err = new Error(
        maximumBookingDate
          ? `Bookings cannot be made after ${maximumBookingDate}.`
          : `Bookings cannot be made more than ${maxMonths} months in advance.`,
      );
      err.statusCode = 400;
      throw err;
    }
  }
}

const quoteMerchantVenueSale = async (req, res) => {
  try {
    const { eventCenterId, selectedDates, bookingUnit } = req.body;
    const eventCenter = await EventCenter.findById(eventCenterId);
    if (!eventCenter) {
      return res.status(404).json({ success: false, message: "Event Center not found." });
    }
    if (
      eventCenter.status !== "LISTED" ||
      eventCenter.archivedAt ||
      ["UNLISTED", "CANCELLED"].includes(eventCenter.moderation?.status)
    ) {
      return res.status(409).json({
        success: false,
        message: "This event center is not accepting new bookings.",
      });
    }
    if (!isListingMunasabaVerified(eventCenter, "event-center")) {
      return res.status(403).json({
        success: false,
        code: "MUNASABA_VERIFIED_REQUIRED",
        message: "Only Munasaba Verified event centers can be sold by merchants.",
      });
    }

    const platformSettings = await getEventCenterSettings();
    await validateVenueWindow(eventCenter, selectedDates, platformSettings);

    const quote = venueQuote(eventCenter, { selectedDates, bookingUnit });
    const pricing = calculateEventCenterPricing({
      subtotalAmount: quote.subtotalAmount,
      currency: quote.currency,
      fees: await getPlatformFees(),
      feeMode: eventCenter.basePrice?.feeMode,
      feeCollectionMode: platformSettings.pricing?.feeCollectionMode,
    });

    return res.json({
      success: true,
      data: {
        pricing,
        duration: quote.duration,
        selectedDates: quote.selectedDates,
        bookingUnit,
        bookingMode: eventCenter.bookingSettings || "INSTANT",
      },
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode ? error.message : "Could not calculate venue quote.",
    });
  }
};

const createMerchantVenueSale = async (req, res) => {
  const {
    eventCenterId,
    selectedDates,
    bookingUnit,
    settlementSource = "GATEWAY",
    customerPaymentMethod,
    guestDetails: rawGuestDetails,
  } = req.body;
  const merchantId = req.user.id;

  if (settlementSource === "WALLET") {
    return res.status(501).json({
      success: false,
      code: "WALLET_COMING_SOON",
      message: "Prepaid merchant wallet is coming soon. Please use Paystack gateway checkout.",
    });
  }

  try {
    const merchant = await User.findById(merchantId).select("email isActive").lean();
    if (!merchant || merchant.isActive === false) {
      return res.status(403).json({ success: false, message: "Merchant account unavailable." });
    }

    const eventCenter = await EventCenter.findById(eventCenterId);
    if (!eventCenter) {
      return res.status(404).json({ success: false, message: "Event Center not found." });
    }
    if (
      eventCenter.status !== "LISTED" ||
      eventCenter.archivedAt ||
      ["UNLISTED", "CANCELLED"].includes(eventCenter.moderation?.status)
    ) {
      return res.status(409).json({
        success: false,
        message: "This event center is not accepting new bookings.",
      });
    }
    if (!isListingMunasabaVerified(eventCenter, "event-center")) {
      return res.status(403).json({
        success: false,
        code: "MUNASABA_VERIFIED_REQUIRED",
        message: "Only Munasaba Verified event centers can be sold by merchants.",
      });
    }
    if (String(eventCenter.createdBy) === String(merchantId)) {
      return res.status(400).json({
        success: false,
        message: "You cannot sell merchant bookings for your own venue.",
      });
    }

    const platformSettings = await getEventCenterSettings();
    await validateVenueWindow(eventCenter, selectedDates, platformSettings);

    const quote = venueQuote(eventCenter, { selectedDates, bookingUnit });
    const pricing = calculateEventCenterPricing({
      subtotalAmount: quote.subtotalAmount,
      currency: quote.currency,
      fees: await getPlatformFees(),
      feeMode: eventCenter.basePrice?.feeMode,
      feeCollectionMode: platformSettings.pricing?.feeCollectionMode,
    });

    const owner = await User.findById(eventCenter.createdBy)
      .select("vendorAccountCode bankDetails")
      .lean();
    const isReviewMode = eventCenter.bookingSettings === "REVIEW";
    if (isReviewMode) {
      require("../../services/venueReviewPolicy.service").assertReviewOpen({
        selectedDates: quote.selectedDates,
        bookingUnit,
      });
    }
    const settlement = require("../../services/settlementRouting.service").resolveVenueCheckoutSettlement({
      venue: eventCenter,
      owner,
      bookingMode: isReviewMode ? "REVIEW" : "INSTANT",
      currency: quote.currency,
    });

    const guestDetails = normalizeGuestDetails(rawGuestDetails);

    // Sweep expired pending reservations by this merchant on this venue
    const existingPending = await EventCenterBooking.find({
      buyer: merchantId,
      eventCenter: eventCenterId,
      status: "ACTIVE",
      paymentStatus: "PENDING",
    }).lean();

    let sweptAny = false;
    const newDatesKey = JSON.stringify(
      (quote.selectedDates || []).map((d) => ({
        date: new Date(d.date).toISOString().slice(0, 10),
        startTime: d.startTime || undefined,
        endTime: d.endTime || undefined,
      })),
    );

    for (const oldBooking of existingPending) {
      if (
        new Date(
          oldBooking.reservationExpiresAt || +new Date(oldBooking.createdAt) + 30 * 60000,
        ) <= new Date()
      ) {
        const swept = await require("../../services/venueCheckout.service").expireVenueCheckout(
          oldBooking._id,
        );
        if (swept) sweptAny = true;
      } else {
        const oldDatesKey = JSON.stringify(
          (oldBooking.selectedDates || []).map((d) => ({
            date: new Date(d.date).toISOString().slice(0, 10),
            startTime: d.startTime || undefined,
            endTime: d.endTime || undefined,
          })),
        );
        if (
          oldBooking.bookingUnit === bookingUnit &&
          oldDatesKey === newDatesKey &&
          oldBooking.saleChannel === "MERCHANT"
        ) {
          const oldGuest = oldBooking.guestDetails || {};
          const sameCustomer =
            String(oldGuest.fullName || "").trim() === guestDetails.fullName &&
            String(oldGuest.phoneNumber || "").trim() === guestDetails.phoneNumber &&
            String(oldGuest.email || "").trim().toLowerCase() ===
              String(guestDetails.email || "").trim().toLowerCase();
          if (!sameCustomer) {
            return res.status(409).json({
              success: false,
              message:
                "You already have an unpaid pending hold for these dates for another customer. Complete or wait for it to expire before starting a new booking.",
            });
          }
          const resumed =
            await require("../../services/venueCheckoutAttempt.service").resumeVenueCheckout(
              oldBooking._id,
              gateway,
            );
          return res.status(resumed.data.checkoutPending ? 202 : 201).json(resumed);
        }
      }
    }

    if (sweptAny) {
      const refreshedVenue = await EventCenter.findById(eventCenterId);
      if (refreshedVenue) eventCenter.updatedAt = refreshedVenue.updatedAt;
    }

    const matchedRecipient = await resolveRecipientUser(guestDetails.email);
    const reference = `MNS-MCH-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;

    const pending = await require("../../services/venueCheckout.service").reserveVenueCheckout(
      eventCenterId,
      eventCenter.updatedAt,
      {
        buyer: merchantId,
        issuedBy: merchantId,
        recipientUser: matchedRecipient?._id || null,
        payerEmail: merchant.email,
        saleChannel: "MERCHANT",
        customerPaymentMethod,
        settlementSource: "GATEWAY",
        organiser: eventCenter.createdBy,
        guestDetails,
        selectedDates: quote.selectedDates,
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
        bookingUnit,
        duration: quote.duration,
        totalPrice: { amount: pricing.totalAmount, currency: quote.currency },
        subtotalPrice: { amount: pricing.subtotalAmount, currency: quote.currency },
        platformFeeAmount: pricing.platformFeeAmount,
        buyerGatewayFeeAmount: pricing.gatewayFeeAmount || 0,
        buyerFeeAmount: pricing.buyerFeeAmount,
        organiserFeeAmount: pricing.organiserFeeAmount,
        organiserPayoutAmount: pricing.organiserPayoutAmount,
        feePercentage: pricing.percentage,
        feeMode: pricing.mode,
        paymentReference: reference,
        paymentStatus: "PENDING",
        checkoutSnapshotVersion: 1,
        checkoutSubaccount: settlement.checkoutSubaccount,
        settlementModel: settlement.settlementModel,
        verificationTierSnapshot: settlement.verificationTierSnapshot,
        bookingMode: isReviewMode ? "REVIEW" : "INSTANT",
        payoutDestination: settlement.payoutDestination,
      },
    );

    const result =
      await require("../../services/venueCheckoutAttempt.service").resumeVenueCheckout(
        pending._id,
        gateway,
      );
    return res.status(result.data.checkoutPending ? 202 : 201).json(result);
  } catch (error) {
    console.error("[MERCHANT CREATE VENUE SALE ERROR]", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode ? error.message : "Server error during venue checkout.",
    });
  }
};

const verifyMerchantVenueSale = async (req, res) => {
  try {
    const existing = await EventCenterBooking.findOne({
      paymentReference: req.params.reference,
      issuedBy: req.user.id,
      saleChannel: "MERCHANT",
    }).lean();

    if (!existing) {
      return res.status(404).json({ success: false, message: "Merchant venue sale not found." });
    }
    if (
      ["REFUNDED", "FAILED_REFUND"].includes(existing.paymentStatus) ||
      existing.cancellation?.refundMode === "DIRECT"
    ) {
      return res.status(409).json({
        success: false,
        message: "This booking was reversed or cancelled.",
        data: existing,
      });
    }

    if (existing.paymentStatus === "COMPLETED") {
      const populated = await EventCenterBooking.findById(existing._id)
        .populate("eventCenter", "venueName images location timeZone")
        .lean();
      return res.json({
        success: true,
        message: "Payment verified",
        data: { booking: sanitizeMerchantVenueBooking(populated) },
      });
    }

    const payment = await gateway.verifyPayment(req.params.reference);
    const result = await completePayment(req.params.reference, payment, {
      buyerId: req.user.id,
      kind: "EVENT_CENTER",
    });

    if (result.conflict) {
      return res.status(409).json({
        success: false,
        message: "Payment received, but the venue booking could not be confirmed. Do not pay again.",
        data: { booking: result.booking },
      });
    }

    await recordBookingReferral(result.booking._id, "EVENT_CENTER_BOOKING");
    await notifyPaymentCompletion(result);
    const populated = await EventCenterBooking.findById(result.booking._id)
      .populate("eventCenter", "venueName images location timeZone")
      .lean();

    return res.json({
      success: true,
      message: "Payment verified",
      data: { booking: sanitizeMerchantVenueBooking(populated || result.booking) },
    });
  } catch (error) {
    return res.status(error.statusCode || 502).json({
      success: false,
      message: error.statusCode ? error.message : "Could not verify payment. Please try again.",
    });
  }
};

// ============================================================================
// SALES HISTORY, DETAIL & DASHBOARD
// ============================================================================

function mapEventSaleSummary(b) {
  const ticketCount = (b.items || []).reduce((sum, it) => sum + Number(it.quantity || 0), 0);
  return {
    id: String(b._id),
    kind: "event",
    title: b.eventId?.title || "Event Ticket Sale",
    coverImage: b.eventId?.images?.[0]?.url || null,
    location: b.eventId?.location?.city || b.eventId?.location?.addressString || "",
    scheduleStart: b.eventId?.schedule?.from || b.eventId?.schedule?.startDate || null,
    guestDetails: b.guestDetails || {},
    recipientLinked: Boolean(b.recipientUser),
    ticketCount,
    items: (b.items || []).map((i) => ({ name: i.name, quantity: i.quantity })),
    totalAmountMinor: b.totalAmount || 0,
    currency: b.currency || "NGN",
    paymentStatus: b.paymentStatus,
    paymentMethod: b.paymentMethod,
    customerPaymentMethod: b.customerPaymentMethod || null,
    paymentReference: b.paymentReference,
    status: b.status,
    createdAt: b.createdAt,
  };
}

function mapVenueSaleSummary(rawBooking) {
  const b = sanitizeMerchantVenueBooking(rawBooking);
  return {
    id: String(b._id),
    kind: "venue",
    title: b.venueSnapshot?.venueName || b.eventCenter?.venueName || "Venue Booking",
    coverImage: b.venueSnapshot?.coverImage || b.eventCenter?.images?.[0]?.url || null,
    location:
      b.venueSnapshot?.location?.city ||
      b.venueSnapshot?.location?.addressString ||
      b.eventCenter?.location?.city ||
      "",
    selectedDates: b.selectedDates || [],
    bookingUnit: b.bookingUnit,
    duration: b.duration,
    guestDetails: b.guestDetails || {},
    recipientLinked: Boolean(b.recipientUser),
    ticketNumber: b.ticketNumber || null,
    totalAmountMinor: Math.round(Number(b.totalPrice?.amount || 0) * 100),
    currency: b.totalPrice?.currency || "NGN",
    paymentStatus: b.paymentStatus,
    bookingMode: b.bookingMode,
    customerPaymentMethod: b.customerPaymentMethod || null,
    paymentReference: b.paymentReference,
    status: b.status,
    createdAt: b.createdAt,
  };
}

const getMerchantSales = async (req, res) => {
  try {
    const merchantId = req.user.id;
    const { type = "all", status, q } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const skip = (page - 1) * limit;
    const fetchWindow = skip + limit;

    const searchRegex =
      typeof q === "string" && q.trim()
        ? { $regex: escapeRegex(q.trim()), $options: "i" }
        : null;

    const baseFilter = { issuedBy: merchantId, saleChannel: "MERCHANT" };
    if (status && ["PENDING", "COMPLETED", "FAILED", "REFUNDED"].includes(String(status))) {
      baseFilter.paymentStatus = String(status);
    }

    const eventFilter = searchRegex
      ? {
          ...baseFilter,
          $or: [
            { "guestDetails.fullName": searchRegex },
            { "guestDetails.phoneNumber": searchRegex },
            { "guestDetails.email": searchRegex },
            { paymentReference: searchRegex },
          ],
        }
      : baseFilter;

    const venueFilter = searchRegex
      ? {
          ...baseFilter,
          $or: [
            { "guestDetails.fullName": searchRegex },
            { "guestDetails.phoneNumber": searchRegex },
            { "guestDetails.email": searchRegex },
            { paymentReference: searchRegex },
            { ticketNumber: searchRegex },
          ],
        }
      : baseFilter;

    const includeEvents = type === "all" || type === "event";
    const includeVenues = type === "all" || type === "venue";

    const [eventRows, eventTotal, venueRows, venueTotal] = await Promise.all([
      includeEvents
        ? EventBooking.find(eventFilter)
            .populate("eventId", "title images location schedule")
            .sort({ createdAt: -1 })
            .limit(fetchWindow)
            .lean()
        : Promise.resolve([]),
      includeEvents ? EventBooking.countDocuments(eventFilter) : Promise.resolve(0),
      includeVenues
        ? EventCenterBooking.find(venueFilter)
            .populate("eventCenter", "venueName images location")
            .sort({ createdAt: -1 })
            .limit(fetchWindow)
            .lean()
        : Promise.resolve([]),
      includeVenues ? EventCenterBooking.countDocuments(venueFilter) : Promise.resolve(0),
    ]);

    const merged = [
      ...eventRows.map(mapEventSaleSummary),
      ...venueRows.map(mapVenueSaleSummary),
    ].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    const total = eventTotal + venueTotal;
    const paged = merged.slice(skip, skip + limit);

    return res.json({
      success: true,
      data: paged,
      pagination: {
        total,
        page,
        limit,
        pages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (error) {
    console.error("[MERCHANT SALES LIST ERROR]", error);
    return res.status(500).json({ success: false, message: "Could not load sales history." });
  }
};

const getMerchantEventSaleDetail = async (req, res) => {
  try {
    const { bookingId } = req.params;
    if (!mongoose.isValidObjectId(bookingId)) {
      return res.status(400).json({ success: false, message: "Invalid booking ID." });
    }

    const booking = await EventBooking.findOne({
      _id: bookingId,
      issuedBy: req.user.id,
      saleChannel: "MERCHANT",
    })
      .populate("eventId", "title images location schedule status")
      .lean();

    if (!booking) {
      return res.status(404).json({ success: false, message: "Event sale not found." });
    }

    const tickets = await UserEventTicket.find({ bookingId: booking._id }).lean();

    return res.json({
      success: true,
      data: { booking, tickets: tickets.map(sanitizeMerchantEventTicket) },
    });
  } catch (error) {
    console.error("[MERCHANT EVENT SALE DETAIL ERROR]", error);
    return res.status(500).json({ success: false, message: "Could not load event sale details." });
  }
};

const getMerchantVenueSaleDetail = async (req, res) => {
  try {
    const { bookingId } = req.params;
    if (!mongoose.isValidObjectId(bookingId)) {
      return res.status(400).json({ success: false, message: "Invalid booking ID." });
    }

    const booking = await EventCenterBooking.findOne({
      _id: bookingId,
      issuedBy: req.user.id,
      saleChannel: "MERCHANT",
    })
      .populate("eventCenter", "venueName images location timeZone")
      .lean();

    if (!booking) {
      return res.status(404).json({ success: false, message: "Venue sale not found." });
    }

    return res.json({
      success: true,
      data: { booking: sanitizeMerchantVenueBooking(booking) },
    });
  } catch (error) {
    console.error("[MERCHANT VENUE SALE DETAIL ERROR]", error);
    return res.status(500).json({ success: false, message: "Could not load venue sale details." });
  }
};

const createDashboardBucket = () => ({
  volumeMinor: 0,
  ordersCount: 0,
  eventTicketsCount: 0,
  venueBookingsCount: 0,
});

const createDashboardSummary = () => ({
  today: createDashboardBucket(),
  last7Days: createDashboardBucket(),
  allTime: createDashboardBucket(),
});

const getMerchantDashboard = async (req, res) => {
  try {
    const merchantId = mongoose.isValidObjectId(req.user.id)
      ? new mongoose.Types.ObjectId(req.user.id)
      : req.user.id;
    const now = new Date();
    const startOfToday = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

    const completedMatch = {
      issuedBy: merchantId,
      saleChannel: "MERCHANT",
      paymentStatus: "COMPLETED",
      status: { $ne: "CANCELLED" },
      paymentResolutionRequired: { $ne: true },
    };

    const buildWindowGroup = (countExpr, isVenue) => ({
      $group: {
        _id: "$currency",
        volumeMinor: { $sum: "$amountMinor" },
        ordersCount: { $sum: 1 },
        ...(isVenue
          ? { venueBookingsCount: { $sum: 1 } }
          : { eventTicketsCount: { $sum: countExpr } }),
      },
    });

    const [eventFacetRows, venueFacetRows, recentEvents, recentVenues] =
      await Promise.all([
        EventBooking.aggregate([
          { $match: completedMatch },
          {
            $project: {
              currency: { $toUpper: { $ifNull: ["$currency", "NGN"] } },
              amountMinor: { $ifNull: ["$totalAmount", 0] },
              ticketsCount: { $sum: "$items.quantity" },
              createdAt: 1,
            },
          },
          {
            $facet: {
              today: [
                { $match: { createdAt: { $gte: startOfToday } } },
                buildWindowGroup("$ticketsCount", false),
              ],
              last7Days: [
                { $match: { createdAt: { $gte: sevenDaysAgo } } },
                buildWindowGroup("$ticketsCount", false),
              ],
              allTime: [buildWindowGroup("$ticketsCount", false)],
            },
          },
        ]),
        EventCenterBooking.aggregate([
          { $match: completedMatch },
          {
            $project: {
              currency: {
                $toUpper: { $ifNull: ["$totalPrice.currency", "NGN"] },
              },
              amountMinor: {
                $round: [
                  { $multiply: [{ $ifNull: ["$totalPrice.amount", 0] }, 100] },
                  0,
                ],
              },
              createdAt: 1,
            },
          },
          {
            $facet: {
              today: [
                { $match: { createdAt: { $gte: startOfToday } } },
                buildWindowGroup(0, true),
              ],
              last7Days: [
                { $match: { createdAt: { $gte: sevenDaysAgo } } },
                buildWindowGroup(0, true),
              ],
              allTime: [buildWindowGroup(0, true)],
            },
          },
        ]),
        EventBooking.find({ issuedBy: merchantId, saleChannel: "MERCHANT" })
          .populate("eventId", "title images location schedule")
          .sort({ createdAt: -1 })
          .limit(5)
          .lean(),
        EventCenterBooking.find({ issuedBy: merchantId, saleChannel: "MERCHANT" })
          .populate("eventCenter", "venueName images location")
          .sort({ createdAt: -1 })
          .limit(5)
          .lean(),
      ]);

    const byCurrency = {};
    const mergeFacet = (facetDoc = {}, isVenue = false) => {
      for (const windowName of ["today", "last7Days", "allTime"]) {
        const rows = Array.isArray(facetDoc[windowName])
          ? facetDoc[windowName]
          : [];
        for (const row of rows) {
          const code = String(row._id || "NGN").toUpperCase();
          if (!byCurrency[code]) {
            byCurrency[code] = createDashboardSummary();
          }
          const target = byCurrency[code][windowName];
          target.volumeMinor += Number(row.volumeMinor || 0);
          target.ordersCount += Number(row.ordersCount || 0);
          if (isVenue) {
            target.venueBookingsCount += Number(
              row.venueBookingsCount ?? row.ordersCount ?? 0,
            );
          } else {
            target.eventTicketsCount += Number(row.eventTicketsCount || 0);
          }
        }
      }
    };

    mergeFacet(eventFacetRows?.[0], false);
    mergeFacet(venueFacetRows?.[0], true);

    const availableCurrencies = Object.keys(byCurrency).sort(
      (a, b) =>
        (byCurrency[b]?.allTime?.ordersCount || 0) -
        (byCurrency[a]?.allTime?.ordersCount || 0),
    );
    if (availableCurrencies.length === 0) {
      availableCurrencies.push("NGN");
    }

    const requestedCurrency =
      typeof req.query.currency === "string"
        ? req.query.currency.trim().toUpperCase()
        : "";
    const currency =
      requestedCurrency &&
      (byCurrency[requestedCurrency] || /^[A-Z]{3}$/.test(requestedCurrency))
        ? requestedCurrency
        : byCurrency.NGN || Object.keys(byCurrency).length === 0
          ? "NGN"
          : availableCurrencies[0];

    const recentSales = [
      ...recentEvents.map(mapEventSaleSummary),
      ...recentVenues.map(mapVenueSaleSummary),
    ]
      .sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      )
      .slice(0, 5);

    return res.json({
      success: true,
      data: {
        currency,
        availableCurrencies,
        summary: byCurrency[currency] || createDashboardSummary(),
        byCurrency,
        recentSales,
      },
    });
  } catch (error) {
    console.error("[MERCHANT DASHBOARD ERROR]", error);
    return res
      .status(500)
      .json({ success: false, message: "Could not load merchant dashboard." });
  }
};

module.exports = {
  getMerchantListings,
  getMerchantDiscoveryHome,
  getMerchantEventById,
  getMerchantVenueById,
  lookupCustomerByEmail,
  quoteMerchantEventSale,
  createMerchantEventSale,
  getMerchantEventSaleStatus,
  verifyMerchantEventSale,
  quoteMerchantVenueSale,
  createMerchantVenueSale,
  verifyMerchantVenueSale,
  getMerchantSales,
  getMerchantEventSaleDetail,
  getMerchantVenueSaleDetail,
  getMerchantDashboard,
};
