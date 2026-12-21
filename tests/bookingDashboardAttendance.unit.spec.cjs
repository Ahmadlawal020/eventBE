const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

function chain(value) {
  return {
    select() { return this; },
    populate() { return this; },
    sort() { return this; },
    limit() { return this; },
    lean: async () => value,
  };
}

function loadController({
  venues,
  coOrganiserInvites = [],
  staffInvites = [],
  platformBookings = [],
  manualBookings = [],
  attendanceRecords = [],
  bookingOperations = [],
  eventCenterRefunds = [],
  now = new Date("2030-05-10T10:00:00.000Z"),
}) {
  const realAttendance = require("../services/bookingAttendance.service");
  const attendanceForBookings = async (bookings) =>
    bookings.map((booking) => ({
      ...booking,
      attendance: realAttendance.attendanceFor(
        booking,
        attendanceRecords.filter((r) => String(r.bookingId) === String(booking._id || booking.bookingId)),
        now,
      ),
    }));

  const mocks = {
    "../../services/bookingAttendance.service": {
      ...realAttendance,
      attendanceForBookings,
    },
    "../../services/manualBookingRead.service": {
      getManualBookings: async () => manualBookings,
      manualCollectedAmount: () => 0,
    },
    "../../models/client/eventCenter.schema": {
      find: () => chain(venues),
    },
    "../../models/client/eventCenterBooking.schema": {
      aggregate: async (pipeline = []) => {
        const isFacet = pipeline.some((stage) => "$facet" in stage);
        return isFacet
          ? [{ globalStats: [], revenueByCurrency: [], revenueByBookingUnit: [], staffEfficiency: [] }]
          : [];
      },
      find: (query) => {
        if (query && query.status === "PENDING_REVIEW") return chain([]);
        if (query && query["rescheduleRequest.status"] === "PENDING") return chain([]);
        return chain(platformBookings);
      },
    },
    "../../models/client/coOrganiserInvitation.schema": {
      find: () => chain(coOrganiserInvites),
    },
    "../../models/client/staffInvitation.schema": {
      find: () => chain(staffInvites),
    },
    "../../services/venueMoney.service": {
      loadVenueMoney: async () => ({ currencies: [], breakdown: [], byUnit: [], perVenue: new Map() }),
    },
    "../../models/client/bookingOperations.schema": {
      find: (query = {}) => {
        let rows = bookingOperations;
        if (query.rescheduleAdjustment === true) {
          rows = rows.filter((r) => r.rescheduleAdjustment === true);
        }
        if (query.partialCancellationAdjustment === true) {
          rows = rows.filter((r) => r.partialCancellationAdjustment === true);
        }
        if (query.rescheduleAdjustment?.$ne !== undefined) {
          rows = rows.filter((r) => r.rescheduleAdjustment !== query.rescheduleAdjustment.$ne);
        }
        if (query.bookingId?.$in) {
          const allowed = new Set(query.bookingId.$in.map(String));
          rows = rows.filter((r) => allowed.has(String(r.bookingId)));
        }
        return chain(rows);
      },
    },
    "../../services/rescheduleBalances.service": {
      outstanding: () => null,
    },
    "../../services/bookingOperations.service": require("../services/bookingOperations.service"),
    "../../models/client/eventCenterRefund.schema": {
      find: () => chain(eventCenterRefunds),
    },
    "../../services/locationTimeZone": require("../services/locationTimeZone"),
    mongoose: { isValidObjectId: () => false },
  };

  const sandbox = {
    require: (id) => {
      assert.ok(id in mocks, `Unexpected require in test: ${id}`);
      return mocks[id];
    },
    module: { exports: {} },
    console,
  };
  vm.runInNewContext(
    fs.readFileSync(require.resolve("../controllers/client/bookingDashboard.controller"), "utf8"),
    sandbox,
  );
  return sandbox.module.exports.getOrganiserBookingStats;
}

