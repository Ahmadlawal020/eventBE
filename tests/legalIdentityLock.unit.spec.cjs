process.env.NODE_ENV = "test";
process.env.QR_SIGNING_SECRET = "test-only-secret";

const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const express = require("express");
const request = require("supertest");

const User = require("../models/client/user.schema");
const IdentityVerification = require("../models/client/identityVerification.schema");
const SelfieChallenge = require("../models/client/selfieChallenge.schema");
const Event = require("../models/client/event.schema");
const EventCenter = require("../models/client/eventCenter.schema");
const AdminAuditLog = require("../models/management/adminAuditLog.schema");
const { updateUser } = require("../controllers/client/userProfile.controller");
const { submitKyc } = require("../controllers/client/kyc.controller");
const { updateUserVerification } = require("../controllers/management/users.controller");

afterEach(() => mock.restoreAll());

function buildApp(userId = "507f1f77bcf86cd799439011") {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: userId, roles: ["super_admin"] };
    next();
  });
  app.patch("/api/user-info/:id", updateUser);
  app.post("/api/kyc/submit", submitKyc);
  app.put("/api/admin/users/:id/verification", updateUserVerification);
  app.use((err, _req, res, _next) => {
    res.status(500).json({ message: err.message });
  });
  return app;
}

function makeFakeUserDoc(overrides = {}) {
  const doc = {
    _id: new mongoose.Types.ObjectId("507f1f77bcf86cd799439011"),
    email: "amina@example.com",
    firstName: "Amina",
    surname: "Bello",
    preferredFirstName: "Mina",
    phoneNumber: "+2348012345678",
    dob: new Date("1995-06-15T00:00:00.000Z"),
    roles: ["user"],
    isActive: true,
    isEmailVerified: true,
    emailVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
    isPhoneVerified: true,
    phoneVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
    isIdentityVerified: false,
    preferredLanguage: "en",
    residentialAddress: { country: "Nigeria", street: "12 Marina", city: "Lagos" },
    emergencyContact: { name: "Musa Bello", relationship: "Brother", phoneNumber: "+2348099999999" },
    profilePicture: { url: null, publicId: null },
    saveCalls: 0,
    async save() {
      this.saveCalls += 1;
      return this;
    },
    ...overrides,
  };
  return doc;
}

test("unverified user without active KYC can update legal name and date of birth", async () => {
  const userDoc = makeFakeUserDoc();
  mock.method(User, "findById", () => ({ exec: async () => userDoc }));
  mock.method(IdentityVerification, "findOne", () => ({
    sort: () => ({ select: () => ({ lean: async () => null }) }),
  }));

  const app = buildApp(String(userDoc._id));
  const res = await request(app)
    .patch(`/api/user-info/${userDoc._id}`)
    .send({ firstName: " Zainab ", surname: " Yusuf ", dob: "1996-02-20T00:00:00.000Z" });

  assert.equal(res.status, 200);
  assert.equal(userDoc.saveCalls, 1);
  assert.equal(res.body.user.firstName, "Zainab");
  assert.equal(res.body.user.surname, "Yusuf");
  assert.equal(new Date(res.body.user.dob).toISOString(), "1996-02-20T00:00:00.000Z");
});

test("pending KYC blocks legal name and dob edits with 409 LEGAL_IDENTITY_LOCKED_PENDING_KYC", async () => {
  const userDoc = makeFakeUserDoc({ isIdentityVerified: false });
  mock.method(User, "findById", () => ({ exec: async () => userDoc }));
  mock.method(IdentityVerification, "findOne", () => ({
    sort: () => ({ select: () => ({ lean: async () => ({ status: "pending" }) }) }),
  }));

  const app = buildApp(String(userDoc._id));

  for (const body of [
    { firstName: "Different" },
    { surname: "Person" },
    { dob: "1990-01-01T00:00:00.000Z" },
  ]) {
    const res = await request(app).patch(`/api/user-info/${userDoc._id}`).send(body);
    assert.equal(res.status, 409);
    assert.equal(res.body.code, "LEGAL_IDENTITY_LOCKED_PENDING_KYC");
  }
  assert.equal(userDoc.saveCalls, 0);
  assert.equal(userDoc.firstName, "Amina");
  assert.equal(userDoc.surname, "Bello");
});

