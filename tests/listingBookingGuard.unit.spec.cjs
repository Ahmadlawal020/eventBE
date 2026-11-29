const { describe, it, mock } = require("node:test");
const assert = require("node:assert/strict");

if (!process.env.QR_SIGNING_SECRET) {
  process.env.QR_SIGNING_SECRET =
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
}

const notificationService = require("../services/notification/notification.service");
const { NOTIFICATION_TYPES, resolveNotificationRole } = require("../constants/notificationTypes");
const {
  haversineMeters,
  buildVenueBookingSnapshot,
  evaluateVenuePostBookingEdit,
  getVenueBookingLockSummary,
  evaluateEventPostBookingEdit,
  getEventBookingLockSummary,
  evaluateTicketTierPostSaleEdit,
  notifyVenueBuyersOfListingUpdate,
  notifyEventHoldersOfDetailsUpdate,
} = require("../services/listingBookingGuard.service");
const {
  resolveVenueTransferPresentation,
} = require("../controllers/client/ticketTransfer.controller");
const { parseSupportOpeningTitle } = require("../controllers/client/message.controller");
const {
  formatVenueBookingsCsv,
  generateVenueInvoicePDF,
} = require("../services/venueExport.service");
const { reminderCandidates } = require("../services/venueReminders.service");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const UserEventTicket = require("../models/client/userEventTicket.schema");

