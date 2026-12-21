const Event = require("../../models/client/event.schema");
const Ticket = require("../../models/client/eventTicketType.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const { isListingMunasabaVerified } = require("../../services/munasabaVerification.service");

/**
 * Escape special regex characters to prevent ReDoS attacks
 */
function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 📋 Get Aggregated Listings (Events and Event Centers)
const getListings = async (req, res, options = {}) => {
  const { munasabaVerifiedOnly = false } = options;
  try {
    const {
      q,
      location,
      eventTypes,
      venueTypes,
      amenities,
      minPrice,
      maxPrice,
      minCapacity,
      bookingType,
      listingType,
      page = 1,
      limit = 20,
    } = req.query;

    const invalid = message => res.status(400).json({ message });
    for (const [key, value] of Object.entries({ minPrice, maxPrice, minCapacity })) {
      if (value === undefined || value === "") continue;
      if (typeof value !== "string" || !/^\d+(\.\d{1,2})?$/.test(value) || !Number.isFinite(Number(value)) ||
          (key === "minCapacity" && !Number.isSafeInteger(Number(value)))) return invalid("Enter valid non-negative prices and a whole-number capacity.");
    }
    if (minPrice && maxPrice && Number(minPrice) > Number(maxPrice)) return invalid("Maximum price must be at least the minimum price.");
    if (listingType && !["event", "eventCenter"].includes(listingType)) return invalid("Choose events or venues.");
    if (bookingType && !["INSTANT", "REVIEW"].includes(bookingType)) return invalid("Choose a valid booking option.");

    const availability = require("../../services/venueSearchAvailability.service");
    const selection = availability.requestedDates(req.query);
    if (selection) {
      const settings = await require("../../services/eventCenterSettings.service").getEventCenterSettings();
      const rules = require("../../services/venueBookingRules.service");
      const horizon = settings.booking.maximumBookingDate || rules.lastBookableDay(require("../../services/bookingAttendance.service").dayOf(new Date()), settings.booking.maximumBookingWindowMonths || 12);
      if (selection.selectedDates.some(d => d.date > horizon)) return res.status(400).json({ message: "Dates exceed the platform booking window." });
    }
    const pageNum = Math.max(1, parseInt(page) || 1);
    const limitNum = Math.min(50, Math.max(1, parseInt(limit) || 20));
    const skip = (pageNum - 1) * limitNum;

    const showEvents = !selection && (!listingType || listingType === "event");
    const showCenters = !!selection || !listingType || listingType === "eventCenter";

    let enrichedEvents = [];
    let enrichedEventCenters = [];

    // --- 1️⃣ Process Events ---
    if (showEvents) {
      const eventQuery = {
        status: "LISTED",
        "moderation.status": { $nin: ["UNLISTED", "CANCELLED"] },
        ...(munasabaVerifiedOnly ? { "munasabaVerification.status": "VERIFIED" } : {}),
      };

      if (q) eventQuery.title = { $regex: escapeRegex(q), $options: "i" };
      if (location) {
        const escapedLocation = escapeRegex(location);
        eventQuery.$or = [
          { "location.addressString": { $regex: escapedLocation, $options: "i" } },
          { "location.city": { $regex: escapedLocation, $options: "i" } },
          { "location.country": { $regex: escapedLocation, $options: "i" } },
        ];
      }
      if (eventTypes) {
        const typesArray = Array.isArray(eventTypes) ? eventTypes : [eventTypes];
        if (typesArray.length > 0) eventQuery.eventType = { $in: typesArray };
      }
      if (minCapacity) eventQuery.capacity = { $gte: Number(minCapacity) };

      const rawEvents = await Event.find(eventQuery).lean();
      const events = munasabaVerifiedOnly
        ? rawEvents.filter((event) => isListingMunasabaVerified(event, "event"))
        : rawEvents;

      // Batch fetch all tickets for all events (fixes N+1 query)
      const eventIds = events.map(e => e._id);
      const allTickets = await Ticket.find({ eventId: { $in: eventIds } }).lean();

      // Group tickets by eventId
      const ticketsByEvent = {};
      allTickets.forEach(ticket => {
        const eid = ticket.eventId.toString();
        if (!ticketsByEvent[eid]) ticketsByEvent[eid] = [];
        ticketsByEvent[eid].push(ticket);
      });

      enrichedEvents = events.map(event => {
        const tickets = ticketsByEvent[event._id.toString()] || [];
        let lowestPrice = null;
        let maxPriceVal = null;
        let currency = null;

        if (tickets.length > 0) {
          const validTickets = tickets.filter(t => t.ticketType === "PAID" || t.ticketType === "FREE");
          if (validTickets.length > 0) {
            const prices = validTickets.map(t => t.ticketType === "FREE" ? 0 : (t.price?.amountCents / 100));
            lowestPrice = Math.min(...prices);
            maxPriceVal = Math.max(...prices);
            const minTicket = validTickets.find(t => (t.ticketType === "FREE" ? 0 : (t.price?.amountCents / 100)) === lowestPrice) || validTickets[0];
            currency = {
              code: minTicket.currency?.code || "USD",
              symbol: minTicket.currency?.symbol || "$"
            };
          }
        }

        return {
          id: event._id,
          title: event.title,
          status: event.status,
          images: event.images,
          location: event.location,
          schedule: event.schedule,
          eventType: event.eventType,
          price: lowestPrice !== null ? {
            amount: lowestPrice,
            maxAmount: maxPriceVal,
            currency: currency.code,
            symbol: currency.symbol
          } : null,
          type: "event",
          createdAt: event.createdAt
        };
      });

      // Filter events by price (post-enrichment)
      if (minPrice || maxPrice) {
        enrichedEvents = enrichedEvents.filter(e => {
          if (!e.price) return false;
          const min = minPrice ? Number(minPrice) : 0;
          const max = maxPrice ? Number(maxPrice) : Infinity;
          return e.price.amount >= min && e.price.amount <= max;
        });
      }
    }

    // --- 2️⃣ Process Event Centers ---
    if (showCenters) {
      const centerQuery = {
        status: "LISTED",
        archivedAt: null,
        "moderation.status": { $nin: ["UNLISTED", "CANCELLED"] },
        ...(munasabaVerifiedOnly ? { "munasabaVerification.status": "VERIFIED" } : {}),
      };

      if (q) centerQuery.venueName = { $regex: escapeRegex(q), $options: "i" };
      if (location) {
        const escapedLocation = escapeRegex(location);
        centerQuery.$or = [
          { "location.addressString": { $regex: escapedLocation, $options: "i" } },
          { "location.city": { $regex: escapedLocation, $options: "i" } },
          { "location.country": { $regex: escapedLocation, $options: "i" } },
        ];
      }
      if (venueTypes) {
        const typesArray = Array.isArray(venueTypes) ? venueTypes : [venueTypes];
        if (typesArray.length > 0) centerQuery.venueType = { $in: typesArray };
      }
      if (amenities) {
        const amenitiesArray = Array.isArray(amenities) ? amenities : [amenities];
        if (amenitiesArray.length > 0) centerQuery.amenities = { $all: amenitiesArray };
      }
      if (minPrice) centerQuery["basePrice.amount"] = { $gte: Number(minPrice) };
      if (maxPrice) centerQuery["basePrice.amount"] = { ...centerQuery["basePrice.amount"], $lte: Number(maxPrice) };
      if (minCapacity) centerQuery["capacity.max"] = { $gte: Number(minCapacity) };
      if (bookingType) centerQuery.bookingSettings = bookingType;

      const rawEventCenters = await EventCenter.find(centerQuery).lean();
      const eventCenters = munasabaVerifiedOnly
        ? rawEventCenters.filter((center) => isListingMunasabaVerified(center, "event-center"))
        : rawEventCenters;

      enrichedEventCenters = eventCenters.filter(center => availability.available(center, selection)).map((center) => {
        const prices = [];
        if (center.basePrice?.amount !== undefined) prices.push(center.basePrice.amount);
        if (center.weekendPrice?.amount !== undefined) prices.push(center.weekendPrice.amount);

        const lowestAmount = center.basePrice?.amount ?? null;
        const maxAmount = prices.length > 0 ? Math.max(...prices) : null;
        const currencyCode = center.basePrice?.currency || center.weekendPrice?.currency || "USD";

        return {
          id: center._id,
          venueType: center.venueType,
          venueName: center.venueName,
          status: center.status,
          images: center.images,
          location: center.location,
          capacity: center.capacity?.max,
          price: lowestAmount !== null ? {
            amount: lowestAmount,
            maxAmount: maxAmount,
            currency: currencyCode,
            unit: center.basePrice?.unit,
          } : null,
          type: "eventCenter",
          createdAt: center.createdAt
        };
      });
    }

    // --- 3️⃣ Combine, Sort, and Paginate ---
    const allListings = [...enrichedEvents, ...enrichedEventCenters].sort(
      (a, b) => new Date(b.createdAt) - new Date(a.createdAt)
    );

    const total = allListings.length;
    const paginatedListings = allListings.slice(skip, skip + limitNum);

    res.json({
      success: true,
      message: "Listings aggregated successfully",
      count: paginatedListings.length,
      data: paginatedListings,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        pages: Math.ceil(total / limitNum),
      },
    });
  } catch (err) {
    if (err.status || err.statusCode) return res.status(err.status || err.statusCode).json({ message: err.message });
    console.error("[GET LISTINGS] ERROR:", err);
    res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
};

module.exports = {
  getListings,
};
