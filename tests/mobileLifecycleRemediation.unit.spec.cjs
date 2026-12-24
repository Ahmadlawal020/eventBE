process.env.NODE_ENV = "test";
process.env.QR_SIGNING_SECRET = "test-only-secret";
process.env.ACCESS_TOKEN_SECRET = "test-access-secret";
process.env.REFRESH_TOKEN_SECRET = "test-refresh-secret";

const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const express = require("express");
const request = require("supertest");
const axios = require("axios");

const User = require("../models/client/user.schema");
const Event = require("../models/client/event.schema");
const EventCenter = require("../models/client/eventCenter.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const UserEventTicket = require("../models/client/userEventTicket.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const EventRefund = require("../models/client/eventRefund.schema");
const EventCenterRefund = require("../models/client/eventCenterRefund.schema");
const VenuePayout = require("../models/client/venuePayout.schema");
const CoOrganiserInvitation = require("../models/client/coOrganiserInvitation.schema");
const StaffInvitation = require("../models/client/staffInvitation.schema");
const EventMedia = require("../models/client/eventMedia.schema");
const IdentityVerification = require("../models/client/identityVerification.schema");
const Notification = require("../models/client/notification.schema");
const platformSettingsService = require("../services/platformSettings.service");
const cloudinary = require("../utils/cloudinary");

afterEach(() => mock.restoreAll());

test("GET /api/platform-config returns public support channels and auth toggles without leaking internal fields", async () => {
  mock.method(platformSettingsService, "getPlatformSettings", async () => ({
    platformName: "Munasaba",
    supportEmail: "help@munasaba.test",
    safetyEmail: "safety@munasaba.test",
    feedbackEmail: "feedback@munasaba.test",
    supportPhone: "+2348001112222",
    supportWhatsappNumber: "+2348012345678",
    supportWhatsappEnabled: true,
    supportHoursText: "Mon - Sat, 8am - 8pm WAT",
    registrationEnabled: true,
    requireEmailVerification: true,
    allowGoogleAuth: true,
    allowAppleAuth: false,
    defaultCurrency: "NGN",
    maxUploadSizeMB: 10,
    googleMapsApiKey: "SECRET_SHOULD_NOT_LEAK",
  }));

  const app = express();
  app.use("/api/platform-config", require("../routes/client/platformConfig.route"));

  const res = await request(app).get("/api/platform-config");
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.googleMapsApiKey, undefined);
  assert.equal(res.body.data.safetyEmail, "safety@munasaba.test");
  assert.equal(res.body.data.feedbackEmail, "feedback@munasaba.test");
  assert.equal(res.body.data.supportWhatsappNumber, "+2348012345678");
  assert.equal(res.body.data.supportWhatsappEnabled, true);
  assert.equal(res.body.data.allowAppleAuth, false);
});

test("POST /api/auth/apple verifies Apple RS256 identityToken and respects allowAppleAuth", async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "apple-test-kid", alg: "RS256", use: "sig" };

  mock.method(axios, "get", async () => ({ data: { keys: [jwk] } }));

  const identityToken = jwt.sign(
    {
      iss: "https://appleid.apple.com",
      aud: "com.munasaba.app",
      sub: "apple-sub-001",
      email: "amina@privaterelay.appleid.com",
      email_verified: "true",
    },
    privateKey,
    { algorithm: "RS256", keyid: "apple-test-kid", expiresIn: "10m" }
  );

  process.env.APPLE_BUNDLE_ID = "com.munasaba.app";

  const { handleAppleAuth } = require("../controllers/client/auth.controller");
  const app = express();
  app.use(express.json());
  app.post("/api/auth/apple", handleAppleAuth);

  // Disabled via platform toggle -> 403
  mock.method(platformSettingsService, "getPlatformSettings", async () => ({
    registrationEnabled: true,
    allowAppleAuth: false,
  }));
  const disabledRes = await request(app).post("/api/auth/apple").send({ identityToken });
  assert.equal(disabledRes.status, 403);
  assert.equal(disabledRes.body.code, "APPLE_AUTH_DISABLED");

  // Enabled + new user -> 200 needsSignup with signed apple_signup token
  mock.restoreAll();
  mock.method(axios, "get", async () => ({ data: { keys: [jwk] } }));
  mock.method(platformSettingsService, "getPlatformSettings", async () => ({
    registrationEnabled: true,
    allowAppleAuth: true,
  }));
  mock.method(User, "findOne", () => ({ exec: async () => null }));

  const newUserRes = await request(app)
    .post("/api/auth/apple")
    .send({ identityToken, firstName: "Amina", surname: "Bello" });
  assert.equal(newUserRes.status, 200);
  assert.equal(newUserRes.body.data.needsSignup, true);
  assert.ok(newUserRes.body.data.user.signupToken);

  const decodedSignup = jwt.verify(
    newUserRes.body.data.user.signupToken,
    process.env.ACCESS_TOKEN_SECRET
  );
  assert.equal(decodedSignup.type, "apple_signup");
  assert.equal(decodedSignup.appleId, "apple-sub-001");
  assert.equal(decodedSignup.email, "amina@privaterelay.appleid.com");
});