test("getOrganiserBookingStats returns sorted pendingAttendanceActions and filters by MANAGE_BOOKINGS permission", async () => {
  const getOrganiserBookingStats = loadController({
    venues: [
      { _id: "v-owner", venueName: "Grand Hall", createdBy: "user-1", status: "LISTED" },
      { _id: "v-view-only", venueName: "Side Studio", createdBy: "other-host", status: "LISTED" },
      { _id: "v-manage", venueName: "Sky Pavilion", createdBy: "other-host", status: "LISTED" },
    ],
    coOrganiserInvites: [
      {
        coOrganiser: "user-1",
        status: "ACCEPTED",
        permissions: ["VIEW_CALENDAR"],
        listings: [{ listingType: "EventCenter", listingId: "v-view-only" }],
      },
      {
        coOrganiser: "user-1",
        status: "ACCEPTED",
        permissions: ["MANAGE_BOOKINGS"],
        listings: [{ listingType: "EventCenter", listingId: "v-manage" }],
      },
    ],
    platformBookings: [
      {
        _id: "b-unconfirmed",
        eventCenter: "v-manage",
        status: "CONFIRMED",
        paymentStatus: "COMPLETED",
        bookingUnit: "day",
        selectedDates: [{ date: "2030-05-08T00:00:00.000Z" }],
        buyer: { firstName: "Amaka", surname: "Obi", profileImage: "https://img/amaka.png" },
      },
      {
        _id: "b-view-only-ignored",
        eventCenter: "v-view-only",
        status: "CONFIRMED",
        paymentStatus: "COMPLETED",
        bookingUnit: "day",
        selectedDates: [{ date: "2030-05-10T00:00:00.000Z" }],
        buyer: { firstName: "Ignored", surname: "Guest" },
      },
    ],
    manualBookings: [
      {
        _id: "manual-1",
        bookingId: "manual-1",
        bookingType: "MANUAL",
        eventCenter: { _id: "v-owner", venueName: "Grand Hall" },
        status: "ACTIVE",
        bookingUnit: "day",
        guestName: "Zainab Bello",
        selectedDates: [{ date: "2030-05-10" }, { date: "2030-05-09" }],
        totalPrice: { amount: 50000, currency: "NGN" },
        checkIn: { isCheckedIn: false },
      },
    ],
  });

  const res = {
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; },
  };
  await getOrganiserBookingStats({ user: { id: "user-1", roles: ["organiser"] } }, res);

  assert.equal(res.code, 200);
  const agg = res.body.data.aggregate;
  assert.equal(agg.pendingAttendanceCount, 2);
  assert.equal(agg.pendingAttendanceActions.length, 2);

  // AWAITING_CHECK_IN (2030-05-10 ongoing at 10:00 UTC / 11:00 WAT) comes before UNCONFIRMED
  assert.equal(agg.pendingAttendanceActions[0].bookingId, "manual-1");
  assert.equal(agg.pendingAttendanceActions[0].guestName, "Zainab Bello");
  assert.equal(agg.pendingAttendanceActions[0].venueName, "Grand Hall");
  assert.equal(agg.pendingAttendanceActions[0].session.status, "AWAITING_CHECK_IN");
  assert.equal(agg.pendingAttendanceActions[0].actionCount, 2);

  assert.equal(agg.pendingAttendanceActions[1].bookingId, "b-unconfirmed");
  assert.equal(agg.pendingAttendanceActions[1].guestName, "Amaka Obi");
  assert.equal(agg.pendingAttendanceActions[1].guestImage, "https://img/amaka.png");
  assert.equal(agg.pendingAttendanceActions[1].venueName, "Sky Pavilion");
  assert.equal(agg.pendingAttendanceActions[1].session.status, "UNCONFIRMED");
});

test("getOrganiserBookingStats returns empty pendingAttendanceActions when user has no venues", async () => {
  const getOrganiserBookingStats = loadController({ venues: [] });
  const res = {
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; },
  };
  await getOrganiserBookingStats({ user: { id: "user-1", roles: ["organiser"] } }, res);

  assert.equal(res.code, 200);
  assert.equal(res.body.data.aggregate.pendingAttendanceCount, 0);
  assert.equal(Array.isArray(res.body.data.aggregate.pendingAttendanceActions), true);
  assert.equal(res.body.data.aggregate.pendingAttendanceActions.length, 0);
});

