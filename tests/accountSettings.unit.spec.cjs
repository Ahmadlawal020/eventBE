process.env.NODE_ENV = "test";
process.env.QR_SIGNING_SECRET = "test-only-secret";
process.env.ACCESS_TOKEN_SECRET = "test-access-secret";
process.env.REFRESH_TOKEN_SECRET = "test-refresh-secret";

const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const express = require("express");
const request = require("supertest");

const User = require("../models/client/user.schema");
const IdentityVerification = require("../models/client/identityVerification.schema");
const Event = require("../models/client/event.schema");
const EventCenter = require("../models/client/eventCenter.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const UserEventTicket = require("../models/client/userEventTicket.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const EventRefund = require("../models/client/eventRefund.schema");
const EventCenterRefund = require("../models/client/eventCenterRefund.schema");
const VenuePayout = require("../models/client/venuePayout.schema");
const EventPayout = require("../models/client/eventPayout.schema");
const TicketTransferRequest = require("../models/client/ticketTransferRequest.schema");
const ReferralEarning = require("../models/client/referralEarning.schema");
const ReferralPayout = require("../models/client/referralPayout.schema");
const EventCenterSettings = require("../models/management/eventCenterSettings.schema");
const eventCenterController = require("../controllers/client/eventCenter.controller");
const eventController = require("../controllers/client/event.controller");
const otpService = require("../services/otp.service");
const {
  updateUser,
  verifyChangeEmailOTP,
} = require("../controllers/client/userProfile.controller");
const { handleLogin } = require("../controllers/client/auth.controller");
const { evaluateUserAccountClosure } = require("../services/accountClosure.service");

afterEach(() => mock.restoreAll());

function buildApp(userId = "507f1f77bcf86cd799439011") {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: userId };
    next();
  });
  app.patch("/api/user-info/:id", updateUser);
  app.post("/api/user-info/change-email/verify", verifyChangeEmailOTP);
  app.post("/api/auth/login", handleLogin);
  app.use((err, _req, res, _next) => {
    res.status(500).json({ message: err.message });
  });
  return app;
}

function makeFakeUserDoc(overrides = {}) {
  return {
    _id: new mongoose.Types.ObjectId("507f1f77bcf86cd799439011"),
    email: "amina@example.com",
    firstName: "Amina",
    surname: "Bello",
    preferredFirstName: "Mina",
    phoneNumber: "+2348012345678",
    dob: new Date("1995-06-15T00:00:00.000Z"),
    roles: ["user"],
    authProvider: "apple",
    googleId: "google-sub-123",
    appleId: "apple-sub-456",
    password: null,
    sessionVersion: 0,
    isActive: true,
    isIdentityVerified: false,
    privacyPreferences: {
      readReceipts: false,
      searchIndexing: true,
      showLocationOnReviews: false,
      showEventTypeOnReviews: true,
    },
    profilePicture: { url: null, publicId: null },
    saveCalls: 0,
    async save() {
      this.saveCalls += 1;
      return this;
    },
    ...overrides,
  };
}

test("verifyChangeEmailOTP clears both googleId and appleId and returns appleId + privacyPreferences", async () => {
  const userDoc = makeFakeUserDoc();
  mock.method(User, "findById", () => ({ exec: async () => userDoc }));
  mock.method(User, "findOne", () => ({ lean: () => ({ exec: async () => null }) }));
  mock.method(otpService, "verifyOTP", async () => ({ success: true }));
  mock.method(eventCenterController, "syncUserEventCenters", async () => {});
  mock.method(eventController, "syncUserEvents", async () => {});
  mock.method(EventCenterSettings, "getSingleton", async () => ({}));

  let directResponse = null;
  const directRes = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(payload) { directResponse = payload; return this; },
  };
  await verifyChangeEmailOTP(
    { user: { id: String(userDoc._id) }, body: { newEmail: "new@example.com", code: "123456" } },
    directRes,
  );

  assert.equal(directRes.statusCode, 200);
  assert.equal(userDoc.authProvider, "local");
  assert.equal(userDoc.googleId, undefined);
  assert.equal(userDoc.appleId, undefined);
  assert.equal(directResponse.data.user.email, "new@example.com");
  assert.equal(directResponse.data.user.appleId, undefined);
  assert.equal("appleId" in directResponse.data.user, true);
  assert.deepEqual(directResponse.data.user.privacyPreferences, userDoc.privacyPreferences);
  assert.equal(directResponse.data.user.hasPassword, false);
});

