process.env.NODE_ENV = "test";
process.env.MONGOMS_RUNTIME_DOWNLOAD = "false";
process.env.QR_SIGNING_SECRET = "manual-cancel-tests-only";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

const Venue = require("../models/client/eventCenter.schema");
const Operations = require("../models/client/bookingOperations.schema");
const History = require("../models/client/bookingHistory.schema");
const Attendance = require("../models/client/bookingAttendance.schema");
const Invitation = require("../models/client/staffInvitation.schema");
const { commitVenueUpdate } = require("../services/venueCalendarMutation.service");
const { dayOf } = require("../services/bookingAttendance.service");
const { saveOperation, getRecord, paymentSummary } = require("../services/bookingOperations.service");
const { getManualBookings } = require("../services/manualBookingRead.service");
const { venueMoneyBreakdown } = require("../services/venueMoney.service");

const oid = () => new mongoose.Types.ObjectId();
const lagosDay = (offsetDays = 0) =>
  dayOf(new Date(Date.now() + offsetDays * 86400000), "Africa/Lagos");

test("manual booking cancellation respects check-in state, logs PARTIALLY_CANCELLED, and supports optional price review", { timeout: 120000 }, async (t) => {
  let db;
  try {
    db = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(db.getUri(), { dbName: "isolated_manual_cancel" });
    await Promise.all([
      Venue.init(),
      Operations.init(),
      History.init(),
      Attendance.init(),
      Invitation.init(),
    ]);

    async function createVenueWithManualBooking(days, { totalPrice = 300, depositAmount = 300, paymentStatus = "paid", bookingId = `manual-${oid()}` } = {}) {
      const actor = oid();
      const venueId = oid();
      const rows = days.map((date) => ({
        date,
        type: "MANUAL",
        bookingId,
        clientName: "Ada Guest",
        clientEmail: "ada@example.invalid",
        clientPhone: "08012345678",
        totalPrice,
        depositAmount,
        paymentStatus,
        bookingUnit: "day",
        currency: "NGN",
      }));
      await Venue.collection.insertOne({
        _id: venueId,
        createdBy: actor,
        venueName: "Lagos Hall",
        status: "LISTED",
        timeZone: "Africa/Lagos",
        updatedAt: new Date(),
        basePrice: { amount: 100, currency: "NGN", unit: "day" },
        availability: {
          minDuration: 3,
          maxDuration: 30,
          advanceNotice: { days: 30 },
          unavailableDates: rows,
          unavailableSlots: [],
        },
      });
      await History.create({
        eventCenter: venueId,
        bookingId,
        bookingType: "MANUAL",
        bookingUnit: "day",
        action: "CREATED",
        performedBy: actor,
        dates: days.map((date) => ({ date })),
        guestName: "Ada Guest",
        totalPrice: { amount: totalPrice, currency: "NGN" },
      });
      return { actor, venueId, bookingId, days };
    }

    await t.test("multi-day manual booking whose current day is ongoing and NOT checked in can be fully cancelled", async () => {
      const f = await createVenueWithManualBooking([lagosDay(0), lagosDay(1), lagosDay(2)]);
      const venue = await Venue.findById(f.venueId).lean();

      await commitVenueUpdate(
        f.venueId,
        { availability: { ...venue.availability, unavailableDates: [] } },
        venue.updatedAt,
        f.actor,
        { reason: "Client no-show before check-in" },
      );

      const updatedVenue = await Venue.findById(f.venueId).lean();
      assert.equal(updatedVenue.availability.unavailableDates.length, 0);
      assert.equal(await History.countDocuments({ bookingId: f.bookingId, action: "RESCHEDULED" }), 0);

      const cancelledHistory = await History.findOne({ bookingId: f.bookingId, action: "CANCELLED" }).lean();
      assert.ok(cancelledHistory);
      assert.equal(cancelledHistory.reason, "Client no-show before check-in");
      assert.deepEqual(
        cancelledHistory.cancelledDates.map((d) => dayOf(d.date, "Africa/Lagos")),
        f.days,
      );
    });

    await t.test("single-day manual booking for today (ongoing, NOT checked in) can be cancelled", async () => {
      const f = await createVenueWithManualBooking([lagosDay(0)], { totalPrice: 100, depositAmount: 100 });
      const venue = await Venue.findById(f.venueId).lean();

      await commitVenueUpdate(
        f.venueId,
        { availability: { ...venue.availability, unavailableDates: [] } },
        venue.updatedAt,
        f.actor,
        { reason: "Cancelled same day before check-in" },
      );

      const updatedVenue = await Venue.findById(f.venueId).lean();
      assert.equal(updatedVenue.availability.unavailableDates.length, 0);
      const cancelledHistory = await History.findOne({ bookingId: f.bookingId, action: "CANCELLED" }).lean();
      assert.ok(cancelledHistory);
      assert.equal(cancelledHistory.cancelledDates.length, 1);
      assert.equal(dayOf(cancelledHistory.cancelledDates[0].date, "Africa/Lagos"), lagosDay(0));
    });

    await t.test("checked-in manual booking blocks full cancellation, allows partial cancellation without price review (including past kept days & strict advanceNotice)", async () => {
      const days = [lagosDay(-1), lagosDay(0), lagosDay(1), lagosDay(2)];
      const f = await createVenueWithManualBooking(days, { totalPrice: 400, depositAmount: 400 });
      await Attendance.create({
        _id: `${f.venueId}:${f.bookingId}:${lagosDay(0)}:0-1440`,
        eventCenter: f.venueId,
        bookingId: f.bookingId,
        sessionId: `${lagosDay(0)}:0-1440`,
        status: "ATTENDED",
        revision: 1,
        audit: [{ status: "ATTENDED", actor: f.actor, at: new Date(), reason: "Checked in", method: "MANUAL", proofVerified: true }],
      });

      const venue = await Venue.findById(f.venueId).lean();
      await assert.rejects(
        commitVenueUpdate(
          f.venueId,
          { availability: { ...venue.availability, unavailableDates: [] } },
          venue.updatedAt,
          f.actor,
        ),
        (err) => err.status === 409 && /Checked-in or ended sessions cannot be cancelled/.test(err.message),
      );

      const keptRows = venue.availability.unavailableDates.filter((d) =>
        [lagosDay(-1), lagosDay(0)].includes(dayOf(d.date, "Africa/Lagos")),
      );
      await commitVenueUpdate(
        f.venueId,
        { availability: { ...venue.availability, unavailableDates: keptRows } },
        venue.updatedAt,
        f.actor,
        { reason: "Client caused disturbance; remaining days cancelled without refund" },
      );

      const updatedVenue = await Venue.findById(f.venueId).lean();
      assert.equal(updatedVenue.availability.unavailableDates.length, 2);
      assert.equal(updatedVenue.availability.unavailableDates[0].totalPrice, 400);
      assert.equal(await History.countDocuments({ bookingId: f.bookingId, action: "RESCHEDULED" }), 0);

      const partialHist = await History.findOne({ bookingId: f.bookingId, action: "PARTIALLY_CANCELLED" }).lean();
      assert.ok(partialHist);
      assert.deepEqual(
        partialHist.dates.map((d) => dayOf(d.date, "Africa/Lagos")),
        [lagosDay(-1), lagosDay(0)],
      );
      assert.deepEqual(
        partialHist.cancelledDates.map((d) => dayOf(d.date, "Africa/Lagos")),
        [lagosDay(1), lagosDay(2)],
      );
      assert.equal(partialHist.totalPrice.amount, 400);
      assert.equal(partialHist.previousPrice.amount, 400);

      const ops = await Operations.findById(`${f.venueId}:${f.bookingId}`).lean();
      assert.equal(Boolean(ops?.partialCancellationAdjustment), false);
    });

    await t.test("partial cancellation with optional price review updates agreed price, creates refund due under cancellationRefundsOwed, and enforces finance permission", async () => {
      const days = [lagosDay(0), lagosDay(1), lagosDay(2)];
      const f = await createVenueWithManualBooking(days, { totalPrice: 300, depositAmount: 300 });
      await Attendance.create({
        _id: `${f.venueId}:${f.bookingId}:${lagosDay(0)}:0-1440`,
        eventCenter: f.venueId,
        bookingId: f.bookingId,
        sessionId: `${lagosDay(0)}:0-1440`,
        status: "ATTENDED",
        revision: 1,
        audit: [{ status: "ATTENDED", actor: f.actor, at: new Date(), reason: "Checked in", method: "MANUAL", proofVerified: true }],
      });

      const venue = await Venue.findById(f.venueId).lean();
      const calendarStaff = oid();
      await Invitation.collection.insertOne({
        staff: calendarStaff,
        organiser: f.actor,
        status: "ACCEPTED",
        listings: [{ listingId: f.venueId }],
        permissions: ["MANAGE_CALENDAR"],
      });

      const keptWithLowerPrice = venue.availability.unavailableDates
        .filter((d) => dayOf(d.date, "Africa/Lagos") === lagosDay(0))
        .map((d) => ({ ...d, totalPrice: 100 }));

      await assert.rejects(
        commitVenueUpdate(
          f.venueId,
          { availability: { ...venue.availability, unavailableDates: keptWithLowerPrice } },
          venue.updatedAt,
          calendarStaff,
          { reason: "Staff attempted price edit" },
        ),
        (err) => err.status === 403 && /Finance access/.test(err.message),
      );

      await commitVenueUpdate(
        f.venueId,
        { availability: { ...venue.availability, unavailableDates: keptWithLowerPrice } },
        venue.updatedAt,
        f.actor,
        { reason: "Cancelled remaining 2 days with prorated price" },
      );

      const updatedVenue = await Venue.findById(f.venueId).lean();
      assert.equal(updatedVenue.availability.unavailableDates.length, 1);
      assert.equal(updatedVenue.availability.unavailableDates[0].totalPrice, 100);
      assert.equal(updatedVenue.availability.unavailableDates[0].depositAmount, 300);

      const ops = await Operations.findById(`${f.venueId}:${f.bookingId}`).lean();
      assert.equal(ops.partialCancellationAdjustment, true);
      assert.equal(ops.agreedPrice.amount, 100);
      assert.ok(ops.audit.some((a) => a.action === "PARTIAL_CANCELLATION_PRICE_REVIEW"));

      const partialHist = await History.findOne({ bookingId: f.bookingId, action: "PARTIALLY_CANCELLED" }).lean();
      assert.ok(partialHist);
      assert.equal(partialHist.previousPrice.amount, 300);
      assert.equal(partialHist.totalPrice.amount, 100);
      assert.equal(partialHist.refundMinor, 20000);
      assert.equal(partialHist.balanceMinor, 0);

      const [manualBooking] = await getManualBookings([updatedVenue]);
      const summary = paymentSummary(manualBooking, ops);
      assert.equal(summary.totalMinor, 10000);
      assert.equal(summary.paidMinor, 30000);
      assert.equal(summary.refundDueMinor, 20000);

      await assert.rejects(
        saveOperation(
          f.venueId,
          manualBooking,
          { action: "REFUND_APPROVE", id: "refund-too-high-123", amount: 201, reason: "Excess refund", expectedRevision: ops.revision },
          f.actor,
        ),
        (err) => err.status === 400 && /exceeds/.test(err.message),
      );

      const approved = await saveOperation(
        f.venueId,
        manualBooking,
        { action: "REFUND_APPROVE", id: "refund-partial-cancel-123", amount: 200, reason: "Prorated refund", expectedRevision: ops.revision },
        f.actor,
      );
      assert.equal(approved.refunds[0].amountMinor, 20000);

      const breakdown = venueMoneyBreakdown([], [], [manualBooking], [approved]);
      assert.equal(breakdown[0].cancellationRefundsOwed, 200);
      assert.equal(breakdown[0].rescheduleRefundsOwed, 0);
    });

    await t.test("4-day future manual booking can keep Day 1 and cancel Days 2-4 with optional prorated price review", async () => {
      const days = [lagosDay(1), lagosDay(2), lagosDay(3), lagosDay(4)];
      const f = await createVenueWithManualBooking(days, { totalPrice: 400, depositAmount: 400 });
      const venue = await Venue.findById(f.venueId).lean();

      const keepDay1LowerPrice = venue.availability.unavailableDates
        .filter((d) => dayOf(d.date, "Africa/Lagos") === lagosDay(1))
        .map((d) => ({ ...d, totalPrice: 100 }));

      await commitVenueUpdate(
        f.venueId,
        { availability: { ...venue.availability, unavailableDates: keepDay1LowerPrice } },
        venue.updatedAt,
        f.actor,
        { reason: "Client kept Day 1 and cancelled the other 3 days" },
      );

      const updatedVenue = await Venue.findById(f.venueId).lean();
      assert.equal(updatedVenue.availability.unavailableDates.length, 1);
      assert.equal(dayOf(updatedVenue.availability.unavailableDates[0].date, "Africa/Lagos"), lagosDay(1));
      assert.equal(updatedVenue.availability.unavailableDates[0].totalPrice, 100);
      assert.equal(await History.countDocuments({ bookingId: f.bookingId, action: "RESCHEDULED" }), 0);

      const partialHist = await History.findOne({ bookingId: f.bookingId, action: "PARTIALLY_CANCELLED" }).lean();
      assert.ok(partialHist);
      assert.deepEqual(
        partialHist.dates.map((d) => dayOf(d.date, "Africa/Lagos")),
        [lagosDay(1)],
      );
      assert.deepEqual(
        partialHist.cancelledDates.map((d) => dayOf(d.date, "Africa/Lagos")),
        [lagosDay(2), lagosDay(3), lagosDay(4)],
      );
      assert.equal(partialHist.previousPrice.amount, 400);
      assert.equal(partialHist.totalPrice.amount, 100);
      assert.equal(partialHist.refundMinor, 30000);

      const ops = await Operations.findById(`${f.venueId}:${f.bookingId}`).lean();
      assert.equal(ops.partialCancellationAdjustment, true);
      assert.equal(ops.agreedPrice.amount, 100);

      const [manualBooking] = await getManualBookings([updatedVenue]);
      const approved = await saveOperation(
        f.venueId,
        manualBooking,
        { action: "REFUND_APPROVE", id: "refund-4day-keep1-123", amount: 300, reason: "3 cancelled days", expectedRevision: ops.revision },
        f.actor,
      );
      assert.equal(approved.refunds[0].amountMinor, 30000);
    });

    await t.test("4-hour future contiguous manual booking can keep 10:00-11:00 and cancel 11:00-14:00 with optional prorated price review", async () => {
      const actor = oid();
      const venueId = oid();
      const bookingId = `manual-${oid()}`;
      const futureDay = lagosDay(2);
      await Venue.collection.insertOne({
        _id: venueId,
        createdBy: actor,
        venueName: "Hourly Hall",
        status: "LISTED",
        timeZone: "Africa/Lagos",
        updatedAt: new Date(),
        basePrice: { amount: 100, currency: "NGN", unit: "hour" },
        availability: {
          minDuration: 2,
          maxDuration: 12,
          advanceNotice: { days: 30 },
          unavailableDates: [],
          unavailableSlots: [
            {
              date: futureDay,
              startTime: "10:00",
              endTime: "14:00",
              type: "MANUAL",
              bookingId,
              clientName: "Hourly Guest",
              totalPrice: 400,
              depositAmount: 400,
              paymentStatus: "paid",
              bookingUnit: "hour",
              currency: "NGN",
            },
          ],
        },
      });
      await History.create({
        eventCenter: venueId,
        bookingId,
        bookingType: "MANUAL",
        bookingUnit: "hour",
        action: "CREATED",
        performedBy: actor,
        dates: [{ date: futureDay, startTime: "10:00", endTime: "14:00" }],
        guestName: "Hourly Guest",
        totalPrice: { amount: 400, currency: "NGN" },
      });

      const venue = await Venue.findById(venueId).lean();
      const keptSlot = [
        {
          ...venue.availability.unavailableSlots[0],
          startTime: "10:00",
          endTime: "11:00",
          totalPrice: 100,
        },
      ];
      await commitVenueUpdate(
        venueId,
        { availability: { ...venue.availability, unavailableSlots: keptSlot } },
        venue.updatedAt,
        actor,
        { reason: "Guest only needed 1 hour instead of 4" },
      );

      const updatedVenue = await Venue.findById(venueId).lean();
      assert.equal(updatedVenue.availability.unavailableSlots.length, 1);
      assert.equal(updatedVenue.availability.unavailableSlots[0].startTime, "10:00");
      assert.equal(updatedVenue.availability.unavailableSlots[0].endTime, "11:00");
      assert.equal(updatedVenue.availability.unavailableSlots[0].totalPrice, 100);
      assert.equal(await History.countDocuments({ bookingId, action: "RESCHEDULED" }), 0);

      const partialHist = await History.findOne({ bookingId, action: "PARTIALLY_CANCELLED" }).lean();
      assert.ok(partialHist);
      assert.equal(partialHist.dates[0].startTime, "10:00");
      assert.equal(partialHist.dates[0].endTime, "11:00");
      assert.equal(partialHist.cancelledDates[0].startTime, "11:00");
      assert.equal(partialHist.cancelledDates[0].endTime, "14:00");
      assert.equal(partialHist.previousPrice.amount, 400);
      assert.equal(partialHist.totalPrice.amount, 100);
      assert.equal(partialHist.refundMinor, 30000);

      const ops = await Operations.findById(`${venueId}:${bookingId}`).lean();
      assert.equal(ops.partialCancellationAdjustment, true);
      assert.equal(ops.agreedPrice.amount, 100);

      const [manualBooking] = await getManualBookings([updatedVenue]);
      const approved = await saveOperation(
        venueId,
        manualBooking,
        { action: "REFUND_APPROVE", id: "refund-hourly-keep1-123", amount: 300, reason: "3 hours cancelled", expectedRevision: ops.revision },
        actor,
      );
      assert.equal(approved.refunds[0].amountMinor, 30000);
    });

    await t.test("checked-in ongoing multi-hour manual booking blocks full cancel, allows cancelling unstarted hours, and carries over attendance", async () => {
      const actor = oid();
      const venueId = oid();
      const bookingId = `manual-${oid()}`;
      const pad = (n) => String(n).padStart(2, "0");
      const h = Number(
        new Intl.DateTimeFormat("en-GB", {
          timeZone: "Africa/Lagos",
          hour: "2-digit",
          hourCycle: "h23",
        }).format(new Date()),
      );
      const today = lagosDay(0);
      const tomorrow = lagosDay(1);
      const sameDaySplit = h <= 21;
      const startTime = `${pad(h)}:00`;
      const endTime = sameDaySplit ? `${pad(h + 3)}:00` : `${pad(h + 1)}:00`;
      const keptEndTime = `${pad(h + 1)}:00`;
      const initialSlots = sameDaySplit
        ? [{ date: today, startTime, endTime, type: "MANUAL", bookingId, clientName: "Checked-In Hourly", totalPrice: 300, depositAmount: 300, paymentStatus: "paid", bookingUnit: "hour", currency: "NGN" }]
        : [
            { date: today, startTime, endTime, type: "MANUAL", bookingId, clientName: "Checked-In Hourly", totalPrice: 300, depositAmount: 300, paymentStatus: "paid", bookingUnit: "hour", currency: "NGN" },
            { date: tomorrow, startTime: "10:00", endTime: "12:00", type: "MANUAL", bookingId, clientName: "Checked-In Hourly", totalPrice: 300, depositAmount: 300, paymentStatus: "paid", bookingUnit: "hour", currency: "NGN" },
          ];
      await Venue.collection.insertOne({
        _id: venueId,
        createdBy: actor,
        venueName: "Ongoing Hourly Hall",
        status: "LISTED",
        timeZone: "Africa/Lagos",
        updatedAt: new Date(),
        basePrice: { amount: 100, currency: "NGN", unit: "hour" },
        availability: { unavailableDates: [], unavailableSlots: initialSlots },
      });
      const initialSessionId = `${today}:${h * 60}-${(sameDaySplit ? h + 3 : h + 1) * 60}`;
      await Attendance.create({
        _id: `${venueId}:${bookingId}:${initialSessionId}`,
        eventCenter: venueId,
        bookingId,
        sessionId: initialSessionId,
        status: "ATTENDED",
        revision: 1,
        audit: [{ status: "ATTENDED", actor, at: new Date(), reason: "Checked in", method: "MANUAL", proofVerified: true }],
      });

      const venue = await Venue.findById(venueId).lean();
      await assert.rejects(
        commitVenueUpdate(
          venueId,
          { availability: { ...venue.availability, unavailableSlots: [] } },
          venue.updatedAt,
          actor,
        ),
        (err) => err.status === 409 && /Checked-in or ended sessions cannot be cancelled/.test(err.message),
      );

      const keptSlots = [
        {
          ...initialSlots[0],
          endTime: keptEndTime,
        },
      ];
      await commitVenueUpdate(
        venueId,
        { availability: { ...venue.availability, unavailableSlots: keptSlots } },
        venue.updatedAt,
        actor,
        { reason: "Remaining hours cancelled after check-in" },
      );

      const partialHist = await History.findOne({ bookingId, action: "PARTIALLY_CANCELLED" }).lean();
      assert.ok(partialHist);
      assert.equal(partialHist.dates[0].startTime, startTime);
      assert.equal(partialHist.dates[0].endTime, keptEndTime);
      assert.equal(partialHist.totalPrice.amount, 300);

      const shrunkSessionId = `${today}:${h * 60}-${(h + 1) * 60}`;
      const carriedAttendance = await Attendance.findById(`${venueId}:${bookingId}:${shrunkSessionId}`).lean();
      assert.ok(carriedAttendance);
      assert.equal(carriedAttendance.status, "ATTENDED");
    });

    await t.test("partially-paid 3-day booking (10000 total, 5000 paid) kept for 1 day at 3333.33 triggers pending cancellation refund of 1666.67; 2000 paid leaves balance due and no refund", async () => {
      const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
      const CoOrganiserInvitation = require("../models/client/coOrganiserInvitation.schema");
      const EventCenterRefund = require("../models/client/eventCenterRefund.schema");
      require("../models/client/user.schema");
      await Promise.all([
        EventCenterBooking.init(),
        CoOrganiserInvitation.init(),
        EventCenterRefund.init(),
      ]);
      const { getOrganiserBookingStats } = require("../controllers/client/bookingDashboard.controller");
      const invokeDashboard = async (actorId) => {
        const res = { code: 200, status(c) { this.code = c; return this; }, json(v) { this.body = v; return this; } };
        await getOrganiserBookingStats({ user: { id: String(actorId), roles: ["organiser"] } }, res);
        return res;
      };

      // Case A: 10000 total, 5000 partially paid, cancel 2 days -> prorated 3333.33 => 1666.67 refund due
      const fA = await createVenueWithManualBooking([lagosDay(3), lagosDay(4), lagosDay(5)], {
        totalPrice: 10000,
        depositAmount: 5000,
        paymentStatus: "partially_paid",
      });
      const venueA = await Venue.findById(fA.venueId).lean();
      const keptDayA = venueA.availability.unavailableDates
        .filter((d) => dayOf(d.date, "Africa/Lagos") === lagosDay(3))
        .map((d) => ({ ...d, totalPrice: 3333.33 }));

      await commitVenueUpdate(
        fA.venueId,
        { availability: { ...venueA.availability, unavailableDates: keptDayA } },
        venueA.updatedAt,
        fA.actor,
        { reason: "Cancelled 2 of 3 days at prorated rate" },
      );

      const histA = await History.findOne({ bookingId: fA.bookingId, action: "PARTIALLY_CANCELLED" }).lean();
      assert.ok(histA);
      assert.equal(histA.previousPrice.amount, 10000);
      assert.equal(histA.totalPrice.amount, 3333.33);
      assert.equal(histA.refundMinor, 166667);
      assert.equal(histA.balanceMinor, 0);

      const updatedVenueA = await Venue.findById(fA.venueId).lean();
      const [manualA] = await getManualBookings([updatedVenueA]);
      const opsA = await Operations.findById(`${fA.venueId}:${fA.bookingId}`).lean();
      const summaryA = paymentSummary(manualA, opsA);
      assert.equal(summaryA.totalMinor, 333333);
      assert.equal(summaryA.paidMinor, 500000);
      assert.equal(summaryA.balanceMinor, 0);
      assert.equal(summaryA.refundDueMinor, 166667);

      const dashA = await invokeDashboard(fA.actor);
      assert.equal(dashA.code, 200);
      const pendingListA = dashA.body.data.aggregate.pendingCancellationRefunds;
      const refundItemA = pendingListA.find((item) => item.bookingId === fA.bookingId);
      assert.ok(refundItemA, "Expected partially-cancelled overpaid manual booking in pendingCancellationRefunds");
      assert.equal(refundItemA.isPartialCancellation, true);
      assert.equal(refundItemA.remainingMinor, 166667);
      assert.equal(refundItemA.status, "NEEDS_APPROVAL");
      assert.ok(dashA.body.data.aggregate.pendingCancellationRefundCount >= 1);

      await assert.rejects(
        saveOperation(
          fA.venueId,
          manualA,
          { action: "REFUND_APPROVE", id: "refund-3day-over-123", amount: 1666.68, reason: "Too high", expectedRevision: opsA.revision },
          fA.actor,
        ),
        (err) => err.status === 400 && /exceeds/.test(err.message),
      );
      const approvedA = await saveOperation(
        fA.venueId,
        manualA,
        { action: "REFUND_APPROVE", id: "refund-3day-exact-123", amount: 1666.67, reason: "2 cancelled days overpayment", expectedRevision: opsA.revision },
        fA.actor,
      );
      assert.equal(approvedA.refunds[0].amountMinor, 166667);

      // Case B: 10000 total, 2000 partially paid, cancel 2 days -> prorated 3333.33 => 1333.33 balance due, 0 refund
      const fB = await createVenueWithManualBooking([lagosDay(6), lagosDay(7), lagosDay(8)], {
        totalPrice: 10000,
        depositAmount: 2000,
        paymentStatus: "partially_paid",
      });
      const venueB = await Venue.findById(fB.venueId).lean();
      const keptDayB = venueB.availability.unavailableDates
        .filter((d) => dayOf(d.date, "Africa/Lagos") === lagosDay(6))
        .map((d) => ({ ...d, totalPrice: 3333.33 }));

      await commitVenueUpdate(
        fB.venueId,
        { availability: { ...venueB.availability, unavailableDates: keptDayB } },
        venueB.updatedAt,
        fB.actor,
        { reason: "Cancelled 2 of 3 days; balance still due" },
      );

      const updatedVenueB = await Venue.findById(fB.venueId).lean();
      const [manualB] = await getManualBookings([updatedVenueB]);
      const opsB = await Operations.findById(`${fB.venueId}:${fB.bookingId}`).lean();
      const summaryB = paymentSummary(manualB, opsB);
      assert.equal(summaryB.totalMinor, 333333);
      assert.equal(summaryB.paidMinor, 200000);
      assert.equal(summaryB.balanceMinor, 133333);
      assert.equal(summaryB.refundDueMinor, 0);

      const dashB = await invokeDashboard(fB.actor);
      assert.equal(dashB.code, 200);
      assert.equal(
        dashB.body.data.aggregate.pendingCancellationRefunds.some((item) => item.bookingId === fB.bookingId),
        false,
      );
    });
  } finally {
    await mongoose.disconnect().catch(() => {});
    if (db) await db.stop().catch(() => {});
  }
});
