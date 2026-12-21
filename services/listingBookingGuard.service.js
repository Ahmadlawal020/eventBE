const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const UserEventTicket = require("../models/client/userEventTicket.schema");
const { bookingSessions } = require("./bookingAttendance.service");
const { resolveVenueTimeZone } = require("./locationTimeZone");
const { occurrenceFilter } = require("./eventOccurrence.service");
const { NOTIFICATION_TYPES } = require("../constants/notificationTypes");

const norm = (val) => (typeof val === "string" ? val.trim().toLowerCase() : "");
const str = (val) => (typeof val === "string" ? val.trim() : "");

/**
 * Calculates distance in meters between two { latitude, longitude } objects,
 * or null if either coordinate pair is incomplete.
 */
function haversineMeters(a, b) {
  if (
    !a ||
    !b ||
    !Number.isFinite(a.latitude) ||
    !Number.isFinite(a.longitude) ||
    !Number.isFinite(b.latitude) ||
    !Number.isFinite(b.longitude)
  ) {
    return null;
  }
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);
  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLon * sinLon;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Captures a complete immutable venue contract snapshot at booking creation time.
 */
function buildVenueBookingSnapshot(venue = {}) {
  const sortedImages = [...(venue.images || [])]
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .slice(0, 10)
    .map((img, idx) => ({ url: img.url, position: img.position ?? idx }));

  return {
    venueName: str(venue.venueName),
    venueType: str(venue.venueType),
    hallType: str(venue.hallType),
    venueSetting: str(venue.venueSetting),
    ...(venue.capacity?.max != null ? { capacity: { max: venue.capacity.max } } : {}),
    coverImage: sortedImages[0]?.url || "",
    images: sortedImages,
    location: {
      addressString: str(venue.location?.addressString),
      street: str(venue.location?.street),
      building: str(venue.location?.building),
      flat: str(venue.location?.flat),
      area: str(venue.location?.area),
      locality: str(venue.location?.locality),
      district: str(venue.location?.district),
      city: str(venue.location?.city),
      state: str(venue.location?.state || venue.location?.district),
      postcode: str(venue.location?.postcode),
      country: str(venue.location?.country),
      countryCode: str(venue.location?.countryCode),
      coordinates: {
        latitude: venue.location?.coordinates?.latitude,
        longitude: venue.location?.coordinates?.longitude,
      },
    },
    amenities: Array.isArray(venue.amenities) ? [...venue.amenities] : [],
    venueRules: Array.isArray(venue.venueRules) ? [...venue.venueRules] : [],
    customVenueRules: Array.isArray(venue.customVenueRules)
      ? venue.customVenueRules.map((r) => ({
          title: str(r?.title),
          description: str(r?.description),
        }))
      : [],
    safety: Array.isArray(venue.safety) ? [...venue.safety] : [],
    ...(venue.checkIn
      ? {
          checkIn: {
            isFlexible: venue.checkIn.isFlexible,
            start: venue.checkIn.start,
            end: venue.checkIn.end,
          },
        }
      : {}),
    ...(venue.checkOut ? { checkOut: { time: venue.checkOut.time } } : {}),
    handoverDetails: str(venue.handoverDetails),
    loadingDockDetails: str(venue.loadingDockDetails),
    guestAccess: str(venue.guestAccess || venue.guestAccessDescription),
    transit: str(venue.transit || venue.transitDescription),
    timeZone: require("./locationTimeZone").resolveVenueTimeZone(venue),
    snapshotAt: new Date(),
  };
}

/**
 * Returns active upcoming manual bookings present on a venue's calendar arrays.
 */
function findActiveUpcomingManualVenueBookings(venue, now = new Date()) {
  if (!venue) return [];
  const venueTz = resolveVenueTimeZone(venue);
  const nowMs = now.getTime();
  const entries = [
    ...(venue.availability?.unavailableDates || []),
    ...(venue.availability?.unavailableSlots || []),
  ];
  const seen = new Map();
  entries.forEach((entry, idx) => {
    if (!entry || typeof entry !== "object" || entry.type !== "MANUAL" || entry.holdId) {
      return;
    }
    const unit = entry.bookingUnit || (entry.startTime ? "hour" : "day");
    const sessions = bookingSessions({ selectedDates: [entry], bookingUnit: unit }, venueTz);
    if (!sessions.some((s) => new Date(s.endsAt).getTime() > nowMs)) {
      return;
    }
    const key = String(entry.bookingId || entry._id || idx);
    if (!seen.has(key)) {
      seen.set(key, {
        _id: key,
        bookingId: key,
        bookingType: "MANUAL",
        clientName: entry.clientName || "",
      });
    }
  });
  return [...seen.values()];
}

