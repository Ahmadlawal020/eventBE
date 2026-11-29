process.env.NODE_ENV = "test";
process.env.QR_SIGNING_SECRET = "test-only-secret";

const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const express = require("express");
const request = require("supertest");

const Venue = require("../models/client/eventCenter.schema");
const Event = require("../models/client/event.schema");
const User = require("../models/client/user.schema");
const CoOrganiserInvitation = require("../models/client/coOrganiserInvitation.schema");
const Booking = require("../models/client/eventCenterBooking.schema");
const Payout = require("../models/client/venuePayout.schema");
const History = require("../models/client/bookingHistory.schema");
const EventCenterRefund = require("../models/client/eventCenterRefund.schema");
const BookingOperations = require("../models/client/bookingOperations.schema");
const VenueRescheduleCheckout = require("../models/client/venueRescheduleCheckout.schema");
const TicketTransferRequest = require("../models/client/ticketTransferRequest.schema");
const recordAudit = require("../services/recordAudit.service");
const geo = require("../services/management/geography.service");

const { getVenueRemovalEligibility, archiveVenue } = require("../services/venueLifecycle.service");
const { getListings, updateListingStatus } = require("../controllers/management/listings.controller");
const { getOrganiserListingStats } = require("../controllers/client/listingDashboard.controller");
const { inviteCoOrganiser } = require("../controllers/client/coOrganiser.controller");
const { inviteStaff } = require("../controllers/client/staff.controller");
const { sendMessage } = require("../controllers/client/message.controller");

afterEach(() => mock.restoreAll());

function chain(result) {
  return {
    session() { return this; },
    select() { return this; },
    populate() { return this; },
    sort() { return this; },
    skip() { return this; },
    limit() { return this; },
    lean: async () => result,
    then(resolve, reject) { return Promise.resolve(result).then(resolve, reject); },
  };
}

function makeVenueDoc(overrides = {}) {
  const ownerId = new mongoose.Types.ObjectId("507f1f77bcf86cd799439011");
  return {
    _id: new mongoose.Types.ObjectId("507f1f77bcf86cd799439022"),
    venueName: "Grand Hall",
    createdBy: ownerId,
    status: "UNLISTED",
    archivedAt: null,
    archivedBy: null,
    archiveReasons: [],
    availability: { unavailableDates: [], unavailableSlots: [] },
    legalHold: { active: false },
    toObject() {
      return {
        _id: this._id,
        venueName: this.venueName,
        createdBy: this.createdBy,
        status: this.status,
        archivedAt: this.archivedAt,
        availability: this.availability,
        legalHold: this.legalHold,
      };
    },
    saveCalls: 0,
    async save() {
      this.saveCalls += 1;
      return this;
    },
    ...overrides,
  };
}

test("getVenueRemovalEligibility reports all outstanding obligations as structured blockers", async () => {
  const futureDate = new Date(Date.now() + 5 * 86400000);
  const venueDoc = makeVenueDoc({
    legalHold: { active: true },
    availability: {
      unavailableDates: [{ _id: "manual-1", date: futureDate, type: "MANUAL" }],
      unavailableSlots: [],
    },
  });
  const bookingId = new mongoose.Types.ObjectId("507f1f77bcf86cd799439033");

  mock.method(Venue, "findById", () => chain(venueDoc));
  mock.method(Booking, "countDocuments", (filter) => {
    if (filter.status) return chain(2);
    if (filter.$or?.some((c) => c["rescheduleRequest.status"])) return chain(1);
    return chain(1);
  });
  mock.method(VenueRescheduleCheckout, "countDocuments", () => chain(1));
  mock.method(EventCenterRefund, "countDocuments", () => chain(1));
  mock.method(BookingOperations, "find", () =>
    chain([
      {
        bookingId: "manual-booking-1",
        bookingSnapshot: {
          status: "CANCELLED",
          selectedDates: [{ date: new Date(Date.now() - 86400000) }],
          bookingUnit: "day",
          totalPrice: { amount: 1000, currency: "NGN" },
        },
        openingPaidMinor: 50000,
        payments: [{ kind: "SECURITY_DEPOSIT", amountMinor: 20000 }],
        refunds: [{ id: "rf-1", status: "APPROVED", amountMinor: 10000 }],
      },
    ]),
  );
  mock.method(History, "find", () => chain([]));
  mock.method(Booking, "find", () => chain([{ _id: bookingId }]));
  mock.method(Payout, "countDocuments", () => chain(1));
  mock.method(TicketTransferRequest, "countDocuments", () => chain(1));

  const res = await getVenueRemovalEligibility(String(venueDoc._id), String(venueDoc.createdBy));
  assert.equal(res.canRemove, false);
  const codes = res.blockers.map((b) => b.code);
  for (const expected of [
    "LEGAL_HOLD",
    "ACTIVE_BOOKINGS",
    "PENDING_RESCHEDULES",
    "OUTSTANDING_PLATFORM_REFUNDS",
    "OUTSTANDING_DIRECT_REFUNDS",
    "OUTSTANDING_MANUAL_REFUNDS",
    "MANUAL_REFUND_BALANCES",
    "HELD_SECURITY_DEPOSITS",
    "UPCOMING_MANUAL_BOOKINGS",
    "OUTSTANDING_PAYOUTS",
    "PENDING_TICKET_TRANSFERS",
  ]) {
    assert.ok(codes.includes(expected), `Missing blocker code: ${expected}`);
  }
});