test("deleteUserAccount self-service anonymizes PII when zero obligations exist and returns 409 blockers otherwise", async () => {
  const userId = "507f1f77bcf86cd799439099";
  let saved = false;
  const fakeUser = {
    _id: userId,
    isActive: true,
    firstName: "Amina",
    surname: "Bello",
    email: "amina@example.com",
    phoneNumber: "+2348011111111",
    refreshToken: "tok",
    pushTokens: [{ token: "expo-token" }],
    profilePicture: { url: "https://res.cloudinary.com/demo/image/upload/v1/av.jpg", publicId: "av" },
    sessionVersion: 2,
    save: async () => {
      saved = true;
      return fakeUser;
    },
  };

  const EventPayout = require("../models/client/eventPayout.schema");
  const TicketTransferRequest = require("../models/client/ticketTransferRequest.schema");
  const ReferralEarning = require("../models/client/referralEarning.schema");
  const ReferralPayout = require("../models/client/referralPayout.schema");
  mock.method(ReferralEarning, "aggregate", async () => []);
  mock.method(ReferralPayout, "aggregate", async () => []);
  mock.method(User, "findById", () => ({ exec: async () => fakeUser }));
  mock.method(User, "exists", async () => null);
  mock.method(Event, "countDocuments", async () => 1);
  mock.method(Event, "find", () => ({ distinct: async () => [] }));
  for (const M of [
    EventCenter,
    UserEventTicket,
    EventBooking,
    EventCenterBooking,
    EventRefund,
    EventCenterRefund,
    VenuePayout,
    EventPayout,
    TicketTransferRequest,
  ]) {
    mock.method(M, "countDocuments", async () => 0);
  }

  const { deleteUserAccount } = require("../controllers/client/userProfile.controller");
  const app = express();
  app.use((req, _res, next) => {
    req.user = { id: userId };
    next();
  });
  app.delete("/api/user-info/:id", deleteUserAccount);

  // Active listing blocks self-service deletion with 409 + structured blockers
  const blocked = await request(app).delete(`/api/user-info/${userId}`);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code, "ACCOUNT_CLOSURE_REQUIRES_SUPPORT");
  assert.deepEqual(blocked.body.blockers, ["Active, pending review, or action-required listings"]);
  assert.equal(saved, false);

  // Zero obligations -> self-service anonymization succeeds (200)
  mock.method(Event, "countDocuments", async () => 0);
  mock.method(Event, "deleteMany", async () => ({}));
  mock.method(EventCenter, "updateMany", async () => ({}));
  mock.method(CoOrganiserInvitation, "updateMany", async () => ({}));
  mock.method(StaffInvitation, "updateMany", async () => ({}));
  mock.method(TicketTransferRequest, "updateMany", async () => ({}));
  mock.method(IdentityVerification, "updateMany", async () => ({}));
  let destroyedId = null;
  mock.method(cloudinary.uploader, "destroy", async (id) => {
    destroyedId = id;
  });

  const closed = await request(app).delete(`/api/user-info/${userId}`);
  assert.equal(closed.status, 200);
  assert.equal(closed.body.success, true);
  assert.equal(saved, true);
  assert.equal(fakeUser.isActive, false);
  assert.equal(fakeUser.firstName, "Deleted");
  assert.equal(fakeUser.refreshToken, "");
  assert.deepEqual(fakeUser.pushTokens, []);
  assert.equal(fakeUser.sessionVersion, 3);
  assert.equal(destroyedId, "av");
});

