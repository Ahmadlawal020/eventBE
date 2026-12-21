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
const EventMedia = require("../models/client/eventMedia.schema");
const StaffInvitation = require("../models/client/staffInvitation.schema");
const VenueReview = require("../models/client/venueReview.schema");
const BookingAttendance = require("../models/client/bookingAttendance.schema");
const ManualBookingCheckIn = require("../models/client/manualBookingCheckIn.schema");
const { Behavior: DiscoveryBehavior } = require("../models/client/discovery.schema");
const Ticket = require("../models/client/eventTicketType.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const EventRefund = require("../models/client/eventRefund.schema");
const UserEventTicket = require("../models/client/userEventTicket.schema");
const recordAudit = require("../services/recordAudit.service");
const geo = require("../services/management/geography.service");

const { getVenueRemovalEligibility, archiveVenue, removeVenue } = require("../services/venueLifecycle.service");
const { deleteEventCenter, updateEventCenter } = require("../controllers/client/eventCenter.controller");
const { deleteEvent } = require("../controllers/client/event.controller");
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

function createRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

test("removeVenue permanently deletes unused IN_PROGRESS draft EventCenter and cleans up media/references", async () => {
  const draftVenue = makeVenueDoc({ status: "IN_PROGRESS" });
  mock.method(mongoose.connection, "transaction", async (fn) => fn({ id: "tx" }));
  mock.method(Venue, "findById", () => chain(draftVenue));
  mock.method(Booking, "exists", () => chain(null));
  mock.method(EventCenterRefund, "exists", () => chain(null));
  mock.method(BookingOperations, "exists", () => chain(null));
  mock.method(History, "exists", () => chain(null));
  mock.method(VenueRescheduleCheckout, "exists", () => chain(null));
  mock.method(VenueReview, "exists", () => chain(null));
  mock.method(BookingAttendance, "exists", () => chain(null));
  mock.method(ManualBookingCheckIn, "exists", () => chain(null));

  let mediaUpdate = null;
  mock.method(EventMedia, "updateMany", async (filter, update) => {
    mediaUpdate = { filter, update };
    return { modifiedCount: 2 };
  });
  let coInvitePull = null;
  mock.method(CoOrganiserInvitation, "updateMany", async (filter, update) => {
    coInvitePull = { filter, update };
    return { modifiedCount: 1 };
  });
  let staffInvitePull = null;
  mock.method(StaffInvitation, "updateMany", async (filter, update) => {
    staffInvitePull = { filter, update };
    return { modifiedCount: 1 };
  });
  let wishlistPull = null;
  mock.method(User, "updateMany", async (filter, update) => {
    wishlistPull = { filter, update };
    return { modifiedCount: 1 };
  });
  let discoveryDelete = null;
  mock.method(DiscoveryBehavior, "deleteMany", async (filter) => {
    discoveryDelete = filter;
    return { deletedCount: 1 };
  });

  let deleteFilter = null;
  mock.method(Venue, "deleteOne", async (filter) => {
    deleteFilter = filter;
    return { deletedCount: 1 };
  });
  let auditCalls = 0;
  mock.method(recordAudit, "recordVenueActivity", async () => {
    auditCalls += 1;
  });

  const result = await removeVenue(String(draftVenue._id), String(draftVenue.createdBy));
  assert.equal(result.deleted, true);
  assert.equal(result.archived, false);
  assert.equal(result.venueId, String(draftVenue._id));
  assert.equal(result.mediaCleanupQueued, 2);
  assert.equal(draftVenue.saveCalls, 0);
  assert.equal(auditCalls, 0);
  assert.equal(String(deleteFilter._id), String(draftVenue._id));
  assert.equal(deleteFilter.status, "IN_PROGRESS");
  assert.equal(mediaUpdate.update.$set.eventCenterId, null);
  assert.ok(mediaUpdate.update.$set.cleanupAfter instanceof Date);
  assert.deepEqual(coInvitePull.update, { $pull: { listings: { listingId: draftVenue._id } } });
  assert.deepEqual(staffInvitePull.update, { $pull: { listings: { listingId: draftVenue._id } } });
  assert.deepEqual(wishlistPull.update, { $pull: { wishlistEventCenters: draftVenue._id } });
  assert.deepEqual(discoveryDelete, { entityType: "EventCenter", entityId: draftVenue._id });
});

test("removeVenue rejects IN_PROGRESS draft EventCenter with booking history or legal hold", async () => {
  const draftWithHistory = makeVenueDoc({ status: "IN_PROGRESS" });
  mock.method(mongoose.connection, "transaction", async (fn) => fn({ id: "tx" }));
  mock.method(Venue, "findById", () => chain(draftWithHistory));
  mock.method(Booking, "exists", () => chain({ _id: "b1" }));
  mock.method(EventCenterRefund, "exists", () => chain(null));
  mock.method(BookingOperations, "exists", () => chain(null));
  mock.method(History, "exists", () => chain(null));
  mock.method(VenueRescheduleCheckout, "exists", () => chain(null));
  mock.method(VenueReview, "exists", () => chain(null));
  mock.method(BookingAttendance, "exists", () => chain(null));
  mock.method(ManualBookingCheckIn, "exists", () => chain(null));

  let deleteCalls = 0;
  mock.method(Venue, "deleteOne", async () => {
    deleteCalls += 1;
    return { deletedCount: 1 };
  });

  await assert.rejects(
    removeVenue(String(draftWithHistory._id), String(draftWithHistory.createdBy)),
    (err) => err.statusCode === 409 && /unused drafts/i.test(err.message),
  );
  assert.equal(deleteCalls, 0);

  mock.restoreAll();
  const heldDraft = makeVenueDoc({ status: "IN_PROGRESS", legalHold: { active: true } });
  mock.method(mongoose.connection, "transaction", async (fn) => fn({ id: "tx" }));
  mock.method(Venue, "findById", () => chain(heldDraft));
  mock.method(Venue, "deleteOne", async () => {
    deleteCalls += 1;
    return { deletedCount: 1 };
  });

  await assert.rejects(
    removeVenue(String(heldDraft._id), String(heldDraft.createdBy)),
    (err) => err.statusCode === 409 && /legal hold/i.test(err.message),
  );
  assert.equal(deleteCalls, 0);
});

test("removeVenue archives non-draft EventCenter without hard deletion", async () => {
  const listedVenue = makeVenueDoc({ status: "LISTED" });
  mock.method(mongoose.connection, "transaction", async (fn) => fn({ id: "tx" }));
  mock.method(Venue, "findById", () => chain(listedVenue));
  mock.method(Booking, "countDocuments", () => chain(0));
  mock.method(VenueRescheduleCheckout, "countDocuments", () => chain(0));
  mock.method(EventCenterRefund, "countDocuments", () => chain(0));
  mock.method(BookingOperations, "find", () => chain([]));
  mock.method(History, "find", () => chain([]));
  mock.method(Booking, "find", () => chain([]));
  mock.method(recordAudit, "recordVenueActivity", async () => {});

  let deleteCalls = 0;
  mock.method(Venue, "deleteOne", async () => {
    deleteCalls += 1;
    return { deletedCount: 1 };
  });

  const result = await removeVenue(String(listedVenue._id), String(listedVenue.createdBy), {
    reasons: ["Closing venue"],
  });
  assert.equal(result.deleted, false);
  assert.equal(result.archived, true);
  assert.equal(listedVenue.saveCalls, 1);
  assert.equal(deleteCalls, 0);
});

test("deleteEventCenter controller returns deleted flag for drafts and archived flag for non-drafts", async () => {
  const lifecycle = require("../services/venueLifecycle.service");
  mock.method(lifecycle, "removeVenue", async () => ({
    deleted: true,
    archived: false,
    venueId: "507f1f77bcf86cd799439022",
    mediaCleanupQueued: 0,
  }));

  const draftRes = createRes();
  await deleteEventCenter(
    { params: { id: "507f1f77bcf86cd799439022" }, user: { id: "507f1f77bcf86cd799439011" }, body: {} },
    draftRes,
  );
  assert.equal(draftRes.statusCode, 200);
  assert.equal(draftRes.body.deleted, true);

  mock.restoreAll();
  mock.method(lifecycle, "removeVenue", async () => ({
    deleted: false,
    archived: true,
    venue: { _id: "507f1f77bcf86cd799439022" },
  }));
  const liveRes = createRes();
  await deleteEventCenter(
    { params: { id: "507f1f77bcf86cd799439022" }, user: { id: "507f1f77bcf86cd799439011" }, body: { reasons: ["Done"] } },
    liveRes,
  );
  assert.equal(liveRes.statusCode, 200);
  assert.equal(liveRes.body.archived, true);
});

test("updateEventCenter rejects downgrading a published EventCenter back to IN_PROGRESS", async () => {
  const venueId = new mongoose.Types.ObjectId("507f1f77bcf86cd799439022");
  const ownerId = new mongoose.Types.ObjectId("507f1f77bcf86cd799439011");
  mock.method(Venue, "findById", async () => makeVenueDoc({ _id: venueId, createdBy: ownerId, status: "LISTED" }));

  const res = createRes();
  await updateEventCenter(
    { params: { id: String(venueId) }, user: { id: String(ownerId) }, body: { status: "IN_PROGRESS" } },
    res,
  );
  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /cannot return to draft/i);
});

