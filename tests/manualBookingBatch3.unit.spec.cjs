process.env.QR_SIGNING_SECRET = "manual-booking-batch3-secret";
process.env.PAYSTACK_SUPPORTED_CURRENCIES = "NGN,USD";

const { describe, it, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const Venue = require("../models/client/eventCenter.schema");
const Operations = require("../models/client/bookingOperations.schema");
const History = require("../models/client/bookingHistory.schema");
const Booking = require("../models/client/eventCenterBooking.schema");
const BookingAttendance = require("../models/client/bookingAttendance.schema");
const ManualBookingCheckIn = require("../models/client/manualBookingCheckIn.schema");
const settingsService = require("../services/eventCenterSettings.service");
const recordAuditService = require("../services/recordAudit.service");
const refundNoticesService = require("../services/eventCenterRefundNotifications.service");
const manualEmailService = require("../services/manualBookingEmail.service");

const {
  createManualBooking,
  updateManualBooking,
  cancelManualBooking,
  intersectSlotWithKeptSessions,
  subtractSlotRanges,
} = require("../services/manualBookingCrud.service");
const {
  findActiveUpcomingManualVenueBookings,
  getVenueBookingLockSummary,
  evaluateVenuePostBookingEdit,
} = require("../services/listingBookingGuard.service");

afterEach(() => mock.restoreAll());

function mockVenueLifecycle(initialVenue, initialLedger = null) {
  let savedAvailability = null;
  let savedLedgerSet = null;
  const venueId = String(initialVenue._id);
  const ownerId = String(initialVenue.createdBy);

  mock.method(mongoose.connection, "transaction", async (fn) => fn({}));
  mock.method(Venue, "findById", () => ({
    session() {
      return this;
    },
    lean: async () => initialVenue,
  }));
  mock.method(Venue, "findOneAndUpdate", (_filter, update) => {
    savedAvailability = update.$set.availability;
    return {
      ...initialVenue,
      availability: savedAvailability,
    };
  });
  mock.method(Operations, "findById", (lookupId) => ({
    session() {
      return this;
    },
    lean: async () =>
      initialLedger && String(lookupId) === String(initialLedger._id) ? initialLedger : null,
  }));
  mock.method(Operations, "updateOne", async (_filter, update) => {
    savedLedgerSet = update.$set;
    return { acknowledged: true };
  });
  mock.method(History, "findOne", () => ({
    session() {
      return this;
    },
    lean: async () => null,
  }));
  mock.method(History, "create", async (docs) => docs.map((d, i) => ({ _id: `hist-${i}`, ...d })));
  mock.method(BookingAttendance, "find", () => ({
    session() {
      return this;
    },
    lean: async () => [],
  }));
  mock.method(ManualBookingCheckIn, "findOne", () => ({
    session() {
      return this;
    },
    lean: async () => null,
  }));
  mock.method(Booking, "find", () => ({
    session() {
      return this;
    },
    lean: async () => [],
  }));
  mock.method(settingsService, "getEventCenterSettings", async () => ({
    booking: { maximumBookingWindowMonths: 12 },
  }));
  mock.method(recordAuditService, "resolveActorContext", async () => ({
    performedBy: ownerId,
    actorRole: "ORGANISER",
    actorSnapshot: { name: "Owner" },
  }));
  mock.method(recordAuditService, "recordVenueActivity", async () => {});
  mock.method(refundNoticesService, "queueNotices", async () => {});
  mock.method(manualEmailService, "queueBookingCode", async () => false);
  mock.method(manualEmailService, "queueManualBookingEmail", async () => false);

  return {
    venueId,
    ownerId,
    getSavedAvailability: () => savedAvailability,
    getSavedLedgerSet: () => savedLedgerSet,
  };
}

describe("Batch 3: Atomic manual booking CRUD & listing guard", () => {
  it("subtractSlotRanges splits BLOCKED slot intervals around booked times cleanly", () => {
    const remaining = subtractSlotRanges(480, 1080, [
      [600, 720],
      [900, 960],
    ]);
    assert.deepEqual(remaining, [
      [480, 600],
      [720, 900],
      [960, 1080],
    ]);
  });

  it("intersectSlotWithKeptSessions intersects hourly spans using venue timezone", () => {
    const kept = [
      { date: "2030-07-10", startTime: "09:00", endTime: "11:00" },
      { date: "2030-07-10", startTime: "13:00", endTime: "14:00" },
    ];
    const result = intersectSlotWithKeptSessions(
      { date: "2030-07-10", startTime: "09:00", endTime: "14:00", bookingId: "manual-h1" },
      kept,
      "Africa/Lagos",
    );
    assert.equal(result.length, 2);
    assert.equal(result[0].startTime, "09:00");
    assert.equal(result[0].endTime, "11:00");
    assert.equal(result[1].startTime, "13:00");
    assert.equal(result[1].endTime, "14:00");
  });

  it("createManualBooking appends atomic hourly booking, splits BLOCKED slot, and rejects overlapping bookings", async () => {
    const venueId = new mongoose.Types.ObjectId();
    const ownerId = new mongoose.Types.ObjectId();
    const day1 = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    const day2 = new Date(Date.now() + 31 * 86400000).toISOString().slice(0, 10);
    const venue = {
      _id: venueId,
      createdBy: ownerId,
      venueName: "Cedar Hall",
      timeZone: "Africa/Lagos",
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      basePrice: { amount: 50000, currency: "NGN", unit: "hour" },
      cancellationPolicy: { cancellationFeePercentage: 25 },
      availability: {
        operationalHours: { open: "08:00", close: "22:00" },
        unavailableDates: [],
        unavailableSlots: [
          { date: day1, startTime: "08:00", endTime: "18:00", type: "BLOCKED" },
          {
            date: day2,
            startTime: "10:00",
            endTime: "12:00",
            type: "BOOKED",
            bookingId: "plat-1",
          },
        ],
      },
    };
    const harness = mockVenueLifecycle(venue);

    const res = await createManualBooking(
      String(venueId),
      {
        dates: [{ date: day1, startTime: "10:00", endTime: "12:00" }],
        bookingUnit: "hour",
        clientName: "Ada Obi",
        clientEmail: "ada@example.com",
        totalPrice: 100000,
        paymentStatus: "partially_paid",
        depositAmount: 40000,
        bookingId: "manual-atomic-1",
      },
      String(ownerId),
    );

    assert.equal(res.bookingId, "manual-atomic-1");
    const slots = harness.getSavedAvailability().unavailableSlots;
    const blockedAfter = slots.filter((s) => s.type === "BLOCKED");
    assert.equal(blockedAfter.length, 2);
    assert.deepEqual(
      blockedAfter.map((s) => [s.startTime, s.endTime]),
      [
        ["08:00", "10:00"],
        ["12:00", "18:00"],
      ],
    );
    const createdManual = slots.find((s) => s.bookingId === "manual-atomic-1");
    assert.equal(createdManual.clientName, "Ada Obi");
    assert.equal(createdManual.totalPrice, 100000);
    assert.equal(harness.getSavedLedgerSet().bookingSnapshot.cancellationPolicy.cancellationFeePercentage, 25);

    await assert.rejects(
      () =>
        createManualBooking(
          String(venueId),
          {
            dates: [{ date: day2, startTime: "11:00", endTime: "13:00" }],
            bookingUnit: "hour",
            clientName: "Overlap Guest",
            totalPrice: 50000,
            paymentStatus: "pending",
          },
          String(ownerId),
        ),
      (err) => err?.status === 409 && /overlap an existing booking/i.test(err.message),
    );
  });

  it("updateManualBooking edits target manual booking only and rejects price below recorded collections", async () => {
    const venueId = new mongoose.Types.ObjectId();
    const ownerId = new mongoose.Types.ObjectId();
    const venue = {
      _id: venueId,
      createdBy: ownerId,
      venueName: "Cedar Hall",
      timeZone: "Africa/Lagos",
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      basePrice: { amount: 50000, currency: "NGN", unit: "day" },
      availability: {
        unavailableDates: [
          {
            date: "2030-09-10",
            type: "MANUAL",
            bookingId: "manual-edit-1",
            bookingUnit: "day",
            clientName: "Old Name",
            clientPhone: "0801",
            clientEmail: "",
            totalPrice: 100000,
            depositAmount: 50000,
            paymentStatus: "partially_paid",
          },
          {
            date: "2030-09-12",
            type: "MANUAL",
            bookingId: "manual-other-2",
            bookingUnit: "day",
            clientName: "Untouched Guest",
            totalPrice: 70000,
            paymentStatus: "pending",
          },
        ],
        unavailableSlots: [],
      },
    };
    const ledger = {
      _id: `${venueId}:manual-edit-1`,
      eventCenter: venueId,
      bookingId: "manual-edit-1",
      openingPaidMinor: 5000000,
      agreedPrice: { amount: 100000, currency: "NGN" },
      payments: [],
    };
    const harness = mockVenueLifecycle(venue, ledger);

    await updateManualBooking(
      String(venueId),
      "manual-edit-1",
      { clientName: "Updated Name", totalPrice: 120000 },
      String(ownerId),
    );
    const saved = harness.getSavedAvailability().unavailableDates;
    assert.equal(saved[0].clientName, "Updated Name");
    assert.equal(saved[0].totalPrice, 120000);
    assert.equal(saved[1].clientName, "Untouched Guest");

    await assert.rejects(
      () =>
        updateManualBooking(
          String(venueId),
          "manual-edit-1",
          { totalPrice: 30000 },
          String(ownerId),
        ),
      (err) => err?.status === 400 && /lower than recorded payments/i.test(err.message),
    );
  });

  it("cancelManualBooking supports partial cancel with keptSessions + revisedTotalPrice and full cancel", async () => {
    const venueId = new mongoose.Types.ObjectId();
    const ownerId = new mongoose.Types.ObjectId();
    const venue = {
      _id: venueId,
      createdBy: ownerId,
      venueName: "Cedar Hall",
      timeZone: "Africa/Lagos",
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      basePrice: { amount: 50000, currency: "NGN", unit: "day" },
      availability: {
        unavailableDates: [
          {
            date: "2030-10-01",
            type: "MANUAL",
            bookingId: "manual-can-1",
            bookingUnit: "day",
            clientName: "Multi Day",
            totalPrice: 100000,
            depositAmount: 20000,
            paymentStatus: "partially_paid",
          },
          {
            date: "2030-10-02",
            type: "MANUAL",
            bookingId: "manual-can-1",
            bookingUnit: "day",
            clientName: "Multi Day",
            totalPrice: 100000,
            depositAmount: 20000,
            paymentStatus: "partially_paid",
          },
        ],
        unavailableSlots: [],
      },
    };
    const harness = mockVenueLifecycle(venue);

    const partial = await cancelManualBooking(
      String(venueId),
      "manual-can-1",
      {
        reason: "Client shortened stay",
        keptSessions: [{ date: "2030-10-01", allDay: true }],
        revisedTotalPrice: 55000,
      },
      String(ownerId),
    );
    assert.equal(partial.status, "PARTIALLY_CANCELLED");
    assert.equal(harness.getSavedAvailability().unavailableDates.length, 1);
    assert.equal(harness.getSavedAvailability().unavailableDates[0].totalPrice, 55000);

    const full = await cancelManualBooking(
      String(venueId),
      "manual-can-1",
      { reason: "Full cancel" },
      String(ownerId),
    );
    assert.equal(full.status, "CANCELLED");
    assert.equal(harness.getSavedAvailability().unavailableDates.length, 0);
  });

  it("listingBookingGuard counts active upcoming manual bookings and locks basePrice unit/currency", async () => {
    const venueId = new mongoose.Types.ObjectId();
    mock.method(Booking, "find", () => ({
      select() {
        return { lean: async () => [] };
      },
    }));

    const venue = {
      _id: venueId,
      venueName: "Grand Hall",
      timeZone: "Africa/Lagos",
      capacity: { max: 300 },
      amenities: ["PARKING"],
      images: [{ publicId: "img-1", url: "https://cdn.example.com/1.jpg", position: 0 }],
      basePrice: { amount: 100000, currency: "NGN", unit: "day" },
      availability: {
        unavailableDates: [
          { date: "2020-01-01", type: "MANUAL", bookingId: "manual-past" },
          { date: "2030-12-01", type: "MANUAL", bookingId: "manual-future", clientName: "VIP" },
          { date: "2030-12-02", type: "MANUAL", bookingId: "manual-future", clientName: "VIP" },
        ],
        unavailableSlots: [],
      },
    };

    const manualUpcoming = findActiveUpcomingManualVenueBookings(venue, new Date("2026-06-01T00:00:00Z"));
    assert.equal(manualUpcoming.length, 1);
    assert.equal(manualUpcoming[0].bookingId, "manual-future");

    const lock = await getVenueBookingLockSummary(venue, null, new Date("2026-06-01T00:00:00Z"));
    assert.equal(lock.hasActiveBookings, true);
    assert.equal(lock.activeBookingCount, 1);
    assert.equal(lock.activePlatformBookingCount, 0);
    assert.equal(lock.activeManualBookingCount, 1);
    assert.equal(lock.minLockedCapacity, 300);

    const unitChange = evaluateVenuePostBookingEdit(
      venue,
      { ...venue, basePrice: { amount: 25000, currency: "NGN", unit: "hour" } },
      ["basePrice"],
    );
    assert.equal(unitChange.blockedReason, null);

    const currencyChange = evaluateVenuePostBookingEdit(
      venue,
      { ...venue, basePrice: { amount: 100, currency: "USD", unit: "day" } },
      ["basePrice"],
    );
    assert.equal(currencyChange.code, "ACTIVE_BOOKINGS_LOCK");

    const amountOnly = evaluateVenuePostBookingEdit(
      venue,
      { ...venue, basePrice: { amount: 150000, currency: "NGN", unit: "day" } },
      ["basePrice"],
    );
    assert.equal(amountOnly.blockedReason, null);
  });

  it("allows editing guest details on partially cancelled booking with refund due, rejects no-op cancel, rejects self-overlapping create, and shows 0-refund copy on 100% fee", async () => {
    const venueId = new mongoose.Types.ObjectId();
    const ownerId = new mongoose.Types.ObjectId();
    const day1 = new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10);

    // 1. Self-overlapping create rejected + paid row gets depositAmount = totalPrice
    const baseVenue = {
      _id: venueId,
      createdBy: ownerId,
      venueName: "Oak Hall",
      timeZone: "Africa/Lagos",
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      basePrice: { amount: 50000, currency: "NGN", unit: "hour" },
      availability: {
        operationalHours: { open: "08:00", close: "22:00" },
        unavailableDates: [],
        unavailableSlots: [],
      },
    };
    const createHarness = mockVenueLifecycle(baseVenue);
    await assert.rejects(
      () =>
        createManualBooking(
          String(venueId),
          {
            dates: [
              { date: day1, startTime: "10:00", endTime: "12:00" },
              { date: day1, startTime: "11:00", endTime: "13:00" },
            ],
            bookingUnit: "hour",
            clientName: "Dup Slot Guest",
            totalPrice: 80000,
            paymentStatus: "paid",
          },
          String(ownerId),
        ),
      (err) => err?.status === 400 && /cannot overlap each other/i.test(err.message),
    );
    await createManualBooking(
      String(venueId),
      {
        dates: [{ date: day1, startTime: "10:00", endTime: "12:00" }],
        bookingUnit: "hour",
        clientName: "Paid Full Guest",
        totalPrice: 80000,
        paymentStatus: "paid",
        bookingId: "manual-paid-1",
      },
      String(ownerId),
    );
    assert.equal(createHarness.getSavedAvailability().unavailableSlots[0].depositAmount, 80000);
    mock.restoreAll();

    // 2. Partial cancellation edit & no-op cancel
    const partialVenue = {
      _id: venueId,
      createdBy: ownerId,
      venueName: "Oak Hall",
      timeZone: "Africa/Lagos",
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      basePrice: { amount: 50000, currency: "NGN", unit: "day" },
      availability: {
        unavailableDates: [
          {
            date: day1,
            type: "MANUAL",
            bookingId: "manual-part-1",
            bookingUnit: "day",
            clientName: "Old Partial",
            clientPhone: "0801",
            clientEmail: "",
            totalPrice: 40000,
            depositAmount: 100000,
            paymentStatus: "paid",
          },
        ],
        unavailableSlots: [],
      },
    };
    const partialLedger = {
      _id: `${venueId}:manual-part-1`,
      eventCenter: venueId,
      bookingId: "manual-part-1",
      openingPaidMinor: 10000000,
      agreedPrice: { amount: 40000, currency: "NGN" },
      partialCancellationAdjustment: true,
      payments: [],
    };
    const partialHarness = mockVenueLifecycle(partialVenue, partialLedger);

    await updateManualBooking(
      String(venueId),
      "manual-part-1",
      { clientName: "Renamed Partial", totalPrice: 40000 },
      String(ownerId),
    );
    assert.equal(partialHarness.getSavedAvailability().unavailableDates[0].clientName, "Renamed Partial");

    await assert.rejects(
      () =>
        updateManualBooking(
          String(venueId),
          "manual-part-1",
          { totalPrice: 30000 },
          String(ownerId),
        ),
      (err) => err?.status === 400 && /lower than recorded payments/i.test(err.message),
    );

    await assert.rejects(
      () =>
        cancelManualBooking(
          String(venueId),
          "manual-part-1",
          { keptSessions: [{ date: day1, allDay: true }] },
          String(ownerId),
        ),
      (err) => err?.status === 400 && /Select at least one session to cancel/i.test(err.message),
    );
    mock.restoreAll();

    // 3. 100% cancellation fee copy
    const Payout = require("../models/client/venuePayout.schema");
    mock.method(Payout, "findOne", () => ({ lean: async () => null }));
    mock.method(Operations, "findById", () => ({
      session() {
        return this;
      },
      lean: async () => null,
    }));
    const { preview } = require("../services/venueCancellation.service");
    const preview100 = await preview(
      {
        _id: new mongoose.Types.ObjectId(),
        eventCenter: venueId,
        status: "CONFIRMED",
        paymentStatus: "COMPLETED",
        bookingMode: "INSTANT",
        bookingUnit: "day",
        selectedDates: [{ date: day1 }],
        subtotalPrice: { amount: 100000, currency: "NGN" },
        totalPrice: { amount: 105000, currency: "NGN" },
        cancellationPolicy: {
          allowGuestCancellation: true,
          noticeHours: 24,
          cancellationFeePercentage: 100,
          refundDays: 7,
        },
      },
      true,
    );
    assert.equal(preview100.refundMinor, 0);
    assert.match(preview100.terms, /No refund is due/);
    assert.doesNotMatch(preview100.terms, /Submit bank details/);
    mock.restoreAll();

    // 4. Creating a new manual booking and editing guest details on an existing rescheduled booking
    //    must succeed even when the venue has a rescheduled booking where paidMinor > agreedPrice.
    const day2 = new Date(Date.now() + 25 * 86400000).toISOString().slice(0, 10);
    const rescheduledVenue = {
      _id: venueId,
      createdBy: ownerId,
      venueName: "Oak Hall",
      timeZone: "Africa/Lagos",
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      basePrice: { amount: 50000, currency: "NGN", unit: "day" },
      availability: {
        unavailableDates: [
          {
            date: day1,
            type: "MANUAL",
            bookingId: "manual-resched-1",
            bookingUnit: "day",
            clientName: "Rescheduled Guest",
            clientPhone: "0801",
            clientEmail: "",
            totalPrice: 40000,
            depositAmount: 100000,
            paymentStatus: "paid",
          },
        ],
        unavailableSlots: [],
      },
    };
    const reschedLedger = {
      _id: `${venueId}:manual-resched-1`,
      eventCenter: venueId,
      bookingId: "manual-resched-1",
      openingPaidMinor: 10000000,
      agreedPrice: { amount: 40000, currency: "NGN" },
      rescheduleAdjustment: true,
      payments: [],
    };
    const reschedHarness = mockVenueLifecycle(rescheduledVenue, reschedLedger);

    const createdAlongside = await createManualBooking(
      String(venueId),
      {
        dates: [{ date: day2 }],
        bookingUnit: "day",
        clientName: "New Walk-In",
        totalPrice: 50000,
        paymentStatus: "pending",
        bookingId: "manual-new-alongside",
      },
      String(ownerId),
    );
    assert.equal(createdAlongside.bookingId, "manual-new-alongside");
    assert.equal(reschedHarness.getSavedAvailability().unavailableDates.length, 2);

    await updateManualBooking(
      String(venueId),
      "manual-resched-1",
      { clientName: "Rescheduled Guest Updated", totalPrice: 40000 },
      String(ownerId),
    );
    assert.equal(reschedHarness.getSavedAvailability().unavailableDates[0].clientName, "Rescheduled Guest Updated");
  });
});
