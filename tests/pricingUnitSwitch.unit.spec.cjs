process.env.QR_SIGNING_SECRET = "pricing-unit-switch-test-secret";
process.env.PAYSTACK_SUPPORTED_CURRENCIES = "NGN,USD";

const { describe, it, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const Venue = require("../models/client/eventCenter.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const VenueRescheduleCheckout = require("../models/client/venueRescheduleCheckout.schema");
const Operations = require("../models/client/bookingOperations.schema");
const BookingAttendance = require("../models/client/bookingAttendance.schema");
const ManualBookingCheckIn = require("../models/client/manualBookingCheckIn.schema");
const venueAccess = require("../services/venueAccess.service");
const refundNotices = require("../services/eventCenterRefundNotifications.service");
const organiserScheduleWarnings = require("../services/organiserScheduleWarnings.service");

const {
  previewPricingUnitSwitch,
  preparePricingUnitSwitch,
} = require("../services/venuePricingUnitSwitch.service");
const { assertVenueSchedule } = require("../services/venueBookingRules.service");
const { prepare: prepareOrganiserReschedule } = require("../services/organiserReschedule.service");

afterEach(() => mock.restoreAll());

describe("Pricing unit switching (day <-> hour)", () => {
  it("previewPricingUnitSwitch counts active old-unit bookings, affected dates, settings overrides, and reschedule conflicts", async () => {
    const venueId = new mongoose.Types.ObjectId();
    const ownerId = new mongoose.Types.ObjectId();
    const futureDay1 = "2030-07-10";
    const futureDay2 = "2030-07-11";

    mock.method(venueAccess, "requireVenuePermission", async () => true);
    mock.method(Venue, "findById", () => ({
      lean: async () => ({
        _id: venueId,
        createdBy: ownerId,
        venueName: "Emerald Hall",
        timeZone: "Africa/Lagos",
        basePrice: { amount: 25000, currency: "NGN", unit: "hour" },
        weekendPrice: { amount: 30000, currency: "NGN", unit: "hour" },
        availability: {
          preparationTime: 2,
          minDuration: 3,
          maxDuration: 10,
          customPrices: [{ date: `${futureDay1}T10:00:00`, amount: 35000 }],
          unavailableDates: [],
          unavailableSlots: [
            {
              date: futureDay1,
              startTime: "10:00",
              endTime: "13:00",
              type: "MANUAL",
              bookingId: "manual-h1",
              bookingUnit: "hour",
            },
            {
              date: futureDay2,
              startTime: "09:00",
              endTime: "11:00",
              type: "BLOCKED",
            },
            {
              date: "2020-01-01",
              startTime: "09:00",
              endTime: "11:00",
              type: "BLOCKED",
            },
          ],
        },
      }),
    }));

    mock.method(EventCenterBooking, "find", () => ({
      select() {
        return this;
      },
      lean: async () => [
        {
          _id: new mongoose.Types.ObjectId(),
          bookingUnit: "hour",
          status: "CONFIRMED",
          paymentStatus: "COMPLETED",
          selectedDates: [{ date: futureDay1, startTime: "14:00", endTime: "17:00" }],
          rescheduleRequest: { status: "PENDING" },
        },
      ],
    }));

    mock.method(VenueRescheduleCheckout, "exists", async () => null);

    const preview = await previewPricingUnitSwitch(
      String(venueId),
      "day",
      String(ownerId),
      new Date("2026-06-01T00:00:00Z"),
    );

    assert.equal(preview.currentUnit, "hour");
    assert.equal(preview.targetUnit, "day");
    assert.equal(preview.activeOldUnitBookingsCount, 2);
    assert.equal(preview.affectedDatesCount, 1);
    assert.equal(preview.customPricesCount, 1);
    assert.equal(preview.partialBlockedSlotsCount, 1);
    assert.equal(preview.pendingRescheduleRequestsCount, 1);
    assert.equal(preview.hasActiveRescheduleCheckout, false);
    assert.equal(preview.currentPreparationTime, 2);
    assert.equal(preview.currentMinDuration, 3);
    assert.equal(preview.currentMaxDuration, 10);
    assert.equal(preview.hasWeekendPrice, true);
  });

  it("preparePricingUnitSwitch blocks when an active VenueRescheduleCheckout exists", async () => {
    const venueId = new mongoose.Types.ObjectId();
    const ownerId = new mongoose.Types.ObjectId();

    mock.method(VenueRescheduleCheckout, "exists", () => ({
      session: async () => ({ _id: new mongoose.Types.ObjectId() }),
    }));

    await assert.rejects(
      () =>
        preparePricingUnitSwitch(
          { _id: venueId, basePrice: { amount: 25000, currency: "NGN", unit: "hour" } },
          { basePrice: { amount: 200000, currency: "NGN", unit: "day" } },
          ownerId,
          {},
        ),
      (err) => err?.statusCode === 409,
    );
  });

  it("preparePricingUnitSwitch resets unit settings, clears future partial blocks, auto-declines pending reschedules, and keeps bookings", async () => {
    const venueId = new mongoose.Types.ObjectId();
    const ownerId = new mongoose.Types.ObjectId();
    const buyerId = new mongoose.Types.ObjectId();
    const bookingId = new mongoose.Types.ObjectId();
    const futureDay = "2030-07-10";

    mock.method(VenueRescheduleCheckout, "exists", () => ({
      session: async () => null,
    }));

    let savedDeclinedBooking = null;
    const pendingBooking = {
      _id: bookingId,
      buyer: buyerId,
      bookingUnit: "hour",
      rescheduleRequest: { id: "req-1", status: "PENDING" },
      save: async () => {
        savedDeclinedBooking = pendingBooking;
      },
    };
    mock.method(EventCenterBooking, "find", () => ({
      session: async () => [pendingBooking],
    }));

    let queuedNotices = null;
    mock.method(refundNotices, "queueNotices", async (notices) => {
      queuedNotices = notices;
    });

    const previous = {
      _id: venueId,
      venueName: "Emerald Hall",
      timeZone: "Africa/Lagos",
      basePrice: { amount: 25000, currency: "NGN", unit: "hour" },
      weekendPrice: { amount: 30000, currency: "NGN", unit: "hour" },
      availability: {
        preparationTime: 2,
        minDuration: 3,
        maxDuration: 10,
        customPrices: [{ date: `${futureDay}T10:00:00`, amount: 35000 }],
        unavailableDates: [],
        unavailableSlots: [
          { date: futureDay, startTime: "10:00", endTime: "13:00", type: "MANUAL", bookingId: "manual-h1", bookingUnit: "hour" },
          { date: futureDay, startTime: "15:00", endTime: "17:00", type: "BLOCKED" },
          { date: "2020-01-01", startTime: "09:00", endTime: "11:00", type: "BLOCKED" },
        ],
      },
    };

    const result = await preparePricingUnitSwitch(
      previous,
      { basePrice: { amount: 200000, currency: "NGN", unit: "day" } },
      ownerId,
      {},
      { clearPartialBlockedSlots: true },
    );

    assert.equal(result.switchedFrom, "hour");
    assert.equal(result.switchedTo, "day");
    assert.equal(result.patch.availability.customPrices.length, 0);
    assert.equal(result.patch.availability.preparationTime, 0);
    assert.equal(result.patch.availability.minDuration, 1);
    assert.equal(result.patch.availability.maxDuration, 365);
    assert.equal(result.patch.weekendPrice.amount, 0);
    assert.equal(result.patch.weekendPrice.unit, "day");
    // Keeps MANUAL slot and past BLOCKED slot, clears future partial BLOCKED slot
    assert.equal(result.patch.availability.unavailableSlots.length, 2);
    assert.equal(result.patch.availability.unavailableSlots.some((s) => s.bookingId === "manual-h1"), true);
    assert.equal(result.patch.availability.unavailableSlots.some((s) => s.date === futureDay && s.type === "BLOCKED"), false);
    assert.equal(savedDeclinedBooking.rescheduleRequest.status, "DECLINED");
    assert.equal(savedDeclinedBooking.rescheduleRequest.resolutionCode, "UNIT_CHANGED");
    assert.equal(queuedNotices.length, 1);
    assert.equal(queuedNotices[0].recipient, String(buyerId));
  });

  it("cross-unit manual reschedule blocks reprice with new unit and preserves original agreed price when keeping price", async () => {
    const venueId = new mongoose.Types.ObjectId();
    const ownerId = new mongoose.Types.ObjectId();
    const oldDay = "2030-08-10";
    const newDay = "2030-08-15";

    mock.method(venueAccess, "requireVenuePermission", async () => true);
    mock.method(organiserScheduleWarnings, "getWarnings", async () => []);

    // Venue is now DAILY (200,000/day), while booking manual-h1 was booked HOURLY (75,000 agreed for 3h)
    const venueDoc = {
      _id: venueId,
      createdBy: ownerId,
      venueName: "Sapphire Hall",
      timeZone: "Africa/Lagos",
      basePrice: { amount: 200000, currency: "NGN", unit: "day" },
      availability: {
        operationalHours: { open: "08:00", close: "22:00" },
        unavailableDates: [],
        unavailableSlots: [
          {
            date: oldDay,
            startTime: "10:00",
            endTime: "13:00",
            type: "MANUAL",
            bookingId: "manual-h1",
            bookingUnit: "hour",
            clientName: "Ada",
            totalPrice: 75000,
            depositAmount: 30000,
            paymentStatus: "partially_paid",
          },
        ],
      },
    };

    mock.method(Venue, "findById", () => ({
      session() {
        return this;
      },
      lean: async () => venueDoc,
    }));
    mock.method(Operations, "findById", () => ({
      session() {
        return this;
      },
      lean: async () => ({
        _id: `${venueId}:manual-h1`,
        agreedPrice: { amount: 75000, minor: 7500000, currency: "NGN" },
        bookingSnapshot: { bookingUnit: "hour", totalPrice: { amount: 75000, currency: "NGN" } },
      }),
    }));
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

    const newHourlyDates = [
      { date: newDay, startTime: "10:00", endTime: "11:00" },
      { date: newDay, startTime: "11:00", endTime: "12:00" },
      { date: newDay, startTime: "12:00", endTime: "13:00" },
    ];

    await assert.rejects(
      () =>
        prepareOrganiserReschedule(
          "manual-h1",
          String(venueId),
          newHourlyDates,
          ownerId,
          null,
          { keepOriginalPrice: false },
        ),
      (err) => err?.statusCode === 409,
    );

    const prepared = await prepareOrganiserReschedule(
      "manual-h1",
      String(venueId),
      newHourlyDates,
      ownerId,
      null,
      { keepOriginalPrice: true },
    );

    assert.equal(prepared.quote.subtotalAmount, 75000);
    assert.equal(prepared.quote.calendarSubtotalAmount, 75000);
    assert.equal(prepared.review.previousPriceMinor, 7500000);
    assert.equal(prepared.review.newPriceMinor, 7500000);
    assert.equal(prepared.review.calendarPriceMinor, 7500000);
  });

  it("preparePricingUnitSwitch preserves future partial BLOCKED slots by default and when clearPartialBlockedSlots is false", async () => {
    const venueId = new mongoose.Types.ObjectId();
    const ownerId = new mongoose.Types.ObjectId();
    const futureDay1 = "2030-07-10";
    const futureDay2 = "2030-07-11";
    const futureDay3 = "2030-07-12";

    mock.method(VenueRescheduleCheckout, "exists", () => ({
      session: async () => null,
    }));
    mock.method(EventCenterBooking, "find", () => ({
      session: async () => [],
    }));

    const previous = {
      _id: venueId,
      venueName: "Emerald Hall",
      timeZone: "Africa/Lagos",
      basePrice: { amount: 25000, currency: "NGN", unit: "hour" },
      availability: {
        unavailableDates: [],
        unavailableSlots: [
          { date: futureDay1, startTime: "10:00", endTime: "12:00", type: "BOOKED", bookingId: "b1", bookingUnit: "hour" },
          { date: futureDay2, startTime: "14:00", endTime: "16:00", type: "MANUAL", bookingId: "manual-1", bookingUnit: "hour" },
          { date: futureDay3, startTime: "09:00", endTime: "11:00", type: "BLOCKED" },
        ],
      },
    };

    for (const options of [{}, { clearPartialBlockedSlots: false }]) {
      const result = await preparePricingUnitSwitch(
        previous,
        { basePrice: { amount: 200000, currency: "NGN", unit: "day" } },
        ownerId,
        {},
        options,
      );
      assert.equal(result.switchedFrom, "hour");
      assert.equal(result.switchedTo, "day");
      assert.equal(result.patch.availability.unavailableSlots.length, 3);
      assert.equal(
        result.patch.availability.unavailableSlots.some(
          (s) => s.date === futureDay3 && s.type === "BLOCKED",
        ),
        true,
      );
    }
  });

  it("assertVenueSchedule blocks full days with partial hourly entries and all hours on full-day entries", () => {
    const now = new Date("2026-06-01T00:00:00Z");
    const dayWithPartial = {
      BOOKED: "2026-06-10",
      MANUAL: "2026-06-11",
      BLOCKED: "2026-06-12",
    };

    for (const [type, day] of Object.entries(dayWithPartial)) {
      const venue = {
        timeZone: "Africa/Lagos",
        basePrice: { unit: "day", amount: 100000, currency: "NGN" },
        availability: {
          bookingWindow: 12,
          unavailableDates: [],
          unavailableSlots: [
            {
              date: day,
              startTime: "10:00",
              endTime: "12:00",
              type,
              ...(type !== "BLOCKED" ? { bookingId: `id-${type}` } : {}),
            },
          ],
        },
      };
      assert.throws(
        () => assertVenueSchedule(venue, [{ date: day }], "day", { now }),
        (err) => err?.statusCode === 400,
      );
    }

    const fullDayEntries = {
      BOOKED: "2026-06-15",
      MANUAL: "2026-06-16",
      BLOCKED: "2026-06-17",
    };

    for (const [type, day] of Object.entries(fullDayEntries)) {
      const venue = {
        timeZone: "Africa/Lagos",
        basePrice: { unit: "hour", amount: 25000, currency: "NGN" },
        availability: {
          bookingWindow: 12,
          operationalHours: { open: "00:00", close: "24:00" },
          unavailableDates: [
            {
              date: `${day}T00:00:00.000Z`,
              type,
              ...(type !== "BLOCKED" ? { bookingId: `day-${type}` } : {}),
            },
          ],
          unavailableSlots: [],
        },
      };
      for (const [startTime, endTime] of [
        ["00:00", "01:00"],
        ["10:00", "12:00"],
        ["23:00", "24:00"],
      ]) {
        assert.throws(
          () => assertVenueSchedule(venue, [{ date: day, startTime, endTime }], "hour", { now }),
          (err) => err?.statusCode === 400,
        );
      }
    }
  });
});