/**
 * Returns active upcoming platform bookings (and upcoming manual bookings when venueDoc is passed)
 * for a venue (where at least one booked session has not ended yet, and unpaid reservations have not expired).
 */
async function findActiveUpcomingVenueBookings(
  venueId,
  session = null,
  now = new Date(),
  venueDoc = null,
) {
  const query = EventCenterBooking.find({
    eventCenter: venueId,
    status: { $in: ["PENDING_REVIEW", "ACTIVE", "CONFIRMED"] },
    paymentStatus: { $in: ["PENDING", "COMPLETED"] },
  }).select("_id buyer selectedDates bookingUnit status paymentStatus reservationExpiresAt");

  if (session) query.session(session);
  const candidates = await query.lean();

  const nowMs = now.getTime();
  const platformBookings = (candidates || []).filter((booking) => {
    if (
      booking.paymentStatus === "PENDING" &&
      booking.reservationExpiresAt &&
      new Date(booking.reservationExpiresAt).getTime() <= nowMs
    ) {
      return false;
    }
    const sessions = bookingSessions(booking);
    return sessions.some((s) => new Date(s.endsAt).getTime() > nowMs);
  });

  if (!venueDoc) return platformBookings;
  const manualBookings = findActiveUpcomingManualVenueBookings(venueDoc, now);
  return [...platformBookings, ...manualBookings];
}

/**
 * Evaluates a proposed EventCenter edit when active upcoming bookings exist.
 * Blocks bait-and-switch identity mutations and identifies operational updates that
 * must notify active buyers.
 */
