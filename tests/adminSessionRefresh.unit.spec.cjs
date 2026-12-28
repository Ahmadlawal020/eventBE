process.env.NODE_ENV = "test";
process.env.ACCESS_TOKEN_SECRET = "test-access-secret";
process.env.REFRESH_TOKEN_SECRET = "test-refresh-secret";
process.env.QR_SIGNING_SECRET = "test-qr-secret";

const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const cookieParser = require("cookie-parser");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const request = require("supertest");

const Staff = require("../models/management/staff.schema");
const platformSettingsService = require("../services/platformSettings.service");
const verifyAdmin = require("../middleware/management/verifyAdmin");
const {
  handleAdminRefreshToken,
} = require("../controllers/management/auth.controller");

afterEach(() => mock.restoreAll());

function createApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.post("/refresh", handleAdminRefreshToken);
  app.use((err, _req, res, _next) =>
    res.status(500).json({ message: err.message }),
  );
  return app;
}

function makeStaff(overrides = {}) {
  return {
    _id: "507f1f77bcf86cd799439011",
    email: "admin@munasaba.test",
    firstName: "Test",
    surname: "Admin",
    roles: ["super_admin"],
    isActive: true,
    status: "active",
    accountStatus: "Active",
    sessionVersion: 1,
    lastActiveAt: new Date(),
    refreshToken: "",
    previousRefreshToken: null,
    previousRefreshTokenExpiresAt: null,
    ...overrides,
  };
}

function signRefresh(staff, overrides = {}) {
  return jwt.sign(
    {
      accountType: "management",
      id: staff._id,
      email: staff.email,
      sessionVersion: staff.sessionVersion,
      jti: crypto.randomUUID(),
      ...overrides,
    },
    process.env.REFRESH_TOKEN_SECRET,
    { expiresIn: "7d" },
  );
}

function mockFindOne(doc) {
  mock.method(Staff, "findOne", () => ({
    select() {
      return this;
    },
    async exec() {
      return doc;
    },
  }));
}

function mockFindById(doc) {
  mock.method(Staff, "findById", () => ({
    select() {
      return this;
    },
    async exec() {
      return doc;
    },
  }));
}

test("normal refresh rotates token and saves previousRefreshToken with 60s grace window", async () => {
  const staff = makeStaff();
  const token = signRefresh(staff);
  staff.refreshToken = token;

  mockFindOne(staff);
  mock.method(platformSettingsService, "getPlatformSettings", async () => ({
    sessionTimeoutMinutes: 15,
  }));

  const updates = [];
  mock.method(Staff, "updateOne", async (filter, update) => {
    updates.push({ filter, update });
    return { modifiedCount: 1 };
  });

  const before = Date.now();
  const res = await request(createApp())
    .post("/refresh")
    .set("Cookie", [`munasaba_admin_refresh=${token}`])
    .send({});

  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(typeof res.body.data.accessToken, "string");
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].filter, {
    _id: staff._id,
    refreshToken: { $eq: token },
  });
  const set = updates[0].update.$set;
  assert.equal(set.previousRefreshToken, token);
  assert.notEqual(set.refreshToken, token);
  assert.ok(set.previousRefreshTokenExpiresAt instanceof Date);
  const ttlMs = set.previousRefreshTokenExpiresAt.getTime() - before;
  assert.ok(ttlMs >= 55_000 && ttlMs <= 65_000);
  assert.match(res.headers["set-cookie"][0], /munasaba_admin_refresh=/);
  assert.ok(!res.headers["set-cookie"][0].includes(`=${token};`));
});