test("deleteEvent permanently deletes unused IN_PROGRESS draft Event and blocks drafts with tickets or legal hold", async () => {
  const eventId = new mongoose.Types.ObjectId("507f1f77bcf86cd799439044");
  const ownerId = new mongoose.Types.ObjectId("507f1f77bcf86cd799439011");
  const draftEvent = { _id: eventId, createdBy: ownerId, status: "IN_PROGRESS", legalHold: { active: false } };

  mock.method(Event, "findById", async () => draftEvent);
  mock.method(mongoose.connection, "transaction", async (fn) => fn({ id: "tx" }));
  mock.method(Event, "findOneAndUpdate", async () => draftEvent);
  mock.method(EventBooking, "exists", () => chain(null));
  mock.method(EventRefund, "exists", () => chain(null));
  mock.method(UserEventTicket, "exists", () => chain(null));

  let ticketDeleteFilter = null;
  mock.method(Ticket, "deleteMany", async (filter) => {
    ticketDeleteFilter = filter;
    return { deletedCount: 2 };
  });
  let mediaUpdate = null;
  mock.method(EventMedia, "updateMany", async (filter, update) => {
    mediaUpdate = { filter, update };
    return { modifiedCount: 1 };
  });
  let coInvitePull = null;
  mock.method(CoOrganiserInvitation, "updateMany", async (filter, update) => {
    coInvitePull = { filter, update };
    return { modifiedCount: 0 };
  });
  let staffInvitePull = null;
  mock.method(StaffInvitation, "updateMany", async (filter, update) => {
    staffInvitePull = { filter, update };
    return { modifiedCount: 0 };
  });
  let wishlistPull = null;
  mock.method(User, "updateMany", async (filter, update) => {
    wishlistPull = { filter, update };
    return { modifiedCount: 0 };
  });
  let discoveryDelete = null;
  mock.method(DiscoveryBehavior, "deleteMany", async (filter) => {
    discoveryDelete = filter;
    return { deletedCount: 0 };
  });
  let eventDeleteFilter = null;
  mock.method(Event, "deleteOne", async (filter) => {
    eventDeleteFilter = filter;
    return { deletedCount: 1 };
  });

  const okRes = createRes();
  await deleteEvent({ params: { id: String(eventId) }, user: { id: String(ownerId) } }, okRes);
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.body.deleted, true);
  assert.deepEqual(ticketDeleteFilter, { eventId: String(eventId) });
  assert.equal(mediaUpdate.update.$set.eventId, null);
  assert.ok(mediaUpdate.update.$set.cleanupAfter instanceof Date);
  assert.deepEqual(coInvitePull.update, { $pull: { listings: { listingId: String(eventId) } } });
  assert.deepEqual(staffInvitePull.update, { $pull: { listings: { listingId: String(eventId) } } });
  assert.deepEqual(wishlistPull.update, { $pull: { wishlistEvents: String(eventId) } });
  assert.deepEqual(discoveryDelete, { entityType: "Event", entityId: String(eventId) });
  assert.deepEqual(eventDeleteFilter, { _id: String(eventId) });

  // Reject draft with issued UserEventTicket
  mock.restoreAll();
  mock.method(Event, "findById", async () => draftEvent);
  mock.method(mongoose.connection, "transaction", async (fn) => fn({ id: "tx" }));
  mock.method(Event, "findOneAndUpdate", async () => draftEvent);
  mock.method(EventBooking, "exists", () => chain(null));
  mock.method(EventRefund, "exists", () => chain(null));
  mock.method(UserEventTicket, "exists", () => chain({ _id: "uet-1" }));
  let blockedDeleteCalls = 0;
  mock.method(Event, "deleteOne", async () => {
    blockedDeleteCalls += 1;
    return { deletedCount: 1 };
  });

  const ticketBlockedRes = createRes();
  await deleteEvent({ params: { id: String(eventId) }, user: { id: String(ownerId) } }, ticketBlockedRes);
  assert.equal(ticketBlockedRes.statusCode, 409);
  assert.equal(blockedDeleteCalls, 0);

  // Reject draft under legal hold
  mock.restoreAll();
  const heldEvent = { _id: eventId, createdBy: ownerId, status: "IN_PROGRESS", legalHold: { active: true } };
  mock.method(Event, "findById", async () => heldEvent);
  mock.method(mongoose.connection, "transaction", async (fn) => fn({ id: "tx" }));
  mock.method(Event, "findOneAndUpdate", async () => heldEvent);
  mock.method(Event, "deleteOne", async () => {
    blockedDeleteCalls += 1;
    return { deletedCount: 1 };
  });

  const holdBlockedRes = createRes();
  await deleteEvent({ params: { id: String(eventId) }, user: { id: String(ownerId) } }, holdBlockedRes);
  assert.equal(holdBlockedRes.statusCode, 409);
  assert.match(holdBlockedRes.body.message, /legal hold/i);
  assert.equal(blockedDeleteCalls, 0);
});