test("handleLogin returns 400 (not 500) for passwordless local, google, and apple accounts", async () => {
  const app = buildApp();

  for (const [provider, expectedPattern] of [
    ["local", /No password is set/i],
    ["google", /Google/i],
    ["apple", /Apple/i],
  ]) {
    const userDoc = makeFakeUserDoc({ authProvider: provider, password: undefined });
    mock.method(User, "findOne", () => ({ exec: async () => userDoc }));

    const res = await request(app)
      .post("/api/auth/login")
      .send({ email: "amina@example.com", password: "SomePassword1!" });

    assert.equal(res.status, 400);
    assert.match(res.body.message, expectedPattern);
    mock.restoreAll();
  }
});

test("updateUser rejects underage (< 18) and future dob with 400 and allows valid adult dob", async () => {
  const userDoc = makeFakeUserDoc({ authProvider: "local", password: "hashed-password" });
  mock.method(User, "findById", () => ({ exec: async () => userDoc }));
  mock.method(IdentityVerification, "findOne", () => ({
    sort: () => ({ select: () => ({ lean: async () => null }) }),
  }));

  const app = buildApp(String(userDoc._id));

  const underageDate = new Date();
  underageDate.setFullYear(underageDate.getFullYear() - 15);
  const underageRes = await request(app)
    .patch(`/api/user-info/${userDoc._id}`)
    .send({ dob: underageDate.toISOString() });
  assert.equal(underageRes.status, 400);
  assert.match(underageRes.body.message, /18/);

  const futureDate = new Date();
  futureDate.setFullYear(futureDate.getFullYear() + 1);
  const futureRes = await request(app)
    .patch(`/api/user-info/${userDoc._id}`)
    .send({ dob: futureDate.toISOString() });
  assert.equal(futureRes.status, 400);
  assert.equal(userDoc.saveCalls, 0);

  const validRes = await request(app)
    .patch(`/api/user-info/${userDoc._id}`)
    .send({ dob: "1990-05-10T00:00:00.000Z" });
  assert.equal(validRes.status, 200);
  assert.equal(userDoc.saveCalls, 1);
});

test("evaluateUserAccountClosure excludes PENDING_PAYMENT venue bookings, includes recipientUser, and tracks emailableUpcomingTickets", async () => {
  const venueQueries = [];
  mock.method(Event, "countDocuments", async () => 0);
  mock.method(Event, "find", () => ({ distinct: async () => [] }));
  mock.method(EventCenter, "countDocuments", async () => 0);
  mock.method(EventBooking, "countDocuments", async () => 0);
  mock.method(UserEventTicket, "countDocuments", async (filter) =>
    filter.owner === "user-1" ? 2 : 0,
  );
  mock.method(EventCenterBooking, "countDocuments", async (filter) => {
    venueQueries.push(filter);
    if (filter.organiser) return 0;
    const statuses = filter.status?.$in || [];
    if (statuses.includes("PENDING_REVIEW")) return 3;
    return 1; // CONFIRMED/ACTIVE emailable venue bookings
  });
  mock.method(EventRefund, "countDocuments", async () => 0);
  mock.method(EventCenterRefund, "countDocuments", async () => 0);
  mock.method(VenuePayout, "countDocuments", async () => 0);
  mock.method(EventPayout, "countDocuments", async () => 0);
  mock.method(TicketTransferRequest, "countDocuments", async () => 0);
  mock.method(ReferralEarning, "aggregate", async () => []);
  mock.method(ReferralPayout, "aggregate", async () => []);

  const evaluation = await evaluateUserAccountClosure({ _id: "user-1" });
  assert.equal(evaluation.canDelete, true);
  assert.equal(evaluation.summary.upcomingEventTickets, 2);
  assert.equal(evaluation.summary.upcomingVenueBookings, 3);
  assert.equal(evaluation.summary.emailableUpcomingTickets, 3); // 2 event tickets + 1 confirmed/active venue booking

  const buyerQueries = venueQueries.filter((q) => !q.organiser);
  assert.equal(buyerQueries.length, 2);
  for (const q of buyerQueries) {
    assert.ok(!q.status.$in.includes("PENDING_PAYMENT"));
    assert.ok(Array.isArray(q.$or));
    assert.ok(q.$or.some((branch) => branch.recipientUser === "user-1"));
    assert.ok(
      q.$or.some(
        (branch) => branch.buyer === "user-1" && branch.saleChannel?.$ne === "MERCHANT",
      ),
    );
  }
});