test("archiveVenue rejects when blockers exist and archives cleanly with metadata once resolved", async () => {
  const venueDoc = makeVenueDoc();
  mock.method(mongoose.connection, "transaction", async (fn) => fn(null));
  mock.method(Venue, "findById", () => chain(venueDoc));
  mock.method(Booking, "countDocuments", (filter) => chain(filter.status ? 1 : 0));
  mock.method(VenueRescheduleCheckout, "countDocuments", () => chain(0));
  mock.method(EventCenterRefund, "countDocuments", () => chain(0));
  mock.method(BookingOperations, "find", () => chain([]));
  mock.method(History, "find", () => chain([]));
  mock.method(Booking, "find", () => chain([]));

  await assert.rejects(
    archiveVenue(String(venueDoc._id), String(venueDoc.createdBy), { reasons: ["Closing venue"] }),
    (err) => err.statusCode === 409 && Array.isArray(err.blockers) && err.blockers[0].code === "ACTIVE_BOOKINGS",
  );
  assert.equal(venueDoc.saveCalls, 0);

  // Now clear active bookings and archive with reasons
  mock.restoreAll();
  const cleanVenue = makeVenueDoc({ status: "LISTED" });
  mock.method(mongoose.connection, "transaction", async (fn) => fn(null));
  mock.method(Venue, "findById", () => chain(cleanVenue));
  mock.method(Booking, "countDocuments", () => chain(0));
  mock.method(VenueRescheduleCheckout, "countDocuments", () => chain(0));
  mock.method(EventCenterRefund, "countDocuments", () => chain(0));
  mock.method(BookingOperations, "find", () => chain([]));
  mock.method(History, "find", () => chain([]));
  mock.method(Booking, "find", () => chain([]));

  let activityEntry = null;
  mock.method(recordAudit, "recordVenueActivity", async (payload) => {
    activityEntry = payload;
  });

  const saved = await archiveVenue(String(cleanVenue._id), String(cleanVenue.createdBy), {
    reasons: ["  I'm no longer able to host.  ", ""],
  });

  assert.equal(saved.status, "UNLISTED");
  assert.ok(saved.archivedAt instanceof Date);
  assert.equal(String(saved.archivedBy), String(cleanVenue.createdBy));
  assert.deepEqual(saved.archiveReasons, ["I'm no longer able to host."]);
  assert.equal(cleanVenue.saveCalls, 1);
  assert.equal(activityEntry.action, "VENUE_ARCHIVED");
  assert.equal(activityEntry.reason, "I'm no longer able to host.");
});

