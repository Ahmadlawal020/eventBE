process.env.NODE_ENV = "test";
process.env.QR_SIGNING_SECRET =
  process.env.QR_SIGNING_SECRET || "test-only-qr-secret-for-unit-spec-32b";

const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const EventCenter = require("../models/client/eventCenter.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const VenueRescheduleCheckout = require("../models/client/venueRescheduleCheckout.schema");
const VenuePayout = require("../models/client/venuePayout.schema");
const BookingHistory = require("../models/client/bookingHistory.schema");
const User = require("../models/client/user.schema");

const { processVenueRefund, processVenueRefunds } = require("../services/venueRefund.service");
const { completePayment } = require("../services/checkoutSafety.service");
const { cancelVenueBooking } = require("../services/venueLifecycle.service");
const paystackProto = require("../services/payment/adapters/paystack.adapter").prototype;
const EventCenterSettings = require("../models/management/eventCenterSettings.schema");
const eventCenterController = require("../controllers/client/eventCenter.controller");
const eventCenterTicketController = require("../controllers/client/eventCenterTicket.controller");
const reschedulesController = require("../controllers/management/eventCenterReschedules.controller");

function createRes() {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    set(key, val) {
      this.headers[key] = val;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

function chainQuery(value) {
  const q = {
    session: () => q,
    select: () => q,
    populate: () => q,
    sort: () => q,
    limit: () => q,
    lean: async () => value,
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
  };
  return q;
}

test("Paystack refund boundary: processVenueRefunds auto-refunds unaccepted REVIEW escrow bookings ONLY and skips split payments & reschedule top-ups", async (t) => {
  const reviewBookingId = new mongoose.Types.ObjectId();
  const buyerId = new mongoose.Types.ObjectId();
  let refundPaymentCalls = 0;

  t.after(() => mock.restoreAll());
  mock.method(paystackProto, "refundPayment", async () => {
    refundPaymentCalls += 1;
    return { id: "rf_rev_1", amount: 5000000, currency: "NGN", status: "processed" };
  });
  mock.method(mongoose.connection, "transaction", (fn) => fn({}));
  mock.method(require("../services/eventCenterRefundNotifications.service"), "queueNotices", async () => {});

  // 1. Verify VenueRescheduleCheckout enforces the ESCROW-only filter and skips split reschedules
  let attemptQueried = false;
  mock.method(VenueRescheduleCheckout, "findOneAndUpdate", async (filter) => {
    attemptQueried = true;
    assert.ok(Array.isArray(filter.$and));
    assert.ok(
      filter.$and.some(
        (clause) => Array.isArray(clause.$or) && clause.$or.some((c) => c.settlementModel === "ESCROW"),
      ),
    );
    return null;
  });
  await processVenueRefund(new mongoose.Types.ObjectId(), VenueRescheduleCheckout);
  assert.equal(attemptQueried, true);
  assert.equal(refundPaymentCalls, 0);

  // 2. Verify processVenueRefunds queries ONLY ESCROW bookings/reschedules (skipping split payments)
  let capturedFindFilter = null;
  mock.method(EventCenterBooking, "find", (filter) => {
    capturedFindFilter = filter;
    return chainQuery([{ _id: reviewBookingId }]);
  });
  mock.method(VenueRescheduleCheckout, "find", () => chainQuery([]));
  mock.method(EventCenterBooking, "countDocuments", async () => 2);
  mock.method(EventCenterBooking, "findOneAndUpdate", async (filter) => {
    // Must enforce empty/null checkoutSubaccount at lease claim time
    assert.ok(Array.isArray(filter.$and));
    return {
      _id: reviewBookingId,
      buyer: buyerId,
      bookingMode: "REVIEW",
      checkoutSubaccount: undefined,
      paymentReference: "MNS-REV-ESCROW-1",
      totalPrice: { amount: 50000, currency: "NGN" },
      refund: { state: "QUEUED", amountMinor: 5000000 },
    };
  });
  let finalUpdate = null;
  let updateCall = 0;
  mock.method(EventCenterBooking, "updateOne", async (_filter, update) => {
    updateCall += 1;
    if (updateCall === 2) finalUpdate = update;
    return { modifiedCount: 1 };
  });

  const outcome = await processVenueRefunds();
  assert.ok(Array.isArray(capturedFindFilter.$and));
  assert.ok(capturedFindFilter.$and.some((clause) => Array.isArray(clause.$or) && clause.$or.some((c) => c.settlementModel === "ESCROW")));
  assert.equal(capturedFindFilter["cancellation.refundMode"].$ne, "DIRECT");
  assert.equal(outcome.processed, 1);
  assert.equal(outcome.awaitingManualRefund, 2);
  assert.equal(refundPaymentCalls, 1);
  assert.equal(finalUpdate.$set.paymentStatus, "REFUNDED");
  assert.equal(finalUpdate.$set.paymentResolutionRequired, false);
});

test("completePayment conflict queues Paystack refund ONLY for unaccepted REVIEW escrow and routes split INSTANT conflict to manual resolution", async (t) => {
  t.after(() => mock.restoreAll());
  mock.method(mongoose.connection, "transaction", (fn) => fn({}));
  mock.method(EventCenter, "findById", () => chainQuery({ _id: new mongoose.Types.ObjectId(), status: "UNLISTED", availability: {} }));
  mock.method(EventCenter, "updateOne", async () => ({ modifiedCount: 1 }));
  const events = [];
  mock.method(require("../services/venueBookingEvents.service"), "recordVenueEvent", async (_b, _action, _actor, _s, extra) => {
    events.push(extra?.reason || "");
  });

  const futureDate = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);

  // Case A: Split INSTANT booking conflict -> NO Paystack refund queued, manual resolution required
  const instantBooking = {
    _id: new mongoose.Types.ObjectId(),
    buyer: new mongoose.Types.ObjectId(),
    organiser: new mongoose.Types.ObjectId(),
    eventCenter: new mongoose.Types.ObjectId(),
    bookingMode: "INSTANT",
    checkoutSubaccount: "ACCT_split_123",
    bookingUnit: "day",
    selectedDates: [{ date: futureDate }],
    status: "ACTIVE",
    paymentStatus: "PENDING",
    paymentReference: "MNS-INSTANT-CONFLICT",
    totalPrice: { amount: 100000, currency: "NGN" },
    save: async function () { return this; },
  };
  mock.method(EventCenterBooking, "findOne", () => chainQuery(instantBooking));

  const instantRes = await completePayment(
    "MNS-INSTANT-CONFLICT",
    { reference: "MNS-INSTANT-CONFLICT", status: "success", amount: 10000000, currency: "NGN" },
    { kind: "EVENT_CENTER" },
  );
  assert.equal(instantRes.conflict, true);
  assert.equal(instantBooking.status, "CANCELLED");
  assert.equal(instantBooking.paymentResolutionRequired, true);
  assert.equal(instantBooking.refund, undefined);
  assert.match(events[0], /manual refund/i);

  // Case B: Unaccepted REVIEW booking conflict (no subaccount split) -> Paystack refund QUEUED
  const reviewBooking = {
    ...instantBooking,
    _id: new mongoose.Types.ObjectId(),
    bookingMode: "REVIEW",
    checkoutSubaccount: undefined,
    status: "ACTIVE",
    paymentStatus: "PENDING",
    paymentResolutionRequired: false,
    paymentReference: "MNS-REVIEW-CONFLICT",
    refund: undefined,
    save: async function () { return this; },
  };
  EventCenterBooking.findOne.mock.mockImplementation(() => chainQuery(reviewBooking));

  const reviewRes = await completePayment(
    "MNS-REVIEW-CONFLICT",
    { reference: "MNS-REVIEW-CONFLICT", status: "success", amount: 10000000, currency: "NGN" },
    { kind: "EVENT_CENTER" },
  );
  assert.equal(reviewRes.conflict, true);
  assert.equal(reviewBooking.paymentResolutionRequired, true);
  assert.equal(reviewBooking.refund?.state, "PENDING_APPROVAL");
  assert.equal(reviewBooking.refund?.amountMinor, 10000000);
});

test("createEventCenter persists weekendPrice with synced unit, arrival/space details, and logs VENUE_CREATED activity", async (t) => {
  t.after(() => mock.restoreAll());
  const ownerId = new mongoose.Types.ObjectId();

  mock.method(mongoose.connection, "transaction", (fn) => fn({}));
  mock.method(EventCenterSettings, "findOneAndUpdate", () =>
    chainQuery(new EventCenterSettings().toObject()),
  );
  mock.method(require("../services/venueMedia.service"), "attachVenueMedia", async () => {});

  let savedDoc = null;
  mock.method(EventCenter.prototype, "save", async function () {
    savedDoc = this;
    return this;
  });

  const activities = [];
  mock.method(require("../services/recordAudit.service"), "recordVenueActivity", async (payload) => {
    activities.push(payload);
  });

  const req = {
    user: { id: String(ownerId) },
    body: {
      isDraft: true,
      venueName: "Grand Royale Hall",
      venueType: "Banquet Hall",
      hallType: "Indoor",
      venueSetting: "Urban",
      totalArea: 850,
      yearEstablished: 2021,
      oneLiner: "Luxury banquet hall in Lekki",
      basePrice: { amount: 250000, unit: "hour" },
      weekendPrice: { amount: 300000, unit: "day" },
      safetyConsiderations: ["Steps at main entrance"],
      checkIn: { isFlexible: false, start: "09:00", end: "12:00" },
      checkOut: { time: "22:00" },
      handoverDetails: "Meet facility manager at Gate B",
      loadingDockDetails: "Rear service bay",
      yourSpace: { legacy: true },
      arrivalGuide: { legacy: true },
    },
  };
  const res = createRes();

  await eventCenterController.createEventCenter(req, res);
  assert.equal(res.statusCode, 201);
  assert.ok(savedDoc);
  assert.equal(savedDoc.basePrice.currency, "NGN");
  assert.equal(savedDoc.weekendPrice.amount, 300000);
  assert.equal(savedDoc.weekendPrice.unit, "hour");
  assert.equal(savedDoc.weekendPrice.currency, "NGN");
  assert.equal(savedDoc.hallType, "Indoor");
  assert.equal(savedDoc.handoverDetails, "Meet facility manager at Gate B");
  assert.deepEqual(Array.from(savedDoc.safetyConsiderations), ["Steps at main entrance"]);
  assert.equal(activities.length, 1);
  assert.equal(activities[0].action, "VENUE_CREATED");
});

test("createTicket allows venue owner self-bookings to proceed past ownership check", async (t) => {
  t.after(() => mock.restoreAll());
  const ownerId = new mongoose.Types.ObjectId();
  const venueId = new mongoose.Types.ObjectId();

  mock.method(User, "findById", async () => ({
    _id: ownerId,
    firstName: "Amina",
    surname: "Bello",
    email: "amina@example.com",
  }));
  mock.method(EventCenter, "findById", async () => ({
    _id: venueId,
    createdBy: ownerId,
    status: "LISTED",
    bookingSettings: "INSTANT",
    basePrice: { amount: 50000, unit: "day", currency: "NGN" },
  }));
  mock.method(EventCenterBooking, "findOne", () => chainQuery(null));
  mock.method(
    require("../models/management/eventCenterSettings.schema"),
    "getSingleton",
    async () => ({ booking: { instantBookingEnabled: false, reviewBookingEnabled: true } }),
  );

  const req = {
    user: { id: String(ownerId) },
    body: {
      eventCenterId: String(venueId),
      bookingUnit: "day",
      selectedDates: [{ date: "2027-02-10" }],
    },
  };
  const res = createRes();

  await eventCenterTicketController.createTicket(req, res);
  assert.doesNotMatch(res.body?.message || "", /cannot book your own event center/i);
  assert.match(res.body?.message || "", /instant booking is currently disabled/i);
});

test("verifyPayment immediately expires and releases a declined pending venue booking", async (t) => {
  t.after(() => mock.restoreAll());
  const buyerId = new mongoose.Types.ObjectId();
  const bookingId = new mongoose.Types.ObjectId();
  const reference = "MNS-DECLINED-001";

  mock.method(EventCenterBooking, "findOne", () =>
    chainQuery({
      _id: bookingId,
      buyer: buyerId,
      paymentReference: reference,
      paymentStatus: "PENDING",
      status: "ACTIVE",
    }),
  );
  mock.method(
    require("../services/payment/adapters/paystack.adapter").prototype,
    "verifyPayment",
    async () => ({ reference, status: "failed", amount: 5000000, currency: "NGN" }),
  );
  let expireArgs = null;
  mock.method(
    require("../services/venueCheckout.service"),
    "expireVenueCheckout",
    async (id, opts) => {
      expireArgs = { id, opts };
      return true;
    },
  );

  const res = createRes();
  await eventCenterTicketController.verifyPayment(
    { user: { id: String(buyerId) }, params: { reference } },
    res,
  );

  assert.equal(res.statusCode, 409);
  assert.equal(res.body?.success, false);
  assert.equal(res.body?.paymentFailed, true);
  assert.equal(res.body?.clearPending, true);
  assert.equal(res.body?.data, undefined);
  assert.equal(String(expireArgs?.id), String(bookingId));
  assert.equal(expireArgs?.opts?.force, true);
});

test("cancelVenueBooking with adminOverride cancels overdue PENDING_REVIEW bookings without 409, avoids Staff ID in User ref, and notifies both buyer and host", async (t) => {
  t.after(() => mock.restoreAll());
  mock.method(mongoose.connection, "transaction", (fn) => fn({}));

  const bookingId = new mongoose.Types.ObjectId();
  const buyerId = new mongoose.Types.ObjectId();
  const organiserId = new mongoose.Types.ObjectId();
  const venueId = new mongoose.Types.ObjectId();

  const overdueBooking = {
    _id: bookingId,
    buyer: buyerId,
    organiser: organiserId,
    eventCenter: venueId,
    bookingMode: "REVIEW",
    checkoutSubaccount: undefined,
    bookingUnit: "day",
    status: "PENDING_REVIEW",
    paymentStatus: "COMPLETED",
    paymentReference: "MNS-OVERDUE-REV",
    reviewDeadline: new Date(Date.now() - 3600_000), // 1 hour overdue
    selectedDates: [{ date: new Date(Date.now() + 5 * 86400000) }],
    totalPrice: { amount: 75000, currency: "NGN" },
    guestDetails: { fullName: "Tunde Bakare" },
    save: async function () { return this; },
  };

  mock.method(EventCenterBooking, "findById", () => chainQuery(overdueBooking));
  mock.method(VenuePayout, "findOne", () => chainQuery(null));
  mock.method(EventCenter, "updateOne", async () => ({ modifiedCount: 1 }));
  mock.method(EventCenter, "findById", () => chainQuery({ _id: venueId, venueName: "Civic Grand", coOrganisers: [] }));

  let historyRecord = null;
  mock.method(BookingHistory, "create", async (docs) => {
    historyRecord = docs[0];
    return docs;
  });

  let queuedNotices = [];
  mock.method(require("../services/eventCenterRefundNotifications.service"), "queueNotices", async (notices) => {
    queuedNotices = notices;
  });

  await cancelVenueBooking(bookingId, {
    actor: null,
    mode: "decline",
    reason: "Cancelled by support after deadline",
    adminOverride: true,
  });

  assert.equal(overdueBooking.status, "CANCELLED");
  assert.equal(overdueBooking.cancellation.actor, undefined);
  assert.equal(overdueBooking.refund?.state, "PENDING_APPROVAL");
  assert.equal(historyRecord.performedBy, null);
  assert.equal(historyRecord.actorRole, "ADMIN");
  assert.equal(queuedNotices.length, 2);
  assert.ok(queuedNotices.some((n) => String(n.recipient) === String(buyerId)));
  assert.ok(queuedNotices.some((n) => String(n.recipient) === String(organiserId)));
});

test("Admin forceDeclineReschedule records BookingHistory, VenueActivity, and buyer/host notifications", async (t) => {
  t.after(() => mock.restoreAll());
  mock.method(mongoose.connection, "transaction", (fn) => fn({}));

  const bookingId = new mongoose.Types.ObjectId();
  const buyerId = new mongoose.Types.ObjectId();
  const organiserId = new mongoose.Types.ObjectId();
  const venueId = new mongoose.Types.ObjectId();

  const bookingDoc = {
    _id: bookingId,
    buyer: buyerId,
    organiser: organiserId,
    eventCenter: venueId,
    bookingUnit: "day",
    selectedDates: [{ date: new Date(Date.now() + 14 * 86400000) }],
    totalPrice: { amount: 120000, currency: "NGN" },
    guestDetails: { fullName: "Zainab Musa" },
    rescheduleRequest: {
      id: "req-123",
      status: "PENDING",
      requestedAt: new Date(),
    },
    save: async function () { return this; },
  };

  mock.method(EventCenterBooking, "findById", () => Object.assign(Promise.resolve(bookingDoc), { session: () => Promise.resolve(bookingDoc) }));
  mock.method(EventCenter, "findById", () => chainQuery({ _id: venueId, venueName: "Emerald Atrium", coOrganisers: [] }));

  let historyLogged = null;
  mock.method(BookingHistory, "create", async (docs) => {
    historyLogged = docs[0];
    return docs;
  });
  let venueActivityLogged = null;
  mock.method(require("../services/recordAudit.service"), "recordVenueActivity", async (payload) => {
    venueActivityLogged = payload;
  });
  let noticesQueued = [];
  mock.method(require("../services/eventCenterRefundNotifications.service"), "queueNotices", async (notices) => {
    noticesQueued = notices;
  });
  mock.method(require("../services/management/adminAudit.service"), "recordAdminAction", async () => {});

  const req = {
    params: { bookingId: String(bookingId) },
    body: { reason: "Dates unavailable due to maintenance" },
    user: { id: String(new mongoose.Types.ObjectId()), email: "admin@munasaba.com" },
  };
  const res = createRes();

  await reschedulesController.forceDeclineReschedule(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(bookingDoc.rescheduleRequest.status, "DECLINED");
  assert.equal(historyLogged.action, "RESCHEDULE_DECLINED");
  assert.equal(historyLogged.actorRole, "ADMIN");
  assert.equal(venueActivityLogged.action, "RESCHEDULE_DECLINED");
  assert.equal(noticesQueued.length, 2);
});