test("getOrganiserBookingStats includes cancelled manual bookings needing refund action and excludes unpaid/refunded or non-finance ones", async () => {
  const getOrganiserBookingStats = loadController({
    venues: [
      { _id: "v-fin", venueName: "Grand Hall", createdBy: "user-1", status: "LISTED" },
      { _id: "v-nofin", venueName: "Side Hall", createdBy: "other-host", status: "LISTED" },
    ],
    coOrganiserInvites: [
      {
        coOrganiser: "user-1",
        status: "ACCEPTED",
        permissions: ["MANAGE_BOOKINGS"],
        listings: [{ listingType: "EventCenter", listingId: "v-nofin" }],
      },
    ],
    manualBookings: [
      {
        _id: "manual-needs-approval",
        bookingId: "manual-needs-approval",
        bookingType: "MANUAL",
        eventCenter: { _id: "v-fin", venueName: "Grand Hall" },
        status: "CANCELLED",
        guestName: "Musa NeedsApproval",
        totalPrice: { amount: 500, currency: "NGN" },
        selectedDates: [{ date: "2030-06-01" }],
        checkIn: { isCheckedIn: false },
        manualFinance: { grossCollectedMinor: 50000, refundedMinor: 0, approvedRefundMinor: 0, netCollectedMinor: 50000 },
      },
      {
        _id: "manual-approved",
        bookingId: "manual-approved",
        bookingType: "MANUAL",
        eventCenter: { _id: "v-fin", venueName: "Grand Hall" },
        status: "CANCELLED",
        guestName: "Ada Approved",
        totalPrice: { amount: 600, currency: "NGN" },
        selectedDates: [{ date: "2030-06-02" }],
        checkIn: { isCheckedIn: false },
        manualFinance: { grossCollectedMinor: 60000, refundedMinor: 0, approvedRefundMinor: 60000, netCollectedMinor: 60000 },
      },
      {
        _id: "manual-prepared",
        bookingId: "manual-prepared",
        bookingType: "MANUAL",
        eventCenter: { _id: "v-fin", venueName: "Grand Hall" },
        status: "CANCELLED",
        guestName: "Kemi Prepared",
        totalPrice: { amount: 700, currency: "NGN" },
        selectedDates: [{ date: "2030-06-03" }],
        checkIn: { isCheckedIn: false },
        manualFinance: { grossCollectedMinor: 70000, refundedMinor: 0, approvedRefundMinor: 70000, netCollectedMinor: 70000 },
      },
      {
        _id: "manual-ready",
        bookingId: "manual-ready",
        bookingType: "MANUAL",
        eventCenter: { _id: "v-fin", venueName: "Grand Hall" },
        status: "CANCELLED",
        guestName: "Bola Ready",
        totalPrice: { amount: 800, currency: "NGN" },
        selectedDates: [{ date: "2030-06-04" }],
        checkIn: { isCheckedIn: false },
        manualFinance: { grossCollectedMinor: 80000, refundedMinor: 0, approvedRefundMinor: 80000, netCollectedMinor: 80000 },
      },
      {
        _id: "manual-unpaid",
        bookingId: "manual-unpaid",
        bookingType: "MANUAL",
        eventCenter: { _id: "v-fin", venueName: "Grand Hall" },
        status: "CANCELLED",
        guestName: "Zero Unpaid",
        totalPrice: { amount: 400, currency: "NGN" },
        checkIn: { isCheckedIn: false },
        manualFinance: { grossCollectedMinor: 0, refundedMinor: 0, approvedRefundMinor: 0, netCollectedMinor: 0 },
      },
      {
        _id: "manual-refunded",
        bookingId: "manual-refunded",
        bookingType: "MANUAL",
        eventCenter: { _id: "v-fin", venueName: "Grand Hall" },
        status: "CANCELLED",
        guestName: "Done Refunded",
        totalPrice: { amount: 400, currency: "NGN" },
        checkIn: { isCheckedIn: false },
        manualFinance: { grossCollectedMinor: 40000, refundedMinor: 40000, approvedRefundMinor: 0, netCollectedMinor: 0 },
      },
      {
        _id: "manual-nofin",
        bookingId: "manual-nofin",
        bookingType: "MANUAL",
        eventCenter: { _id: "v-nofin", venueName: "Side Hall" },
        status: "CANCELLED",
        guestName: "No Finance",
        totalPrice: { amount: 400, currency: "NGN" },
        checkIn: { isCheckedIn: false },
        manualFinance: { grossCollectedMinor: 40000, refundedMinor: 0, approvedRefundMinor: 0, netCollectedMinor: 40000 },
      },
    ],
    bookingOperations: [
      { eventCenter: "v-fin", bookingId: "manual-approved", refunds: [{ id: "r1", status: "APPROVED", amountMinor: 60000 }] },
      { eventCenter: "v-fin", bookingId: "manual-prepared", refunds: [{ id: "r2", status: "APPROVED", amountMinor: 70000, settlement: { id: "s2" } }] },
      { eventCenter: "v-fin", bookingId: "manual-ready", refunds: [{ id: "r3", status: "APPROVED", amountMinor: 80000, settlement: { id: "s3" }, receipt: { uploadedAt: new Date("2030-05-09") } }] },
    ],
  });

  const res = {
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; },
  };
  await getOrganiserBookingStats({ user: { id: "user-1", roles: ["organiser"] } }, res);

  assert.equal(res.code, 200);
  const items = res.body.data.aggregate.pendingCancellationRefunds;
  assert.equal(res.body.data.aggregate.pendingCancellationRefundCount, 4);
  assert.equal(items.length, 4);
  const byId = new Map(items.map((item) => [item.bookingId, item]));
  assert.equal(byId.get("manual-needs-approval").status, "NEEDS_APPROVAL");
  assert.equal(byId.get("manual-needs-approval").bookingType, "MANUAL");
  assert.equal(byId.get("manual-approved").status, "APPROVED");
  assert.equal(byId.get("manual-prepared").status, "PREPARED");
  assert.equal(byId.get("manual-ready").status, "READY_TO_SEND");
  assert.equal(byId.has("manual-unpaid"), false);
  assert.equal(byId.has("manual-refunded"), false);
  assert.equal(byId.has("manual-nofin"), false);
});