test("grace-window refresh with previousRefreshToken succeeds without rotating again", async () => {
  const staff = makeStaff();
  const oldToken = signRefresh(staff);
  const currentToken = signRefresh(staff);
  staff.refreshToken = currentToken;
  staff.previousRefreshToken = oldToken;
  staff.previousRefreshTokenExpiresAt = new Date(Date.now() + 20_000);

  mockFindOne(staff);
  mock.method(platformSettingsService, "getPlatformSettings", async () => ({
    sessionTimeoutMinutes: 15,
  }));

  const updates = [];
  mock.method(Staff, "updateOne", async (filter, update) => {
    updates.push({ filter, update });
    return { modifiedCount: 1 };
  });

  const res = await request(createApp())
    .post("/refresh")
    .set("Cookie", [`munasaba_admin_refresh=${oldToken}`])
    .send({});

  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(typeof res.body.data.accessToken, "string");
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].filter, {
    _id: staff._id,
    refreshToken: { $eq: currentToken },
  });
  assert.equal(updates[0].update.$set.refreshToken, undefined);
  assert.ok(updates[0].update.$set.lastActiveAt instanceof Date);
  assert.ok(
    res.headers["set-cookie"][0].includes(
      `munasaba_admin_refresh=${currentToken};`,
    ),
  );
});

test("exact-millisecond rotation race recovers via findById when previousRefreshToken is in grace window", async () => {
  const staff = makeStaff();
  const token = signRefresh(staff);
  const winnerToken = signRefresh(staff);
  staff.refreshToken = token;

  mockFindOne(staff);
  mockFindById({
    ...staff,
    refreshToken: winnerToken,
    previousRefreshToken: token,
    previousRefreshTokenExpiresAt: new Date(Date.now() + 25_000),
  });
  mock.method(platformSettingsService, "getPlatformSettings", async () => ({
    sessionTimeoutMinutes: 15,
  }));
  mock.method(Staff, "updateOne", async () => ({ modifiedCount: 0 }));

  const res = await request(createApp())
    .post("/refresh")
    .set("Cookie", [`munasaba_admin_refresh=${token}`])
    .send({});

  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(typeof res.body.data.accessToken, "string");
  assert.ok(
    res.headers["set-cookie"][0].includes(
      `munasaba_admin_refresh=${winnerToken};`,
    ),
  );
});

test("expired grace window or logged-out staff returns 403 and clears cookie", async () => {
  mockFindOne(null);
  const staff = makeStaff();
  const token = signRefresh(staff);

  const res = await request(createApp())
    .post("/refresh")
    .set("Cookie", [`munasaba_admin_refresh=${token}`])
    .send({});

  assert.equal(res.status, 403);
  assert.match(res.headers["set-cookie"][0], /munasaba_admin_refresh=;/);
});

test("mismatched sessionVersion rejects with 403 and clears cookie", async () => {
  const staff = makeStaff({ sessionVersion: 2 });
  const staleToken = signRefresh(staff, { sessionVersion: 1 });
  staff.refreshToken = staleToken;

  mockFindOne(staff);

  const res = await request(createApp())
    .post("/refresh")
    .set("Cookie", [`munasaba_admin_refresh=${staleToken}`])
    .send({});

  assert.equal(res.status, 403);
  assert.match(res.headers["set-cookie"][0], /munasaba_admin_refresh=;/);
});

test("idle staff returns 403 IDLE_TIMEOUT and clears both refresh tokens", async () => {
  const staff = makeStaff({
    lastActiveAt: new Date(Date.now() - 20 * 60 * 1000),
  });
  const token = signRefresh(staff);
  staff.refreshToken = token;

  mockFindOne(staff);
  mock.method(platformSettingsService, "getPlatformSettings", async () => ({
    sessionTimeoutMinutes: 15,
  }));

  const updates = [];
  mock.method(Staff, "updateOne", async (filter, update) => {
    updates.push({ filter, update });
    return { modifiedCount: 1 };
  });

  const res = await request(createApp())
    .post("/refresh")
    .set("Cookie", [`munasaba_admin_refresh=${token}`])
    .send({});

  assert.equal(res.status, 403);
  assert.equal(res.body.code, "IDLE_TIMEOUT");
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].filter, {
    _id: staff._id,
    $or: [
      { refreshToken: { $eq: token } },
      { previousRefreshToken: { $eq: token } },
    ],
  });
  assert.deepEqual(updates[0].update, {
    $set: { refreshToken: "" },
    $unset: { previousRefreshToken: "", previousRefreshTokenExpiresAt: "" },
  });
  assert.match(res.headers["set-cookie"][0], /munasaba_admin_refresh=;/);
});