test("verified user cannot change legal name or dob, but can still update preferredFirstName and non-identity fields", async () => {
  const userDoc = makeFakeUserDoc({ isIdentityVerified: true });
  mock.method(User, "findById", () => ({ exec: async () => userDoc }));
  mock.method(IdentityVerification, "findOne", () => ({
    sort: () => ({ select: () => ({ lean: async () => ({ status: "approved" }) }) }),
  }));

  const app = buildApp(String(userDoc._id));

  const blocked = await request(app)
    .patch(`/api/user-info/${userDoc._id}`)
    .send({ firstName: "Impersonator", surname: "Account" });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code, "LEGAL_IDENTITY_LOCKED_VERIFIED");
  assert.equal(userDoc.saveCalls, 0);

  // Sending preferredFirstName (even alongside unchanged legal name/dob) succeeds
  const allowed = await request(app)
    .patch(`/api/user-info/${userDoc._id}`)
    .send({
      firstName: "Amina",
      surname: "Bello",
      dob: "1995-06-15T00:00:00.000Z",
      preferredFirstName: "Ami",
    });
  assert.equal(allowed.status, 200);
  assert.equal(userDoc.saveCalls, 1);
  assert.equal(allowed.body.user.preferredFirstName, "Ami");
  assert.equal(allowed.body.user.firstName, "Amina");
});

test("submitKyc snapshots submittedIdentity from the user's current legal profile", async () => {
  const userId = "507f1f77bcf86cd799439011";
  const dob = new Date("1995-06-15T00:00:00.000Z");
  const EventMedia = require("../models/client/eventMedia.schema");
  const cloudinary = require("../utils/cloudinary");
  mock.method(cloudinary, "config", () => ({ cloud_name: "demo" }));
  mock.method(IdentityVerification, "exists", async () => null);
  mock.method(EventMedia, "findOne", (query) => ({
    lean: async () => ({
      publicId: query.publicId,
      owner: userId,
      state: "READY",
      url: `https://res.cloudinary.com/demo/image/upload/v1/${query.publicId}.jpg`,
    }),
  }));
  mock.method(EventMedia, "updateMany", async () => ({}));

  mock.method(User, "findById", () => ({
    select: () => ({
      lean: async () => ({
        _id: userId,
        firstName: " Amina ",
        surname: " Bello ",
        dob,
        isIdentityVerified: false,
      }),
    }),
  }));
  mock.method(IdentityVerification, "findOne", () => ({
    sort: async () => null,
  }));
  mock.method(SelfieChallenge, "findOneAndUpdate", async () => ({
    sessionId: "123e4567-e89b-12d3-a456-426614174000",
    steps: ["blink", "turn_left"],
    usedAt: new Date("2026-11-24T12:00:00.000Z"),
  }));

  let createdPayload = null;
  mock.method(IdentityVerification, "create", async (payload) => {
    createdPayload = payload;
    return {
      _id: new mongoose.Types.ObjectId(),
      ...payload,
      createdAt: new Date("2026-11-24T12:00:00.000Z"),
    };
  });
  mock.method(User, "findByIdAndUpdate", async () => ({}));

  const app = buildApp(userId);
  const res = await request(app)
    .post("/api/kyc/submit")
    .send({
      idType: "PP",
      idFrontImage: {
        url: "https://res.cloudinary.com/demo/image/upload/v1/front_1.jpg",
        publicId: "front_1",
      },
      selfieImage: {
        url: "https://res.cloudinary.com/demo/image/upload/v1/selfie_1.jpg",
        publicId: "selfie_1",
      },
      selfieChallengeSessionId: "123e4567-e89b-12d3-a456-426614174000",
    });

  assert.equal(res.status, 201);
  assert.deepEqual(createdPayload.submittedIdentity, {
    firstName: "Amina",
    surname: "Bello",
    dob,
  });
});

test("admin revoking isIdentityVerified supersedes approved KYC records and re-syncs listings", async () => {
  const userDoc = makeFakeUserDoc({ isIdentityVerified: true });
  mock.method(User, "findById", async () => userDoc);

  let supersededArgs = null;
  mock.method(IdentityVerification, "updateMany", async (filter, update) => {
    supersededArgs = { filter, update };
    return { modifiedCount: 1 };
  });
  mock.method(Event, "find", () => ({ lean: async () => [] }));
  mock.method(EventCenter, "find", () => ({ lean: async () => [] }));
  const EventCenterSettings = require("../models/management/eventCenterSettings.schema");
  mock.method(EventCenterSettings, "getSingleton", async () => ({
    publishing: { autoPublishVerifiedOwners: false },
  }));
  mock.method(AdminAuditLog, "create", async () => ({}));

  const app = buildApp(String(userDoc._id));
  const res = await request(app)
    .put(`/api/admin/users/${userDoc._id}/verification`)
    .send({ isIdentityVerified: false });

  assert.equal(res.status, 200);
  assert.equal(userDoc.isIdentityVerified, false);
  assert.deepEqual(supersededArgs.filter, { userId: userDoc._id, status: "approved" });
  assert.equal(supersededArgs.update.$set.status, "superseded");
});