function evaluateVenuePostBookingEdit(previousVenue = {}, candidateVenue = {}, patchKeys = []) {
  const keySet = new Set(patchKeys);

  // 1. Venue Name lock
  if (
    keySet.has("venueName") &&
    str(previousVenue.venueName) &&
    str(candidateVenue.venueName) !== str(previousVenue.venueName)
  ) {
    return {
      blockedReason:
        "You cannot change the venue name while guests have upcoming bookings. Create a new listing if you want to list a different property.",
      code: "ACTIVE_BOOKINGS_LOCK",
      operationalChanges: [],
    };
  }

  // 2. Venue Type / Hall Type / Setting lock
  for (const [field, label] of [
    ["venueType", "venue type"],
    ["hallType", "hall type"],
    ["venueSetting", "venue setting"],
  ]) {
    if (
      keySet.has(field) &&
      str(previousVenue[field]) &&
      str(candidateVenue[field]) !== str(previousVenue[field])
    ) {
      return {
        blockedReason: `You cannot change the ${label} while guests have upcoming bookings.`,
        code: "ACTIVE_BOOKINGS_LOCK",
        operationalChanges: [],
      };
    }
  }

  // 3. Physical Location & Coordinates lock
  if (keySet.has("location")) {
    const prevLoc = previousVenue.location || {};
    const nextLoc = candidateVenue.location || {};

    for (const [locField, label] of [
      ["countryCode", "country"],
      ["country", "country"],
      ["city", "city"],
      ["street", "street address"],
    ]) {
      if (norm(prevLoc[locField]) && norm(nextLoc[locField]) !== norm(prevLoc[locField])) {
        return {
          blockedReason: `You cannot change the venue's ${label} while guests have upcoming bookings. Create a new listing for a different location.`,
          code: "ACTIVE_BOOKINGS_LOCK",
          operationalChanges: [],
        };
      }
    }

    const movedMeters = haversineMeters(prevLoc.coordinates, nextLoc.coordinates);
    if (movedMeters !== null && movedMeters > 200) {
      return {
        blockedReason:
          "You cannot move the venue's map location by more than 200 meters while guests have upcoming bookings.",
        code: "ACTIVE_BOOKINGS_LOCK",
        operationalChanges: [],
      };
    }
  }

  // 4. Capacity reduction lock (increasing capacity is allowed)
  if (keySet.has("capacity")) {
    const prevMax = previousVenue.capacity?.max;
    const nextMax = candidateVenue.capacity?.max;
    if (Number.isFinite(prevMax) && Number.isFinite(nextMax) && nextMax < prevMax) {
      return {
        blockedReason: `You cannot reduce venue capacity below ${prevMax} while guests have upcoming bookings.`,
        code: "ACTIVE_BOOKINGS_LOCK",
        operationalChanges: [],
      };
    }
  }

  // 5. Removing promised amenities lock (adding amenities is allowed)
  if (keySet.has("amenities")) {
    const prevAmenities = Array.isArray(previousVenue.amenities) ? previousVenue.amenities : [];
    const nextSet = new Set(Array.isArray(candidateVenue.amenities) ? candidateVenue.amenities : []);
    const removed = prevAmenities.filter((item) => !nextSet.has(item));
    if (removed.length > 0) {
      return {
        blockedReason:
          "You cannot remove advertised amenities while guests have upcoming bookings. You may still add new amenities.",
        code: "ACTIVE_BOOKINGS_LOCK",
        operationalChanges: [],
      };
    }
  }

  // 6. Removing existing gallery photos lock (adding new photos or reordering is allowed)
  if (keySet.has("images")) {
    const prevImages = Array.isArray(previousVenue.images) ? previousVenue.images : [];
    const nextPublicIds = new Set(
      (Array.isArray(candidateVenue.images) ? candidateVenue.images : [])
        .map((img) => img?.publicId)
        .filter(Boolean),
    );
    const removedPhotos = prevImages.filter(
      (img) => img?.publicId && !nextPublicIds.has(img.publicId),
    );
    if (removedPhotos.length > 0) {
      return {
        blockedReason:
          "You cannot remove existing venue photos while guests have upcoming bookings. You may upload additional photos.",
        code: "ACTIVE_BOOKINGS_LOCK",
        operationalChanges: [],
      };
    }
  }

  // 6b. Pricing currency lock when active bookings exist (switching unit & amount updates stay allowed)
  if (keySet.has("basePrice")) {
    const prevCurrency = norm(previousVenue.basePrice?.currency);
    const nextCurrency = norm(candidateVenue.basePrice?.currency);
    if (prevCurrency && nextCurrency && prevCurrency !== nextCurrency) {
      return {
        blockedReason:
          "You cannot change the venue currency while guests have upcoming bookings.",
        code: "ACTIVE_BOOKINGS_LOCK",
        operationalChanges: [],
      };
    }
  }

  // Collect permitted operational updates that active buyers should be notified about
  const operationalChanges = [];
  if (
    (keySet.has("checkIn") &&
      JSON.stringify(previousVenue.checkIn || {}) !== JSON.stringify(candidateVenue.checkIn || {})) ||
    (keySet.has("checkOut") &&
      JSON.stringify(previousVenue.checkOut || {}) !== JSON.stringify(candidateVenue.checkOut || {}))
  ) {
    operationalChanges.push("Check-in / check-out schedule");
  }

  if (
    (keySet.has("handoverDetails") &&
      str(previousVenue.handoverDetails) !== str(candidateVenue.handoverDetails)) ||
    (keySet.has("loadingDockDetails") &&
      str(previousVenue.loadingDockDetails) !== str(candidateVenue.loadingDockDetails))
  ) {
    operationalChanges.push("Handover & loading dock instructions");
  }

  if (
    (keySet.has("guestAccess") &&
      str(previousVenue.guestAccess) !== str(candidateVenue.guestAccess)) ||
    (keySet.has("guestAccessDescription") &&
      str(previousVenue.guestAccessDescription) !== str(candidateVenue.guestAccessDescription)) ||
    (keySet.has("transit") && str(previousVenue.transit) !== str(candidateVenue.transit)) ||
    (keySet.has("transitDescription") &&
      str(previousVenue.transitDescription) !== str(candidateVenue.transitDescription)) ||
    (keySet.has("arrivalGuide") &&
      JSON.stringify(previousVenue.arrivalGuide || {}) !==
        JSON.stringify(candidateVenue.arrivalGuide || {}))
  ) {
    operationalChanges.push("Arrival & access directions");
  }

  if (
    (keySet.has("venueRules") &&
      JSON.stringify(previousVenue.venueRules || []) !==
        JSON.stringify(candidateVenue.venueRules || [])) ||
    (keySet.has("customVenueRules") &&
      JSON.stringify(previousVenue.customVenueRules || []) !==
        JSON.stringify(candidateVenue.customVenueRules || []))
  ) {
    operationalChanges.push("Venue rules (your original booked terms remain protected on your pass)");
  }

  if (keySet.has("location")) {
    const prevLoc = previousVenue.location || {};
    const nextLoc = candidateVenue.location || {};
    if (
      str(prevLoc.building) !== str(nextLoc.building) ||
      str(prevLoc.flat) !== str(nextLoc.flat) ||
      str(prevLoc.addressString) !== str(nextLoc.addressString)
    ) {
      operationalChanges.push("Building / landmark arrival details");
    }
  }

  return {
    blockedReason: null,
    code: null,
    operationalChanges,
  };
}