describe("listingBookingGuard.service — post-booking anti-fraud & buyer notifications", () => {
  const baseVenue = {
    _id: "venue_1",
    venueName: "Emerald Grand Ballroom",
    venueType: "BANQUET_HALL",
    hallType: "INDOOR",
    venueSetting: "LUXURY",
    capacity: { max: 500 },
    images: [
      { url: "https://cdn.example.com/second.jpg", position: 2 },
      { url: "https://cdn.example.com/cover.jpg", position: 0 },
    ],
    location: {
      addressString: "15 Ademola Adetokunbo St, Wuse 2, Abuja",
      street: "15 Ademola Adetokunbo St",
      building: "Emerald Tower",
      area: "Wuse 2",
      city: "Abuja",
      state: "FCT",
      country: "Nigeria",
      countryCode: "NG",
      coordinates: { latitude: 9.0765, longitude: 7.4765 },
    },
    amenities: ["AIR_CONDITIONING", "PARKING", "BACKUP_GENERATOR"],
    venueRules: ["NO_SMOKING"],
    customVenueRules: [{ title: "Sound curfew", description: "Music lowers after 11 PM" }],
    safety: ["CCTV", "FIRE_EXTINGUISHER"],
    checkIn: { isFlexible: false, start: "08:00", end: "10:00" },
    checkOut: { time: "23:00" },
    handoverDetails: "Collect keys from facility manager",
    loadingDockDetails: "Rear gate B",
    guestAccess: "Main lobby",
    transit: "5 mins from central metro",
  };

  it("captures a sorted, complete immutable venueSnapshot at checkout", () => {
    const snap = buildVenueBookingSnapshot(baseVenue);
    assert.equal(snap.venueName, "Emerald Grand Ballroom");
    assert.equal(snap.venueType, "BANQUET_HALL");
    assert.equal(snap.capacity.max, 500);
    assert.equal(snap.coverImage, "https://cdn.example.com/cover.jpg");
    assert.equal(snap.images[0].url, "https://cdn.example.com/cover.jpg");
    assert.equal(snap.location.city, "Abuja");
    assert.equal(snap.location.coordinates.latitude, 9.0765);
    assert.deepEqual(snap.amenities, ["AIR_CONDITIONING", "PARKING", "BACKUP_GENERATOR"]);
    assert.equal(snap.customVenueRules[0].title, "Sound curfew");
    assert.equal(snap.checkIn.start, "08:00");
    assert.equal(snap.checkOut.time, "23:00");
    assert.ok(snap.snapshotAt instanceof Date);
  });

  it("calculates haversineMeters accurately and handles missing coordinates", () => {
    assert.equal(haversineMeters(null, { latitude: 9, longitude: 7 }), null);
    const sameSpot = haversineMeters(
      { latitude: 9.0765, longitude: 7.4765 },
      { latitude: 9.0765, longitude: 7.4765 },
    );
    assert.equal(sameSpot, 0);

    // ~1.1km north shift
    const shiftedKm = haversineMeters(
      { latitude: 9.0765, longitude: 7.4765 },
      { latitude: 9.0865, longitude: 7.4765 },
    );
    assert.ok(shiftedKm > 1000 && shiftedKm < 1200);
  });

  it("blocks bait-and-switch venue identity mutations when active upcoming bookings exist", () => {
    // 1. Venue name swap
    const nameSwap = evaluateVenuePostBookingEdit(
      baseVenue,
      { ...baseVenue, venueName: "Tiny Backyard Tent" },
      ["venueName"],
    );
    assert.equal(nameSwap.code, "ACTIVE_BOOKINGS_LOCK");
    assert.match(nameSwap.blockedReason, /cannot change the venue name/i);

    // 2. Venue type / hall type swap
    const typeSwap = evaluateVenuePostBookingEdit(
      baseVenue,
      { ...baseVenue, venueType: "OPEN_FIELD" },
      ["venueType"],
    );
    assert.equal(typeSwap.code, "ACTIVE_BOOKINGS_LOCK");

    // 3. Street or city swap
    const streetSwap = evaluateVenuePostBookingEdit(
      baseVenue,
      {
        ...baseVenue,
        location: { ...baseVenue.location, street: "99 Completely Different Rd" },
      },
      ["location"],
    );
    assert.equal(streetSwap.code, "ACTIVE_BOOKINGS_LOCK");
    assert.match(streetSwap.blockedReason, /street address/i);

    // 4. Coordinate pin moved > 200m
    const pinSwap = evaluateVenuePostBookingEdit(
      baseVenue,
      {
        ...baseVenue,
        location: {
          ...baseVenue.location,
          coordinates: { latitude: 9.085, longitude: 7.485 },
        },
      },
      ["location"],
    );
    assert.equal(pinSwap.code, "ACTIVE_BOOKINGS_LOCK");
    assert.match(pinSwap.blockedReason, /200 meters/i);

    // 5. Capacity downgrade
    const capDowngrade = evaluateVenuePostBookingEdit(
      baseVenue,
      { ...baseVenue, capacity: { max: 250 } },
      ["capacity"],
    );
    assert.equal(capDowngrade.code, "ACTIVE_BOOKINGS_LOCK");

    // 6. Removing promised amenity
    const amenityRemoval = evaluateVenuePostBookingEdit(
      baseVenue,
      { ...baseVenue, amenities: ["AIR_CONDITIONING", "PARKING"] },
      ["amenities"],
    );
    assert.equal(amenityRemoval.code, "ACTIVE_BOOKINGS_LOCK");
    assert.match(amenityRemoval.blockedReason, /remove advertised amenities/i);

    // 7. Removing existing gallery photo (bait-and-switch photo swap)
    const venueWithPublicIds = {
      ...baseVenue,
      images: [
        { publicId: "venue_img_1", url: "https://cdn.example.com/cover.jpg", position: 0 },
        { publicId: "venue_img_2", url: "https://cdn.example.com/second.jpg", position: 1 },
      ],
    };
    const photoSwap = evaluateVenuePostBookingEdit(
      venueWithPublicIds,
      {
        ...venueWithPublicIds,
        images: [
          { publicId: "venue_img_1", url: "https://cdn.example.com/cover.jpg", position: 0 },
          { publicId: "new_fake_img", url: "https://cdn.example.com/fake.jpg", position: 1 },
        ],
      },
      ["images"],
    );
    assert.equal(photoSwap.code, "ACTIVE_BOOKINGS_LOCK");
    assert.match(photoSwap.blockedReason, /cannot remove existing venue photos/i);

    // Adding additional photo while keeping existing publicIds is allowed
    const photoAdd = evaluateVenuePostBookingEdit(
      venueWithPublicIds,
      {
        ...venueWithPublicIds,
        images: [
          ...venueWithPublicIds.images,
          { publicId: "venue_img_3", url: "https://cdn.example.com/third.jpg", position: 2 },
        ],
      },
      ["images"],
    );
    assert.equal(photoAdd.blockedReason, null);
  });

  it("allows safe venue upgrades and flags operational edits for active buyer notification", () => {
    const candidate = {
      ...baseVenue,
      capacity: { max: 600 },
      amenities: [...baseVenue.amenities, "WIFI"],
      basePrice: { amount: 750000, currency: "NGN" },
      checkIn: { isFlexible: false, start: "07:00", end: "09:00" },
      handoverDetails: "Meet supervisor at Gate A",
      venueRules: ["NO_SMOKING", "NO_FIREWORKS"],
      location: {
        ...baseVenue.location,
        building: "Emerald Tower (North Wing)",
        coordinates: { latitude: 9.0766, longitude: 7.4766 }, // ~15m pin refinement
      },
    };

    const evalResult = evaluateVenuePostBookingEdit(baseVenue, candidate, [
      "capacity",
      "amenities",
      "basePrice",
      "checkIn",
      "handoverDetails",
      "venueRules",
      "location",
    ]);

    assert.equal(evalResult.blockedReason, null);
    assert.equal(evalResult.code, null);
    assert.equal(evalResult.operationalChanges.length, 4);
    assert.ok(evalResult.operationalChanges.some((c) => c.includes("Check-in")));
    assert.ok(evalResult.operationalChanges.some((c) => c.includes("Handover")));
    assert.ok(evalResult.operationalChanges.some((c) => c.includes("Venue rules")));
    assert.ok(evalResult.operationalChanges.some((c) => c.includes("Building / landmark")));
  });

  it("blocks cross-city event moves & category swaps, while flagging local venue/title/performer updates", () => {
    const baseEvent = {
      _id: "evt_1",
      title: "Abuja Tech Summit",
      eventType: "CONFERENCE",
      location: {
        addressString: "Transcorp Hilton, Maitama, Abuja",
        street: "1 Aguiyi Ironsi St",
        city: "Abuja",
        country: "Nigeria",
        countryCode: "NG",
        coordinates: { latitude: 9.0722, longitude: 7.4913 },
      },
      arrivalGuide: { notes: "Use Congress Hall entrance" },
      performers: [{ name: "Keynote A", role: "Speaker" }],
    };

    const cityMove = evaluateEventPostBookingEdit(
      baseEvent,
      { ...baseEvent, location: { ...baseEvent.location, city: "Lagos" } },
      ["location"],
    );
    assert.equal(cityMove.code, "ACTIVE_TICKETS_LOCK");

    const catSwap = evaluateEventPostBookingEdit(
      baseEvent,
      { ...baseEvent, eventType: "NIGHTLIFE" },
      ["eventType"],
    );
    assert.equal(catSwap.code, "ACTIVE_TICKETS_LOCK");

    const localVenueUpdate = evaluateEventPostBookingEdit(
      baseEvent,
      {
        ...baseEvent,
        title: "Abuja Tech & AI Summit",
        location: {
          ...baseEvent.location,
          addressString: "ICC Abuja, Central Area",
          street: " Herbert Macaulay Way",
        },
        arrivalGuide: { notes: "Use Main Auditorium VIP entrance" },
        performers: [
          { name: "Keynote A", role: "Speaker" },
          { name: "Keynote B", role: "Panelist" },
        ],
      },
      ["title", "location", "arrivalGuide", "performers"],
    );

    assert.equal(localVenueUpdate.blockedReason, null);
    assert.equal(localVenueUpdate.operationalChanges.length, 4);
  });

  it("deduplicates notifications per buyer/ticket owner when dispatching listing update alerts", async () => {
    const calls = [];
    const dispatchMock = mock.method(
      notificationService,
      "dispatchNotification",
      async (payload) => {
        calls.push(payload);
        return { _id: "notif_1" };
      },
    );

    try {
      await notifyVenueBuyersOfListingUpdate({
        venue: { _id: "venue_1", venueName: "Emerald Grand Ballroom" },
        bookings: [
          { _id: "b1", buyer: "buyer_A" },
          { _id: "b2", buyer: "buyer_A" },
          { _id: "b3", buyer: "buyer_B" },
        ],
        changes: ["Check-in / check-out schedule"],
        actorId: "host_1",
      });

      assert.equal(calls.length, 2);
      assert.equal(calls[0].type, NOTIFICATION_TYPES.BOOKING_LISTING_UPDATED);
      assert.equal(calls[0].recipient, "buyer_A");
      assert.equal(calls[1].recipient, "buyer_B");

      await notifyEventHoldersOfDetailsUpdate({
        event: { _id: "evt_1", title: "Abuja Tech Summit" },
        tickets: [
          { _id: "t1", owner: "user_1" },
          { _id: "t2", owner: "user_1" },
        ],
        changes: ["Performer lineup updated"],
        actorId: "org_1",
      });

      assert.equal(calls.length, 3);
      assert.equal(calls[2].type, NOTIFICATION_TYPES.EVENT_DETAILS_UPDATED);
      assert.equal(calls[2].recipient, "user_1");
    } finally {
      dispatchMock.mock.restore();
    }
  });

  it("computes accurate organiser bookingLock summaries for venues and events", async () => {
    const findVenueBookingsMock = mock.method(EventCenterBooking, "find", () => ({
      select: () => ({
        lean: async () => [
          {
            _id: "b_future",
            buyer: "u1",
            status: "CONFIRMED",
            paymentStatus: "COMPLETED",
            bookingUnit: "day",
            selectedDates: [{ date: "2030-10-10" }],
          },
        ],
      }),
    }));
    const findTicketsMock = mock.method(UserEventTicket, "find", () => ({
      select: () => ({
        lean: async () => [
          { _id: "t1", owner: "u1" },
          { _id: "t2", owner: "u2" },
        ],
      }),
    }));

    try {
      const venueLock = await getVenueBookingLockSummary(
        {
          ...baseVenue,
          images: [{ publicId: "img_1", url: "https://cdn.example.com/cover.jpg", position: 0 }],
        },
        null,
        new Date("2026-11-25T00:00:00Z"),
      );
      assert.equal(venueLock.hasActiveBookings, true);
      assert.equal(venueLock.activeBookingCount, 1);
      assert.equal(venueLock.minLockedCapacity, 500);
      assert.deepEqual(venueLock.lockedAmenities, [
        "AIR_CONDITIONING",
        "PARKING",
        "BACKUP_GENERATOR",
      ]);
      assert.deepEqual(venueLock.lockedImagePublicIds, ["img_1"]);

      const eventLock = await getEventBookingLockSummary({ _id: "evt_1", occurrence: 0 });
      assert.equal(eventLock.hasActiveTickets, true);
      assert.equal(eventLock.activeTicketCount, 2);
    } finally {
      findVenueBookingsMock.mock.restore();
      findTicketsMock.mock.restore();
    }
  });

  it("locks ticket tier type, currency, name, and perks after sales while flagging entry instruction edits", () => {
    const soldTier = {
      _id: "tier_1",
      name: "VIP Table",
      description: "Includes 2 bottles and front-row seating",
      additionalInstruction: "Enter via Gate A",
      ticketType: "PAID",
      currency: { code: "NGN", symbol: "₦" },
      soldQuantity: 5,
      totalQuantity: 20,
    };

    assert.equal(
      evaluateTicketTierPostSaleEdit(soldTier, { ticketType: "FREE" }).code,
      "ACTIVE_TICKET_SALES_LOCK",
    );
    assert.equal(
      evaluateTicketTierPostSaleEdit(soldTier, { currency: { code: "USD" } }).code,
      "ACTIVE_TICKET_SALES_LOCK",
    );
    assert.equal(
      evaluateTicketTierPostSaleEdit(soldTier, { name: "Standing Only" }).code,
      "ACTIVE_TICKET_SALES_LOCK",
    );
    assert.equal(
      evaluateTicketTierPostSaleEdit(soldTier, { description: "Standing ticket" }).code,
      "ACTIVE_TICKET_SALES_LOCK",
    );

    const safeEdit = evaluateTicketTierPostSaleEdit(soldTier, {
      totalQuantity: 30,
      price: { amountCents: 2500000 },
      additionalInstruction: "Enter via VIP Gate C with ID",
    });
    assert.equal(safeEdit.blockedReason, null);
    assert.equal(safeEdit.instructionUpdated, true);
  });

  it("anchors venue booking transfers to venueSnapshot and uses Lagos session start for expiry", () => {
    const bookingWithSnapshot = {
      bookingUnit: "hour",
      selectedDates: [{ date: "2030-06-15", startTime: "18:00", endTime: "22:00" }],
      venueSnapshot: {
        venueName: "Original Booked Ballroom",
        coverImage: "https://cdn.example.com/booked-cover.jpg",
        location: {
          addressString: "10 Ademola St, Ikoyi",
          city: "Lagos",
          country: "Nigeria",
        },
      },
      eventCenter: {
        venueName: "Mutated Live Venue",
        images: [{ url: "https://cdn.example.com/mutated.jpg", position: 0 }],
        location: {
          addressString: "99 Fake Rd, Ikeja",
          city: "Lagos",
          country: "Nigeria",
        },
      },
    };

    // Same calendar day at 10:00 UTC (11:00 Lagos) — evening 18:00 Lagos slot has NOT started yet!
    const morningSameDay = resolveVenueTransferPresentation(
      bookingWithSnapshot,
      new Date("2030-06-15T10:00:00Z"),
    );
    assert.equal(morningSameDay.venueName, "Original Booked Ballroom");
    assert.equal(morningSameDay.coverImage, "https://cdn.example.com/booked-cover.jpg");
    assert.equal(morningSameDay.location.addressString, "10 Ademola St, Ikoyi");
    assert.equal(morningSameDay.hasStarted, false);

    // After 18:00 Lagos (17:00 UTC) — session has started
    const afterStart = resolveVenueTransferPresentation(
      bookingWithSnapshot,
      new Date("2030-06-15T17:30:00Z"),
    );
    assert.equal(afterStart.hasStarted, true);
  });

  it("parses support ticket subjects and routes SupportTicket reply notifications to user role", () => {
    const parsed = parseSupportOpeningTitle(
      "[TRUST_SAFETY_FRAUD] [TRUST & SAFETY] Fraudulent or Fake Listing\nReference: MNS-123456\n\nVenue photos were swapped.",
    );
    assert.equal(parsed.topic, "TRUST_SAFETY_FRAUD");
    assert.equal(parsed.subject, "[TRUST & SAFETY] Fraudulent or Fake Listing");

    const role = resolveNotificationRole({
      type: NOTIFICATION_TYPES.MESSAGE_RECEIVED,
      data: { screen: "SupportTicket", contextType: "Support" },
    });
    assert.equal(role, "user");
  });

  it("anchors CSV exports, PDF invoices, and buyer session reminders to venueSnapshot", async () => {
    const booking = {
      _id: "507f1f77bcf86cd799439011",
      ticketNumber: "MNS-999888-ABCD",
      buyer: "507f1f77bcf86cd799439022",
      status: "CONFIRMED",
      paymentStatus: "COMPLETED",
      bookingUnit: "day",
      duration: 1,
      totalPrice: { amount: 500000, currency: "NGN" },
      selectedDates: [{ date: "2030-08-10" }],
      guestDetails: {
        fullName: "Amina Yusuf",
        email: "amina@example.com",
        phoneNumber: "+2348012345678",
      },
      venueSnapshot: {
        venueName: "Emerald Grand Ballroom",
        capacity: { max: 500 },
        checkIn: { isFlexible: false, start: "08:00", end: "10:00" },
        checkOut: { by: "22:00" },
        location: {
          addressString: "15 Maitama Blvd",
          city: "Abuja",
          state: "FCT",
          country: "Nigeria",
        },
      },
      eventCenter: {
        venueName: "Renamed Tiny Annex",
      },
      attendance: {
        sessions: [
          {
            sessionId: "2030-08-10:ALL_DAY",
            date: "2030-08-10",
            allDay: true,
            startsAt: "2030-08-10T07:00:00.000Z",
            endsAt: "2030-08-10T22:00:00.000Z",
            status: "SCHEDULED",
          },
        ],
      },
    };

    const csv = formatVenueBookingsCsv({ bookings: [booking] });
    assert.ok(csv.includes("Emerald Grand Ballroom"));
    assert.ok(!csv.includes("Renamed Tiny Annex"));

    const pdfBuf = await generateVenueInvoicePDF({
      booking,
      invoiceNumber: "INV-2030-0001",
      venueName: "Renamed Tiny Annex",
      venueAddress: "99 Wrong Street",
      sessions: booking.attendance.sessions,
    });
    assert.ok(Buffer.isBuffer(pdfBuf));
    assert.ok(pdfBuf.length > 500);

    const reminders = reminderCandidates(
      {
        _id: "507f1f77bcf86cd799439033",
        venueName: "Renamed Tiny Annex",
        createdBy: "507f1f77bcf86cd799439044",
      },
      [booking],
      [],
      new Date("2030-08-09T12:00:00.000Z"),
    );

    const buyerNotice = reminders.find(
      (r) => r.recipient === "507f1f77bcf86cd799439022",
    );
    const hostNotice = reminders.find(
      (r) => r.recipient === "507f1f77bcf86cd799439044",
    );
    assert.ok(buyerNotice);
    assert.ok(buyerNotice.message.startsWith("Emerald Grand Ballroom:"));
    assert.ok(hostNotice);
    assert.ok(hostNotice.message.startsWith("Renamed Tiny Annex:"));
  });
});