test("getOrganiserBookingStats merges and sorts platform and manual cancellation refunds by urgency", async () => {
  const getOrganiserBookingStats = loadController({
    venues: [{ _id: "v-fin", venueName: "Grand Hall", createdBy: "user-1", status: "LISTED" }],
    manualBookings: [
      {
        _id: "manual-action",
        bookingId: "manual-action",
        bookingType: "MANUAL",
        eventCenter: { _id: "v-fin", venueName: "Grand Hall" },
        status: "CANCELLED",
        guestName: "Manual Action",
        totalPrice: { amount: 500, currency: "NGN" },
        checkIn: { isCheckedIn: false },
        manualFinance: { grossCollectedMinor: 50000, refundedMinor: 0, approvedRefundMinor: 0, netCollectedMinor: 50000 },
        updatedAt: "2030-05-05T10:00:00.000Z",
      },
    ],
    eventCenterRefunds: [
      {
        _id: "ref-waiting",
        bookingId: "b-waiting",
        ticketId: "b-waiting",
        eventCenterId: { _id: "v-fin", venueName: "Grand Hall" },
        buyer: { firstName: "Wait", surname: "Guest" },
        amountMinor: 10000,
        sentMinor: 0,
        currency: "NGN",
        status: "MARKED_PAID",
        dueAt: "2030-05-01T10:00:00.000Z",
        updatedAt: "2030-05-09T10:00:00.000Z",
      },
      {
        _id: "ref-disputed",
        bookingId: "b-disputed",
        ticketId: "b-disputed",
        eventCenterId: { _id: "v-fin", venueName: "Grand Hall" },
        buyer: { firstName: "Dispute", surname: "Guest" },
        amountMinor: 20000,
        sentMinor: 0,
        currency: "NGN",
        status: "DISPUTED",
        dueAt: "2030-05-08T10:00:00.000Z",
        updatedAt: "2030-05-08T10:00:00.000Z",
      },
    ],
  });

  const res = {
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; },
  };
  await getOrganiserBookingStats({ user: { id: "user-1", roles: ["organiser"] } }, res);

  assert.equal(res.code, 200);
  const items = res.body.data.aggregate.pendingCancellationRefunds;
  assert.deepEqual(
    items.map((item) => [item.bookingId, item.bookingType, item.status]),
    [
      ["b-disputed", "PLATFORM", "DISPUTED"],
      ["manual-action", "MANUAL", "NEEDS_APPROVAL"],
      ["b-waiting", "PLATFORM", "MARKED_PAID"],
    ],
  );
});