/**
 * Finds active unredeemed tickets for an event occurrence.
 */
async function findActiveEventTickets(eventId, occurrence = 0, session = null) {
  const query = UserEventTicket.find({
    eventId,
    ...occurrenceFilter(occurrence || 0),
    status: "UNREDEEMED",
  }).select("_id owner bookingId");
  if (session) query.session(session);
  return (await query.lean()) || [];
}

/**
 * Evaluates a proposed Event edit when active unredeemed tickets exist.
 * Blocks cross-city/country moves and category swaps; flags operational updates
 * (title, local venue address, arrival guide, performers) for buyer notification.
 */
function evaluateEventPostBookingEdit(previousEvent = {}, candidateEvent = {}, patchKeys = []) {
  const keySet = new Set(patchKeys);

  if (
    keySet.has("eventType") &&
    str(previousEvent.eventType) &&
    str(candidateEvent.eventType) !== str(previousEvent.eventType)
  ) {
    return {
      blockedReason:
        "You cannot change the event category after tickets have been issued.",
      code: "ACTIVE_TICKETS_LOCK",
      operationalChanges: [],
    };
  }

  if (keySet.has("location")) {
    const prevLoc = previousEvent.location || {};
    const nextLoc = candidateEvent.location || {};
    for (const [locField, label] of [
      ["countryCode", "country"],
      ["country", "country"],
      ["city", "city"],
    ]) {
      if (norm(prevLoc[locField]) && norm(nextLoc[locField]) !== norm(prevLoc[locField])) {
        return {
          blockedReason: `You cannot move an event to a different ${label} after tickets have been issued. Cancel the event to refund ticket holders, then create a new event.`,
          code: "ACTIVE_TICKETS_LOCK",
          operationalChanges: [],
        };
      }
    }
  }

  const operationalChanges = [];
  if (keySet.has("title") && str(previousEvent.title) !== str(candidateEvent.title)) {
    operationalChanges.push(`Event title updated to "${str(candidateEvent.title)}"`);
  }

  if (keySet.has("location")) {
    const prevLoc = previousEvent.location || {};
    const nextLoc = candidateEvent.location || {};
    const movedMeters = haversineMeters(prevLoc.coordinates, nextLoc.coordinates);
    const addressDiff =
      str(prevLoc.addressString) !== str(nextLoc.addressString) ||
      str(prevLoc.street) !== str(nextLoc.street) ||
      str(prevLoc.building) !== str(nextLoc.building) ||
      str(prevLoc.area) !== str(nextLoc.area) ||
      (movedMeters !== null && movedMeters > 50);
    if (addressDiff) {
      operationalChanges.push("Event venue / street address updated");
    }
  }

  if (
    keySet.has("arrivalGuide") &&
    JSON.stringify(previousEvent.arrivalGuide || {}) !==
      JSON.stringify(candidateEvent.arrivalGuide || {})
  ) {
    operationalChanges.push("Arrival & check-in guide updated");
  }

  if (
    keySet.has("performers") &&
    JSON.stringify(previousEvent.performers || []) !==
      JSON.stringify(candidateEvent.performers || [])
  ) {
    operationalChanges.push("Performer lineup updated");
  }

  return {
    blockedReason: null,
    code: null,
    operationalChanges,
  };
}

/**
 * Dispatches BOOKING_LISTING_UPDATED notifications to distinct buyers with active venue bookings.
 */