test("management getListings separates archived venues and updateListingStatus blocks edits to archived venues", async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: "507f1f77bcf86cd799439099", roles: ["super_admin"] };
    req.managementStaff = { role: "super_admin", dataRestrictions: [] };
    next();
  });
  app.get("/api/admin/listings", getListings);
  app.patch("/api/admin/listings/:type/:id/status", updateListingStatus);

  mock.method(geo, "recordFilter", async () => ({}));
  mock.method(geo, "isGlobal", () => true);

  let capturedQuery = null;
  mock.method(Venue, "aggregate", async () => [
    { summary: [{ total: 5, activeTotal: 3, archived: 2, listed: 2, actionRequired: 0, inProgress: 1, unlisted: 0, instantBooking: 3, reviewBooking: 0, totalCapacity: 500, views: 10, clicks: 2, reach: 5, wishlists: 1, shares: 0, pendingInquiries: 0, bookings: 4, revenue: 1000 }], categories: [] },
  ]);
  mock.method(Venue, "find", (q) => {
    capturedQuery = q;
    return chain([{ _id: "v1", venueName: "Archived Hall", status: "UNLISTED", archivedAt: new Date() }]);
  });
  mock.method(Venue, "countDocuments", async () => 1);

  const deletedRes = await request(app)
    .get("/api/admin/listings")
    .query({ type: "event-center", archived: "only", status: "LISTED", sort: "recently_archived" });

  assert.equal(deletedRes.status, 200);
  assert.deepEqual(capturedQuery.archivedAt, { $ne: null });
  assert.equal(capturedQuery.status, undefined);
  assert.equal(deletedRes.body.data.metrics.eventCenters.total, 3);
  assert.equal(deletedRes.body.data.metrics.eventCenters.archived, 2);

  const activeRes = await request(app)
    .get("/api/admin/listings")
    .query({ type: "event-center", archived: "active" });
  assert.equal(activeRes.status, 200);
  assert.equal(capturedQuery.archivedAt, null);

  mock.method(Venue, "findById", async () => makeVenueDoc({ archivedAt: new Date(), status: "UNLISTED" }));
  const patchRes = await request(app)
    .patch("/api/admin/listings/event-center/507f1f77bcf86cd799439022/status")
    .send({ status: "LISTED" });

  assert.equal(patchRes.status, 409);
  assert.match(patchRes.body.message, /removed by the organiser/i);
});

test("archived event centers are excluded from organiser listing stats and blocked from new invites and inquiries", async () => {
  const hostId = "507f1f77bcf86cd799439011";
  const venueId = "507f1f77bcf86cd799439022";
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: hostId, email: "host@example.com", roles: ["organiser"] };
    next();
  });
  app.get("/api/organiser/listing-stats", getOrganiserListingStats);
  app.post("/api/co-organisers/invite", inviteCoOrganiser);
  app.post("/api/staff/invite", inviteStaff);
  app.post("/api/messages", sendMessage);

  // 1. Organiser listing stats filters archivedAt: null
  let centerQuery = null;
  mock.method(Event, "find", () => chain([]));
  mock.method(Venue, "find", (q) => {
    centerQuery = q;
    return chain([]);
  });
  const statsRes = await request(app).get("/api/organiser/listing-stats");
  assert.equal(statsRes.status, 200);
  assert.equal(centerQuery.archivedAt, null);

  // 2. Co-organiser and staff invites reject archived EventCenter with 409
  mock.restoreAll();
  const archivedVenue = makeVenueDoc({ archivedAt: new Date() });
  mock.method(User, "findById", () => chain({ firstName: "Host", surname: "User", email: "host@example.com" }));
  mock.method(User, "findOne", () => chain(null));
  mock.method(CoOrganiserInvitation, "findOne", () => chain(null));
  mock.method(Venue, "findOne", () => chain(archivedVenue));
  mock.method(Venue, "findById", () => chain(archivedVenue));

  const coRes = await request(app).post("/api/co-organisers/invite").send({
    coOrganiserEmail: "co@example.com",
    listings: [{ listingId: venueId, listingType: "EventCenter" }],
    permissions: ["VIEW_CALENDAR"],
  });
  assert.equal(coRes.status, 409);
  assert.match(coRes.body.message, /cannot accept new co-organisers/i);

  const staffRes = await request(app).post("/api/staff/invite").send({
    staffEmail: "staff@example.com",
    listings: [{ listingId: venueId, listingType: "EventCenter" }],
    permissions: ["CHECK_IN"],
  });
  assert.equal(staffRes.status, 409);
  assert.match(staffRes.body.message, /cannot accept new staff/i);

  // 3. New inquiry message against archived EventCenter returns 409
  const msgRes = await request(app).post("/api/messages").send({
    content: "Is this hall available?",
    contextType: "EventCenter",
    contextId: venueId,
  });
  assert.equal(msgRes.status, 409);
  assert.match(msgRes.body.message, /no longer accepting new inquiries/i);
});