test("missing refresh cookie returns 401 when restore is not set", async () => {
  const res = await request(createApp()).post("/refresh").send({});
  assert.equal(res.status, 401);
  assert.equal(res.body.success, false);
});

test("access token TTL is decoupled at 15m while sessionTimeoutMinutes is 120m", async () => {
  const staff = makeStaff();
  const token = signRefresh(staff);
  staff.refreshToken = token;

  mockFindOne(staff);
  mock.method(platformSettingsService, "getPlatformSettings", async () => ({
    sessionTimeoutMinutes: 120,
  }));
  mock.method(Staff, "updateOne", async () => ({ modifiedCount: 1 }));

  const res = await request(createApp())
    .post("/refresh")
    .set("Cookie", [`munasaba_admin_refresh=${token}`])
    .send({});

  assert.equal(res.status, 200);
  assert.equal(res.body.data.user.sessionTimeoutMinutes, 120);
  const decodedAccess = jwt.decode(res.body.data.accessToken);
  assert.equal(decodedAccess.exp - decodedAccess.iat, 15 * 60);
});

test("background refresh with active=false rotates token without updating lastActiveAt", async () => {
  const staff = makeStaff();
  const token = signRefresh(staff);
  staff.refreshToken = token;

  mockFindOne(staff);
  mock.method(platformSettingsService, "getPlatformSettings", async () => ({
    sessionTimeoutMinutes: 120,
  }));

  const updates = [];
  mock.method(Staff, "updateOne", async (filter, update) => {
    updates.push({ filter, update });
    return { modifiedCount: 1 };
  });

  const res = await request(createApp())
    .post("/refresh")
    .set("Cookie", [`munasaba_admin_refresh=${token}`])
    .send({ active: false });

  assert.equal(res.status, 200);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].update.$set.lastActiveAt, undefined);
  assert.equal(updates[0].update.$set.previousRefreshToken, token);
});

test("aborted client socket during settings lookup skips refresh token rotation", async () => {
  const staff = makeStaff();
  const token = signRefresh(staff);
  staff.refreshToken = token;

  const req = {
    cookies: { munasaba_admin_refresh: token },
    body: {},
    aborted: false,
  };
  const res = {
    writableEnded: false,
    destroyed: false,
    cookie() {
      assert.fail("should not set cookie on disconnected client");
    },
    clearCookie() {
      assert.fail("should not clear cookie on disconnected client");
    },
    status() {
      assert.fail("should not send status on disconnected client");
    },
    json() {
      assert.fail("should not send json on disconnected client");
    },
  };

  mockFindOne(staff);
  mock.method(platformSettingsService, "getPlatformSettings", async () => {
    req.aborted = true;
    return { sessionTimeoutMinutes: 120 };
  });

  const updates = [];
  mock.method(Staff, "updateOne", async (filter, update) => {
    updates.push({ filter, update });
    return { modifiedCount: 1 };
  });

  await handleAdminRefreshToken(req, res, (err) => {
    if (err) throw err;
  });

  assert.equal(updates.length, 0);
});

test("verifyAdmin exports BACKGROUND_POLL_PATHS excluding notification and geography polls", () => {
  assert.ok(verifyAdmin.BACKGROUND_POLL_PATHS instanceof Set);
  assert.ok(verifyAdmin.BACKGROUND_POLL_PATHS.has("/dashboard/notifications"));
  assert.ok(verifyAdmin.BACKGROUND_POLL_PATHS.has("/geography/context"));
});