async function notifyVenueBuyersOfListingUpdate({
  venue,
  bookings = [],
  changes = [],
  actorId = null,
}) {
  if (!venue || !bookings.length || !changes.length) return;
  const { dispatchNotification } = require("./notification/notification.service");

  // Group by buyer so a buyer with 2 bookings gets one clear notification referencing their first booking
  const byBuyer = new Map();
  const manualBookings = [];
  for (const b of bookings) {
    if (b.bookingType === "MANUAL") {
      manualBookings.push(b);
      continue;
    }
    const buyerId = String(b.buyer || "");
    if (buyerId && !byBuyer.has(buyerId)) {
      byBuyer.set(buyerId, b);
    }
  }

  const summary = changes.join(", ");
  const venueName = venue.venueName || "your booked venue";

  const tasks = [...byBuyer.entries()].map(([buyerId, booking]) =>
    dispatchNotification({
      recipient: buyerId,
      sender: actorId,
      type: NOTIFICATION_TYPES.BOOKING_LISTING_UPDATED,
      title: `Update for Your Booking at ${venueName}`,
      message: `The host updated ${summary.toLowerCase()}. Your original booked terms remain saved on your booking pass.`,
      referenceId: booking._id,
      referenceType: "EventCenterBooking",
      data: {
        screen: "TicketDetails",
        ticketId: String(booking._id),
        venueId: String(venue._id),
        changes,
      },
      email: {
        subject: `Booking Update: ${venueName} - Munasaba`,
      },
    }),
  );

  const manualIds = [...new Set(manualBookings.map((b) => String(b.bookingId || b._id || "")).filter(Boolean))];
  if (manualIds.length > 0 && venue?._id) {
    const BookingOperations = require("../models/client/bookingOperations.schema");
    const linked = await BookingOperations.find({
      eventCenter: venue._id,
      bookingId: { $in: manualIds },
      customerId: { $ne: null },
    })
      .select("bookingId customerId")
      .lean();
    const byCustomer = new Map();
    for (const op of linked || []) {
      const custId = String(op.customerId || "");
      if (custId && !byBuyer.has(custId) && !byCustomer.has(custId)) {
        byCustomer.set(custId, op);
      }
    }
    for (const [custId, op] of byCustomer.entries()) {
      tasks.push(
        dispatchNotification({
          recipient: custId,
          sender: actorId,
          type: NOTIFICATION_TYPES.BOOKING_LISTING_UPDATED,
          title: `Update for Your Booking at ${venueName}`,
          message: `The host updated ${summary.toLowerCase()}. Check your linked direct venue booking for the latest arrival details.`,
          referenceType: "EventCenter",
          referenceId: venue._id,
          data: {
            screen: "ManualVenueBooking",
            bookingId: String(op.bookingId),
            venueId: String(venue._id),
            changes,
          },
          email: {
            subject: `Booking Update: ${venueName} - Munasaba`,
          },
        }),
      );
    }
  }

  await Promise.allSettled(tasks);
}

/**
 * Dispatches EVENT_DETAILS_UPDATED notifications to distinct unredeemed ticket holders.
 */
async function notifyEventHoldersOfDetailsUpdate({
  event,
  tickets = [],
  changes = [],
  actorId = null,
}) {
  if (!event || !tickets.length || !changes.length) return;
  const { dispatchNotification } = require("./notification/notification.service");

  const byOwner = new Map();
  for (const t of tickets) {
    const ownerId = String(t.owner || "");
    if (ownerId && !byOwner.has(ownerId)) {
      byOwner.set(ownerId, t);
    }
  }

  const summary = changes.join("; ");
  const eventTitle = event.title || "your upcoming event";

  await Promise.allSettled(
    [...byOwner.entries()].map(([ownerId, ticket]) =>
      dispatchNotification({
        recipient: ownerId,
        sender: actorId,
        type: NOTIFICATION_TYPES.EVENT_DETAILS_UPDATED,
        title: `Event Update: ${eventTitle}`,
        message: `${summary}. Open your ticket in Munasaba to review both your original ticket snapshot and the latest event info.`,
        referenceId: event._id,
        referenceType: "Event",
        data: {
          screen: "Tickets",
          ticketId: String(ticket._id),
          eventId: String(event._id),
          changes,
        },
        email: {
          subject: `Event Update: ${eventTitle} - Munasaba`,
        },
      }),
    ),
  );
}

/**
 * Summarizes active booking edit locks for organiser mobile editor screens.
 */
async function getVenueBookingLockSummary(venue = {}, session = null, now = new Date()) {
  if (!venue?._id) {
    return {
      hasActiveBookings: false,
      activeBookingCount: 0,
      activePlatformBookingCount: 0,
      activeManualBookingCount: 0,
      minLockedCapacity: null,
      lockedAmenities: [],
      lockedImagePublicIds: [],
    };
  }
  const activeBookings = await findActiveUpcomingVenueBookings(venue._id, session, now, venue);
  const activeManualBookingCount = activeBookings.filter((b) => b.bookingType === "MANUAL").length;
  const activePlatformBookingCount = activeBookings.length - activeManualBookingCount;
  const locked = activeBookings.length > 0;
  return {
    hasActiveBookings: locked,
    activeBookingCount: activeBookings.length,
    activePlatformBookingCount,
    activeManualBookingCount,
    minLockedCapacity:
      locked && Number.isFinite(venue.capacity?.max) ? venue.capacity.max : null,
    lockedAmenities:
      locked && Array.isArray(venue.amenities) ? [...venue.amenities] : [],
    lockedImagePublicIds:
      locked && Array.isArray(venue.images)
        ? venue.images.map((img) => img?.publicId).filter(Boolean)
        : [],
  };
}