test("submitKyc rejects forged URLs and duplicate publicIds across front and selfie", async () => {
  mock.method(cloudinary, "config", () => ({ cloud_name: "demo" }));
  mock.method(IdentityVerification, "exists", async () => null);
  mock.method(EventMedia, "findOne", () => ({ lean: async () => null }));

  const { submitKyc } = require("../controllers/client/kyc.controller");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: "507f1f77bcf86cd799439011" };
    next();
  });
  app.post("/api/kyc/submit", submitKyc);

  const dup = await request(app)
    .post("/api/kyc/submit")
    .send({
      idType: "PP",
      idFrontImage: { url: "https://res.cloudinary.com/demo/image/upload/v1/same.jpg", publicId: "same" },
      selfieImage: { url: "https://res.cloudinary.com/demo/image/upload/v1/same.jpg", publicId: "same" },
    });
  assert.equal(dup.status, 400);
  assert.match(dup.body.message, /separate uploaded image/i);

  const forged = await request(app)
    .post("/api/kyc/submit")
    .send({
      idType: "PP",
      idFrontImage: { url: "https://evil.example.com/front.jpg", publicId: "front_1" },
      selfieImage: { url: "https://res.cloudinary.com/demo/image/upload/v1/selfie_1.jpg", publicId: "selfie_1" },
    });
  assert.equal(forged.status, 400);
});

test("co-organiser invitation getInvitationById blocks third parties (403) and respondToInvitation grants organiser role", async () => {
  const hostId = "507f1f77bcf86cd799439001";
  const inviteeId = "507f1f77bcf86cd799439002";
  const strangerId = "507f1f77bcf86cd799439003";

  const invitationDoc = {
    _id: "507f1f77bcf86cd799439010",
    host: { _id: hostId },
    coOrganiser: inviteeId,
    coOrganiserEmail: "invitee@example.com",
    status: "PENDING",
    listings: [{ listingId: "507f1f77bcf86cd799439020", listingType: "Event" }],
    permissions: ["VIEW_FINANCES"],
  };

  mock.method(CoOrganiserInvitation, "updateOne", async () => ({}));
  mock.method(CoOrganiserInvitation, "findById", () => ({
    populate: () => ({
      populate: async () => invitationDoc,
    }),
  }));
  mock.method(User, "findById", () => ({
    select: () => ({
      lean: async () => ({ email: "stranger@example.com" }),
    }),
  }));

  const { getInvitationById, respondToInvitation } = require("../controllers/client/coOrganiser.controller");
  const strangerApp = express();
  strangerApp.use((req, _res, next) => {
    req.user = { id: strangerId };
    next();
  });
  strangerApp.get("/inv/:id", getInvitationById);

  const forbidden = await request(strangerApp).get(`/inv/${invitationDoc._id}`);
  assert.equal(forbidden.status, 403);

  // Accept by invited user grants "organiser" role and binds coOrganiser to Event
  let roleUpdateArgs = null;
  let eventUpdateArgs = null;
  mock.method(CoOrganiserInvitation, "findOneAndUpdate", async () => ({
    ...invitationDoc,
    host: hostId,
    status: "ACCEPTED",
  }));
  mock.method(User, "findById", () => ({
    select: () => ({
      lean: async () => ({ _id: inviteeId, firstName: "Zainab", surname: "Musa", email: "invitee@example.com" }),
    }),
  }));
  mock.method(User, "findByIdAndUpdate", async (...args) => {
    roleUpdateArgs = args;
    return {};
  });
  mock.method(Event, "findByIdAndUpdate", async (...args) => {
    eventUpdateArgs = args;
    return {};
  });
  mock.method(Notification, "create", async () => ({ _id: "notif1" }));

  const inviteeApp = express();
  inviteeApp.use(express.json());
  inviteeApp.use((req, _res, next) => {
    req.user = { id: inviteeId };
    next();
  });
  inviteeApp.post("/inv/:id/respond", respondToInvitation);

  const accepted = await request(inviteeApp)
    .post(`/inv/${invitationDoc._id}/respond`)
    .send({ action: "ACCEPTED" });
  assert.equal(accepted.status, 200);
  assert.deepEqual(roleUpdateArgs, [inviteeId, { $addToSet: { roles: "organiser" } }]);
  assert.deepEqual(eventUpdateArgs, [
    "507f1f77bcf86cd799439020",
    { $addToSet: { coOrganisers: inviteeId } },
  ]);
});