/**
 * Summarizes unredeemed ticket edit locks for organiser event editor screens.
 */
async function getEventBookingLockSummary(event = {}, session = null) {
  if (!event?._id) {
    return {
      hasActiveTickets: false,
      activeTicketCount: 0,
    };
  }
  const activeTickets = await findActiveEventTickets(
    event._id,
    event.occurrence || 0,
    session,
  );
  return {
    hasActiveTickets: activeTickets.length > 0,
    activeTicketCount: activeTickets.length,
  };
}

/**
 * Evaluates a proposed EventTicketType edit once sales exist (soldQuantity > 0).
 * Prevents bait-and-switch mutations to ticketType, currency, tier name, or advertised
 * perks (description), while flagging additionalInstruction updates for holder alerts.
 */
function evaluateTicketTierPostSaleEdit(previousTier = {}, updatePayload = {}) {
  if (
    updatePayload.ticketType !== undefined &&
    str(previousTier.ticketType) &&
    str(updatePayload.ticketType) !== str(previousTier.ticketType)
  ) {
    return {
      blockedReason:
        "You cannot change the ticket type (Paid, Free, or Donation) after tickets have been sold. Create a new ticket tier instead.",
      code: "ACTIVE_TICKET_SALES_LOCK",
      instructionUpdated: false,
    };
  }

  if (
    updatePayload.currency?.code !== undefined &&
    norm(previousTier.currency?.code) &&
    norm(updatePayload.currency.code) !== norm(previousTier.currency.code)
  ) {
    return {
      blockedReason:
        "You cannot change the ticket currency after tickets have been sold.",
      code: "ACTIVE_TICKET_SALES_LOCK",
      instructionUpdated: false,
    };
  }

  if (
    updatePayload.name !== undefined &&
    str(previousTier.name) &&
    str(updatePayload.name) !== str(previousTier.name)
  ) {
    return {
      blockedReason:
        "You cannot rename a ticket tier after tickets have been sold. Create a new tier if you want to offer a different package.",
      code: "ACTIVE_TICKET_SALES_LOCK",
      instructionUpdated: false,
    };
  }

  if (
    updatePayload.description !== undefined &&
    str(previousTier.description) &&
    str(updatePayload.description) !== str(previousTier.description)
  ) {
    return {
      blockedReason:
        "You cannot alter or remove advertised perks in the ticket description after tickets have been sold.",
      code: "ACTIVE_TICKET_SALES_LOCK",
      instructionUpdated: false,
    };
  }

  const instructionUpdated =
    updatePayload.additionalInstruction !== undefined &&
    str(updatePayload.additionalInstruction) !== str(previousTier.additionalInstruction);

  return {
    blockedReason: null,
    code: null,
    instructionUpdated,
  };
}

/**
 * Notifies unredeemed holders of a specific ticket tier when entry/additional instructions change.
 */
async function notifyTierHoldersOfInstructionUpdate({ event, tier, actorId = null }) {
  if (!event?._id || !tier?._id) return;
  const tickets = await UserEventTicket.find({
    eventId: event._id,
    ticketTypeId: tier._id,
    status: "UNREDEEMED",
  })
    .select("_id owner bookingId")
    .lean();
  if (!tickets?.length) return;

  await notifyEventHoldersOfDetailsUpdate({
    event,
    tickets,
    changes: [`Entry instructions updated for "${tier.name || "your"}" tickets`],
    actorId,
  });
}

module.exports = {
  haversineMeters,
  buildVenueBookingSnapshot,
  findActiveUpcomingManualVenueBookings,
  findActiveUpcomingVenueBookings,
  evaluateVenuePostBookingEdit,
  getVenueBookingLockSummary,
  findActiveEventTickets,
  evaluateEventPostBookingEdit,
  getEventBookingLockSummary,
  evaluateTicketTierPostSaleEdit,
  notifyVenueBuyersOfListingUpdate,
  notifyEventHoldersOfDetailsUpdate,
  notifyTierHoldersOfInstructionUpdate,
};
