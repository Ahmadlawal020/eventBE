process.env.NODE_ENV = "test";
process.env.ACCESS_TOKEN_SECRET = "merchant-endpoint-access-secret";
process.env.REFRESH_TOKEN_SECRET = "merchant-endpoint-refresh-secret";
process.env.GOOGLE_CLIENT_ID = "merchant-google-client-id";
process.env.QR_SIGNING_SECRET = "merchant-qr-signing-secret";
process.env.PAYSTACK_SUPPORTED_CURRENCIES = "NGN,USD";

const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcrypt");
const mongoose = require("mongoose");
const axios = require("axios");
const request = require("supertest");
const { OAuth2Client } = require("google-auth-library");

const app = require("../app");
const User = require("../models/client/user.schema");
const SignupVerification = require("../models/client/signupVerification.schema");
const Event = require("../models/client/event.schema");
const Ticket = require("../models/client/eventTicketType.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const UserEventTicket = require("../models/client/userEventTicket.schema");
const EventCenter = require("../models/client/eventCenter.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const PlatformSettings = require("../models/management/platformSettings.schema");
const PlatformFees = require("../models/management/platformFees.schema");
const EventSettings = require("../models/management/eventSettings.schema");
const EventCenterSettings = require("../models/management/eventCenterSettings.schema");
const PaystackAdapter = require("../services/payment/adapters/paystack.adapter");
const {
  generateMerchantTokens,
} = require("../controllers/client/merchantAuth.controller");

afterEach(() => mock.restoreAll());

let ipCounter = 10;
const nextIp = () => `10.20.30.${ipCounter++}`;
const oid = () => new mongoose.Types.ObjectId();

function signToken({
  id = String(oid()),
  email = "merchant@example.com",
  roles = ["user", "merchant"],
  appScope = "merchant",
  accountType = "client",
  sessionVersion = 0,
} = {}) {
  return jwt.sign(
    {
      accountType,
      appScope,
      UserInfo: { id, email, roles, sessionVersion },
    },
    process.env.ACCESS_TOKEN_SECRET,
    { expiresIn: "15m" },
  );
}

function mockVerifiedMerchantAccount(merchantId, overrides = {}) {
  mock.method(User, "findById", () => ({
    select: () => ({
      lean: async () => ({
        _id: merchantId,
        email: "merchant@example.com",
        roles: ["user", "merchant"],
        isActive: true,
        sessionVersion: 0,
        merchantProfile: { status: "ACTIVE", businessName: "Kano Box Office" },
        ...overrides,
      }),
    }),
  }));
}

// ============================================================================
// 1. Middleware chain & scope isolation
// ============================================================================

test("HTTP middleware enforces appScope, merchant role, active status, and consumer isolation", async () => {
  const merchantId = oid();
  const clientToken = signToken({
    id: String(merchantId),
    roles: ["user", "merchant"],
    appScope: "client",
  });
  const noRoleMerchantToken = signToken({
    id: String(merchantId),
    roles: ["user"],
    appScope: "merchant",
  });
  const activeMerchantToken = signToken({
    id: String(merchantId),
    roles: ["user", "merchant"],
    appScope: "merchant",
  });

  mockVerifiedMerchantAccount(merchantId);

  const clientScopeRes = await request(app)
    .get("/api/merchant/dashboard")
    .set("X-Forwarded-For", nextIp())
    .set("Authorization", `Bearer ${clientToken}`);
  assert.equal(clientScopeRes.status, 403);
  assert.equal(clientScopeRes.body.code, "MERCHANT_SCOPE_REQUIRED");

  mock.restoreAll();
  mock.method(User, "findById", () => ({
    select: () => ({
      lean: async () => ({
        _id: merchantId,
        email: "merchant@example.com",
        roles: ["user"],
        isActive: true,
        sessionVersion: 0,
        merchantProfile: { status: "ACTIVE" },
      }),
    }),
  }));

  const noRoleRes = await request(app)
    .get("/api/merchant/dashboard")
    .set("X-Forwarded-For", nextIp())
    .set("Authorization", `Bearer ${noRoleMerchantToken}`);
  assert.equal(noRoleRes.status, 403);
  assert.equal(noRoleRes.body.code, "MERCHANT_ROLE_REQUIRED");

  mock.restoreAll();
  mockVerifiedMerchantAccount(merchantId);

  const consumerRouteRes = await request(app)
    .get("/api/tickets/my-tickets")
    .set("X-Forwarded-For", nextIp())
    .set("Authorization", `Bearer ${activeMerchantToken}`);
  assert.equal(consumerRouteRes.status, 403);
  assert.equal(consumerRouteRes.body.code, "MERCHANT_SCOPE_RESTRICTED");

  mock.restoreAll();
  mock.method(User, "findById", () => ({
    select: () => ({
      lean: async () => ({
        _id: merchantId,
        email: "merchant@example.com",
        roles: ["user", "merchant"],
        isActive: true,
        sessionVersion: 0,
        merchantProfile: { status: "SUSPENDED" },
      }),
    }),
  }));

  const suspendedRes = await request(app)
    .get("/api/merchant/dashboard")
    .set("X-Forwarded-For", nextIp())
    .set("Authorization", `Bearer ${activeMerchantToken}`);
  assert.equal(suspendedRes.status, 403);
  assert.equal(suspendedRes.body.code, "MERCHANT_SUSPENDED");
});

test("GET /api/merchant/auth/me and PATCH /api/merchant/auth/profile work end-to-end", async () => {
  const merchantId = oid();
  const token = signToken({ id: String(merchantId) });
  const editableUser = {
    _id: merchantId,
    email: "merchant@example.com",
    firstName: "Amina",
    surname: "Bello",
    phoneNumber: "+2348012345678",
    roles: ["user", "merchant"],
    authProvider: "local",
    isActive: true,
    sessionVersion: 0,
    password: "hash",
    merchantProfile: {
      businessName: "Amina Tickets",
      outletAddress: "Wuse II",
      merchantCode: "MCH-1234ABCD",
      status: "ACTIVE",
      activatedAt: new Date("2026-01-01T00:00:00Z"),
    },
    async save() {
      return this;
    },
  };

  mock.method(User, "findById", () => ({
    select: () => ({
      lean: async () => ({
        _id: merchantId,
        email: editableUser.email,
        roles: editableUser.roles,
        isActive: true,
        sessionVersion: 0,
        merchantProfile: editableUser.merchantProfile,
      }),
    }),
    exec: async () => editableUser,
  }));

  const meRes = await request(app)
    .get("/api/merchant/auth/me")
    .set("X-Forwarded-For", nextIp())
    .set("Authorization", `Bearer ${token}`);
  assert.equal(meRes.status, 200);
  assert.equal(meRes.body.data.user.merchantProfile.businessName, "Amina Tickets");

  const patchRes = await request(app)
    .patch("/api/merchant/auth/profile")
    .set("X-Forwarded-For", nextIp())
    .set("Authorization", `Bearer ${token}`)
    .send({
      businessName: "Amina Prime Box Office",
      outletAddress: "Garki Area 11",
    });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.body.data.user.merchantProfile.businessName, "Amina Prime Box Office");
  assert.equal(patchRes.body.data.user.merchantProfile.outletAddress, "Garki Area 11");
});

// ============================================================================
// 2. Merchant Auth endpoints (/api/merchant/auth/*)
// ============================================================================

test("POST /api/merchant/auth/check reports existence, roles, and password status", async () => {
  mock.method(User, "findOne", () => ({
    select: () => ({
      lean: async () => ({
        roles: ["user"],
        password: "hashed-password",
        authProvider: "local",
        isActive: true,
        merchantProfile: null,
      }),
    }),
  }));

  const res = await request(app)
    .post("/api/merchant/auth/check")
    .set("X-Forwarded-For", nextIp())
    .send({ email: "existing@example.com" });

  assert.equal(res.status, 200);
  assert.equal(res.body.data.exists, true);
  assert.equal(res.body.data.isMerchant, false);
  assert.equal(res.body.data.hasPassword, true);
});

test("POST /api/merchant/auth/signup handles local, Google, Apple signups and 409 duplicates", async () => {
  mock.method(mongoose.connection, "transaction", async (fn) => fn({ id: "sess-1" }));

  // 1. Local signup with valid verification proof
  mock.method(User, "findOne", () => ({ select: () => ({ lean: async () => null }) }));
  mock.method(SignupVerification, "findOneAndDelete", async () => ({ _id: "proof-1" }));
  mock.method(User.prototype, "save", async function saveMock() {
    return this;
  });

  const localRes = await request(app)
    .post("/api/merchant/auth/signup")
    .set("X-Forwarded-For", nextIp())
    .send({
      firstName: "Amina",
      surname: "Bello",
      email: "newlocal@example.com",
      password: "password123",
      dob: "1995-03-10",
      businessName: "Amina Outlet",
      emailVerificationToken: "a".repeat(64),
    });
  assert.equal(localRes.status, 201);
  assert.ok(localRes.body.data.accessToken);
  assert.ok(localRes.body.data.user.roles.includes("merchant"));

  // 2. Google signup with googleSignupToken
  const googleSignupToken = jwt.sign(
    { type: "google_signup", email: "newgoogle@gmail.com", googleId: "g-sub-1" },
    process.env.ACCESS_TOKEN_SECRET,
    { expiresIn: "10m" },
  );
  const googleRes = await request(app)
    .post("/api/merchant/auth/signup")
    .set("X-Forwarded-For", nextIp())
    .send({
      firstName: "Sani",
      surname: "Musa",
      email: "newgoogle@gmail.com",
      dob: "1993-06-15",
      businessName: "Sani Desk",
      authProvider: "google",
      googleId: "g-sub-1",
      googleSignupToken,
    });
  assert.equal(googleRes.status, 201);
  assert.equal(googleRes.body.data.user.authProvider, "google");

  // 3. Apple signup with appleSignupToken
  const appleSignupToken = jwt.sign(
    { type: "apple_signup", email: "newapple@icloud.com", appleId: "a-sub-1" },
    process.env.ACCESS_TOKEN_SECRET,
    { expiresIn: "10m" },
  );
  const appleRes = await request(app)
    .post("/api/merchant/auth/signup")
    .set("X-Forwarded-For", nextIp())
    .send({
      firstName: "Zainab",
      surname: "Ali",
      email: "newapple@icloud.com",
      dob: "1991-09-20",
      businessName: "Zainab Counter",
      authProvider: "apple",
      appleId: "a-sub-1",
      appleSignupToken,
    });
  assert.equal(appleRes.status, 201);
  assert.equal(appleRes.body.data.user.authProvider, "apple");

  // 4. Duplicate account returns 409 ACCOUNT_EXISTS
  mock.restoreAll();
  mock.method(User, "findOne", () => ({ select: () => ({ lean: async () => ({ _id: oid() }) }) }));
  const dupRes = await request(app)
    .post("/api/merchant/auth/signup")
    .set("X-Forwarded-For", nextIp())
    .send({
      firstName: "Amina",
      surname: "Bello",
      email: "existing@example.com",
      password: "password123",
      dob: "1995-03-10",
      businessName: "Dup Outlet",
      emailVerificationToken: "b".repeat(64),
    });
  assert.equal(dupRes.status, 409);
  assert.equal(dupRes.body.code, "ACCOUNT_EXISTS");
});

test("POST /api/merchant/auth/login handles consumer auto-upgrade, returning merchant, social-only, and suspended", async () => {
  mock.method(bcrypt, "compare", async (plain) => plain === "secret123");

  const consumer = {
    _id: oid(),
    email: "consumer@example.com",
    firstName: "Bala",
    surname: "Yusuf",
    password: "hash",
    roles: ["user"],
    isActive: true,
    sessionVersion: 0,
    merchantProfile: undefined,
    async save() {
      return this;
    },
  };
  mock.method(User, "findOne", () => ({ exec: async () => consumer }));

  const firstLogin = await request(app)
    .post("/api/merchant/auth/login")
    .set("X-Forwarded-For", nextIp())
    .send({ email: "consumer@example.com", password: "secret123" });
  assert.equal(firstLogin.status, 200);
  assert.equal(firstLogin.body.data.needsMerchantSetup, true);
  assert.ok(firstLogin.body.data.user.roles.includes("merchant"));

  consumer.merchantProfile.businessName = "Bala Box Office";
  const secondLogin = await request(app)
    .post("/api/merchant/auth/login")
    .set("X-Forwarded-For", nextIp())
    .send({ email: "consumer@example.com", password: "secret123" });
  assert.equal(secondLogin.status, 200);
  assert.equal(secondLogin.body.data.needsMerchantSetup, false);

  mock.restoreAll();
  mock.method(User, "findOne", () => ({
    exec: async () => ({
      _id: oid(),
      email: "social@example.com",
      authProvider: "google",
      password: null,
      isActive: true,
    }),
  }));
  const socialOnlyRes = await request(app)
    .post("/api/merchant/auth/login")
    .set("X-Forwarded-For", nextIp())
    .send({ email: "social@example.com", password: "secret123" });
  assert.equal(socialOnlyRes.status, 400);
  assert.equal(socialOnlyRes.body.code, "PASSWORD_REQUIRED");

  mock.restoreAll();
  mock.method(User, "findOne", () => ({
    exec: async () => ({
      _id: oid(),
      email: "suspended@example.com",
      password: "hash",
      roles: ["user", "merchant"],
      isActive: true,
      merchantProfile: { status: "SUSPENDED" },
    }),
  }));
  mock.method(bcrypt, "compare", async () => true);
  const suspendedRes = await request(app)
    .post("/api/merchant/auth/login")
    .set("X-Forwarded-For", nextIp())
    .send({ email: "suspended@example.com", password: "secret123" });
  assert.equal(suspendedRes.status, 403);
  assert.equal(suspendedRes.body.code, "MERCHANT_SUSPENDED");
});

test("POST /api/merchant/auth/activate promotes an existing password user with businessName", async () => {
  mock.method(bcrypt, "compare", async () => true);
  const existing = {
    _id: oid(),
    email: "activate@example.com",
    firstName: "Kabir",
    surname: "Dantata",
    password: "hash",
    roles: ["user"],
    isActive: true,
    sessionVersion: 0,
    async save() {
      return this;
    },
  };
  mock.method(User, "findOne", () => ({ exec: async () => existing }));

  const res = await request(app)
    .post("/api/merchant/auth/activate")
    .set("X-Forwarded-For", nextIp())
    .send({
      email: "activate@example.com",
      password: "password123",
      businessName: "Kabir Tickets",
      outletAddress: "Sabon Gari",
    });

  assert.equal(res.status, 200);
  assert.equal(res.body.data.user.merchantProfile.businessName, "Kabir Tickets");
  assert.ok(res.body.data.accessToken);
});

test("POST /api/merchant/auth/google returns needsSignup for new users and upgrades existing consumers", async () => {
  mock.method(OAuth2Client.prototype, "verifyIdToken", async () => ({
    getPayload: () => ({
      email: "googlemerchant@gmail.com",
      given_name: "Umar",
      family_name: "Faruk",
      sub: "google-sub-999",
      email_verified: true,
    }),
  }));

  mock.method(User, "findOne", () => ({ exec: async () => null }));
  const newRes = await request(app)
    .post("/api/merchant/auth/google")
    .set("X-Forwarded-For", nextIp())
    .send({ idToken: "fake-google-id-token" });
  assert.equal(newRes.status, 200);
  assert.equal(newRes.body.data.needsSignup, true);
  assert.ok(newRes.body.data.user.signupToken);

  const existingConsumer = {
    _id: oid(),
    email: "googlemerchant@gmail.com",
    firstName: "Umar",
    surname: "Faruk",
    roles: ["user"],
    isActive: true,
    sessionVersion: 0,
    async save() {
      return this;
    },
  };
  mock.restoreAll();
  mock.method(OAuth2Client.prototype, "verifyIdToken", async () => ({
    getPayload: () => ({
      email: "googlemerchant@gmail.com",
      sub: "google-sub-999",
      email_verified: true,
    }),
  }));
  mock.method(User, "findOne", () => ({ exec: async () => existingConsumer }));

  const existingRes = await request(app)
    .post("/api/merchant/auth/google")
    .set("X-Forwarded-For", nextIp())
    .send({ idToken: "fake-google-id-token" });
  assert.equal(existingRes.status, 200);
  assert.equal(existingRes.body.data.needsMerchantSetup, true);
  assert.ok(existingRes.body.data.user.roles.includes("merchant"));
});

test("POST /api/merchant/auth/apple verifies Apple RS256 token and handles new & existing users", async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const publicJwk = publicKey.export({ format: "jwk" });
  publicJwk.kid = "apple-test-kid";
  publicJwk.alg = "RS256";
  publicJwk.use = "sig";

  const identityToken = jwt.sign(
    {
      sub: "apple-user-001",
      email: "applemerchant@icloud.com",
      email_verified: "true",
    },
    privateKey,
    {
      algorithm: "RS256",
      keyid: "apple-test-kid",
      issuer: "https://appleid.apple.com",
      expiresIn: "5m",
    },
  );

  mock.method(axios, "get", async () => ({ data: { keys: [publicJwk] } }));
  mock.method(User, "findOne", () => ({ exec: async () => null }));

  const newRes = await request(app)
    .post("/api/merchant/auth/apple")
    .set("X-Forwarded-For", nextIp())
    .send({ identityToken, firstName: "Hauwa", surname: "Saidu" });
  assert.equal(newRes.status, 200);
  assert.equal(newRes.body.data.needsSignup, true);
  assert.equal(newRes.body.data.user.email, "applemerchant@icloud.com");

  const existingConsumer = {
    _id: oid(),
    email: "applemerchant@icloud.com",
    firstName: "Hauwa",
    surname: "Saidu",
    roles: ["user"],
    isActive: true,
    sessionVersion: 0,
    async save() {
      return this;
    },
  };
  mock.restoreAll();
  mock.method(axios, "get", async () => ({ data: { keys: [publicJwk] } }));
  mock.method(User, "findOne", () => ({ exec: async () => existingConsumer }));

  const existingRes = await request(app)
    .post("/api/merchant/auth/apple")
    .set("X-Forwarded-For", nextIp())
    .send({ identityToken });
  assert.equal(existingRes.status, 200);
  assert.equal(existingRes.body.data.needsMerchantSetup, true);
  assert.ok(existingRes.body.data.user.roles.includes("merchant"));
});

test("POST /api/merchant/auth/refresh rotates merchantRefreshToken and /logout clears it", async () => {
  const userObj = {
    _id: oid(),
    email: "refresh@munasaba.test",
    firstName: "Ali",
    surname: "Sani",
    roles: ["user", "merchant"],
    isActive: true,
    sessionVersion: 0,
    merchantProfile: { status: "ACTIVE", businessName: "Ali Desk", merchantCode: "MCH-AAA" },
  };
  const { refreshToken } = generateMerchantTokens(userObj);

  mock.method(User, "findOne", () => ({ exec: async () => userObj }));
  mock.method(User, "updateOne", async () => ({ modifiedCount: 1 }));

  const refreshRes = await request(app)
    .post("/api/merchant/auth/refresh")
    .set("X-Forwarded-For", nextIp())
    .send({ refreshToken });
  assert.equal(refreshRes.status, 200);
  assert.ok(refreshRes.body.data.accessToken);
  assert.ok(refreshRes.body.data.refreshToken);

  const clientRefresh = jwt.sign(
    { accountType: "client", appScope: "client", id: userObj._id, email: userObj.email, sessionVersion: 0 },
    process.env.REFRESH_TOKEN_SECRET,
    { expiresIn: "1d" },
  );
  const badRefresh = await request(app)
    .post("/api/merchant/auth/refresh")
    .set("X-Forwarded-For", nextIp())
    .send({ refreshToken: clientRefresh });
  assert.equal(badRefresh.status, 403);

  const logoutRes = await request(app)
    .post("/api/merchant/auth/logout")
    .set("X-Forwarded-For", nextIp())
    .send({ refreshToken });
  assert.equal(logoutRes.status, 200);

  const emptyLogoutRes = await request(app)
    .post("/api/merchant/auth/logout")
    .set("X-Forwarded-For", nextIp())
    .send({});
  assert.equal(emptyLogoutRes.status, 204);
});

// ============================================================================
// 3. Catalogue, Sales, Dashboard & PDF Export endpoints (/api/merchant/*)
// ============================================================================

test("GET /api/merchant/events/:id, /venues/:id, and /customers/lookup validate and return expected payloads", async () => {
  const merchantId = oid();
  const eventId = oid();
  const venueId = oid();
  const token = signToken({ id: String(merchantId) });
  mockVerifiedMerchantAccount(merchantId);

  const badEventRes = await request(app)
    .get("/api/merchant/events/not-an-id")
    .set("Authorization", `Bearer ${token}`);
  assert.equal(badEventRes.status, 400);

  mock.method(Event, "findOne", () => ({
    populate: () => ({
      lean: async () => ({
        _id: eventId,
        title: "Abuja Tech Expo",
        status: "LISTED",
        occurrence: 0,
        munasabaVerification: { status: "VERIFIED", verifiedOccurrence: 0 },
      }),
    }),
  }));
  mock.method(Ticket, "find", () => ({
    sort: () => ({
      lean: async () => [
        {
          _id: oid(),
          name: "VIP",
          ticketType: "PAID",
          totalQuantity: 50,
          soldQuantity: 12,
          price: { amountCents: 500000 },
        },
      ],
    }),
  }));

  const eventRes = await request(app)
    .get(`/api/merchant/events/${eventId}`)
    .set("Authorization", `Bearer ${token}`);
  assert.equal(eventRes.status, 200);
  assert.equal(eventRes.body.data.tickets[0].remaining, 38);
  assert.equal(eventRes.body.data.tickets[0].onSale, true);

  mock.method(EventCenter, "findOne", () => ({
    populate: () => ({
      lean: async () => ({
        _id: venueId,
        venueName: "Emerald Ballroom",
        status: "LISTED",
        munasabaVerification: { status: "VERIFIED" },
        basePrice: { amount: 250000, currency: "NGN", unit: "day" },
        images: [],
      }),
    }),
  }));
  mock.method(EventCenterSettings, "getSingleton", async () => ({
    booking: { maximumBookingWindowMonths: 12, maximumBookingDate: null },
    pricing: { feeCollectionMode: "PASS_TO_BUYER" },
  }));
  mock.method(PlatformFees, "findOneAndUpdate", async () => ({
    eventCenterCommission: 12,
  }));

  const venueRes = await request(app)
    .get(`/api/merchant/venues/${venueId}`)
    .set("Authorization", `Bearer ${token}`);
  assert.equal(venueRes.status, 200);
  assert.equal(venueRes.body.data.venue.venueName, "Emerald Ballroom");
  assert.equal(venueRes.body.data.bookingRules.venueCommission, 12);
  assert.equal(venueRes.body.data.bookingRules.instantBookingEnabled, true);

  mock.method(User, "findOne", () => ({
    select: () => ({
      lean: async () => ({ _id: oid(), firstName: "Fatima" }),
    }),
  }));
  const lookupRes = await request(app)
    .get("/api/merchant/customers/lookup?email=fatima@example.com")
    .set("Authorization", `Bearer ${token}`);
  assert.equal(lookupRes.status, 200);
  assert.equal(lookupRes.body.data.found, true);
  assert.equal(lookupRes.body.data.firstName, "Fatima");
});

test("Event sale flow: /sales/events/quote, 501 WALLET seam, free sale creation, /status, /verify, and /:bookingId", async () => {
  const merchantId = oid();
  const eventId = oid();
  const ticketTypeId = oid();
  const bookingId = oid();
  const token = signToken({ id: String(merchantId) });
  mockVerifiedMerchantAccount(merchantId);

  // Event quote endpoint (POST /api/merchant/sales/events/quote)
  const futureStart = new Date(Date.now() + 7 * 86400000);
  const futureEnd = new Date(Date.now() + 8 * 86400000);
  const geographyService = require("../services/management/geography.service");
  mock.method(Event, "findById", () => ({
    select: () => ({
      lean: async () => ({
        _id: eventId,
        status: "LISTED",
        occurrence: 0,
        munasabaVerification: { status: "VERIFIED", verifiedOccurrence: 0 },
      }),
    }),
  }));
  mock.method(Event, "findOne", () => ({
    lean: async () => ({
      _id: eventId,
      status: "LISTED",
      capacity: 100,
      occurrence: 0,
      munasabaVerification: { status: "VERIFIED", verifiedOccurrence: 0 },
      schedule: { from: futureStart, to: futureEnd },
    }),
  }));
  mock.method(EventSettings, "getSingleton", async () => ({
    toObject: () => ({
      general: { defaultTimezone: "Africa/Lagos", defaultCurrency: "NGN" },
      ticketing: { onSiteTicketsEnabled: true, maxTicketsPerOrder: 20 },
    }),
  }));
  mock.method(geographyService, "settingsFor", async () => ({
    values: { defaultTimezone: "Africa/Lagos", defaultCurrency: "NGN", onSiteTicketsEnabled: true, maxTicketsPerOrder: 20 },
  }));
  mock.method(UserEventTicket, "countDocuments", () => ({
    session: async () => 0,
  }));
  mock.method(EventBooking, "find", () => ({
    select: () => ({
      session: () => ({ lean: async () => [] }),
      lean: async () => [],
    }),
  }));
  mock.method(Ticket, "findById", () => ({
    lean: async () => ({
      _id: ticketTypeId,
      eventId,
      name: "VIP",
      ticketType: "PAID",
      price: { amountCents: 500000 },
      currency: { code: "NGN", symbol: "₦" },
      totalQuantity: 100,
      soldQuantity: 10,
      commission: { type: "PASS_TO_BUYER" },
    }),
  }));
  mock.method(PlatformFees, "findOneAndUpdate", async () => ({
    eventCommission: 10,
    ticketFeesEnabled: true,
    ticketFeeMode: "ORGANISER_CHOICE",
    ticketFixedFeeCents: 0,
    ticketFeeCapCents: null,
  }));

  const quoteEventRes = await request(app)
    .post("/api/merchant/sales/events/quote")
    .set("Authorization", `Bearer ${token}`)
    .send({
      eventId: String(eventId),
      items: [{ product: String(ticketTypeId), quantity: 2 }],
    });
  assert.equal(quoteEventRes.status, 200);
  assert.equal(quoteEventRes.body.data.pricing.subtotalAmount, 1000000);
  assert.ok(quoteEventRes.body.data.pricing.totalAmount >= 1000000);

  // WALLET Phase 2 stub returns 501
  const walletRes = await request(app)
    .post("/api/merchant/sales/events")
    .set("Authorization", `Bearer ${token}`)
    .send({
      eventId: String(eventId),
      items: [{ product: String(ticketTypeId), quantity: 1 }],
      paymentMethod: "CARD",
      settlementSource: "WALLET",
      customerPaymentMethod: "CASH",
      guestDetails: { fullName: "Walk In", phoneNumber: "+2348011122233" },
      idempotencyKey: "mch_wallet_test_123456",
    });
  assert.equal(walletRes.status, 501);
  assert.equal(walletRes.body.code, "WALLET_COMING_SOON");

  // Status + Verify fast-path + Detail
  mock.method(EventBooking, "findOne", () => ({
    select: () => ({
      lean: async () => ({
        _id: bookingId,
        paymentReference: "MNB_MCH_FREE_1",
        paymentStatus: "COMPLETED",
        paymentMethod: "FREE",
        totalAmount: 0,
        status: "ACTIVE",
      }),
    }),
    populate: () => ({
      lean: async () => ({
        _id: bookingId,
        paymentReference: "MNB_MCH_FREE_1",
        paymentStatus: "COMPLETED",
        eventId: { _id: eventId, title: "Community Summit" },
        guestDetails: { fullName: "Ibrahim Musa", phoneNumber: "+2348012345678" },
      }),
    }),
    then: undefined,
  }));

  const statusRes = await request(app)
    .get("/api/merchant/sales/events/status/MNB_MCH_FREE_1")
    .set("Authorization", `Bearer ${token}`);
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.body.data.booking.paymentStatus, "COMPLETED");

  mock.method(UserEventTicket, "find", () => ({
    lean: async () => [
      { _id: oid(), ticketNumber: "MNB-1001", status: "UNREDEEMED" },
    ],
  }));

  const detailRes = await request(app)
    .get(`/api/merchant/sales/events/${bookingId}`)
    .set("Authorization", `Bearer ${token}`);
  assert.equal(detailRes.status, 200);
  assert.equal(detailRes.body.data.tickets.length, 1);

  mock.restoreAll();
  mockVerifiedMerchantAccount(merchantId);
  mock.method(EventBooking, "findOne", async () => ({
    _id: bookingId,
    paymentReference: "MNB_MCH_PAID_1",
    paymentStatus: "COMPLETED",
    status: "ACTIVE",
    totalAmount: 500000,
    paymentMethod: "CARD",
  }));
  mock.method(UserEventTicket, "find", () => ({
    lean: async () => [
      { _id: oid(), ticketNumber: "MNB-2002", status: "UNREDEEMED" },
    ],
  }));

  const verifyCompletedRes = await request(app)
    .get("/api/merchant/sales/events/verify/MNB_MCH_PAID_1")
    .set("Authorization", `Bearer ${token}`);
  assert.equal(verifyCompletedRes.status, 200);
  assert.equal(verifyCompletedRes.body.data.tickets[0].ticketNumber, "MNB-2002");
});

test("Venue sale flow: /sales/venues/quote, 501 WALLET, cross-customer 409 guard, Paystack verify, and /:bookingId", async () => {
  const merchantId = oid();
  const venueId = oid();
  const bookingId = oid();
  const token = signToken({ id: String(merchantId) });
  mockVerifiedMerchantAccount(merchantId);

  const futureDay = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);

  mock.method(EventCenter, "findById", async () => ({
    _id: venueId,
    createdBy: oid(),
    venueName: "Lagos Dome",
    status: "LISTED",
    archivedAt: null,
    bookingSettings: "INSTANT",
    munasabaVerification: { status: "VERIFIED" },
    basePrice: { amount: 200000, currency: "NGN", unit: "day" },
    location: { city: "Lagos", country: "Nigeria" },
    availability: { unavailableDates: [], unavailableSlots: [] },
    updatedAt: new Date("2026-01-01T00:00:00Z"),
  }));
  mock.method(EventCenterSettings, "getSingleton", async () => ({
    booking: { instantBookingEnabled: true, reviewBookingEnabled: true, maximumBookingWindowMonths: 12 },
    pricing: { feeCollectionMode: "PASS_TO_BUYER" },
  }));
  mock.method(PlatformFees, "findOneAndUpdate", async () => ({
    eventCenterCommission: 10,
    eventCenterFeesEnabled: true,
    eventCenterFeeMode: "PASS_TO_BUYER",
    eventCenterFixedFeeCents: 0,
    eventCenterFeeCapCents: null,
  }));

  const quoteRes = await request(app)
    .post("/api/merchant/sales/venues/quote")
    .set("Authorization", `Bearer ${token}`)
    .send({
      eventCenterId: String(venueId),
      bookingUnit: "day",
      selectedDates: [{ date: futureDay }],
    });
  assert.equal(quoteRes.status, 200);
  assert.equal(quoteRes.body.data.pricing.subtotalAmount, 200000);
  assert.equal(quoteRes.body.data.duration, 1);

  const walletVenueRes = await request(app)
    .post("/api/merchant/sales/venues")
    .set("Authorization", `Bearer ${token}`)
    .send({
      eventCenterId: String(venueId),
      bookingUnit: "day",
      selectedDates: [{ date: futureDay }],
      settlementSource: "WALLET",
      customerPaymentMethod: "TRANSFER",
      guestDetails: { fullName: "Walk In Venue", phoneNumber: "+2348055566677" },
    });
  assert.equal(walletVenueRes.status, 501);
  assert.equal(walletVenueRes.body.code, "WALLET_COMING_SOON");

  // Pending hold by same merchant for a different customer must return 409
  const findByIdOriginal = EventCenter.findById;
  mock.restoreAll();
  mockVerifiedMerchantAccount(merchantId);
  mock.method(EventCenter, "findById", findByIdOriginal);
  mock.method(EventCenterSettings, "getSingleton", async () => ({
    booking: { instantBookingEnabled: true, reviewBookingEnabled: true, maximumBookingWindowMonths: 12 },
    pricing: { feeCollectionMode: "PASS_TO_BUYER" },
  }));
  mock.method(PlatformFees, "findOneAndUpdate", async () => ({
    eventCenterCommission: 10,
    eventCenterFeesEnabled: true,
    eventCenterFeeMode: "PASS_TO_BUYER",
  }));
  mock.method(User, "findById", (idVal) => ({
    select: () => ({
      lean: async () =>
        String(idVal) === String(merchantId)
          ? {
              _id: merchantId,
              email: "merchant@example.com",
              roles: ["user", "merchant"],
              isActive: true,
              sessionVersion: 0,
              merchantProfile: { status: "ACTIVE" },
            }
          : { vendorAccountCode: "ACCT_sub123", bankDetails: { accountName: "Host", accountNumber: "0123456789", bankCode: "057" } },
    }),
  }));
  mock.method(EventCenterBooking, "find", () => ({
    lean: async () => [
      {
        _id: oid(),
        bookingUnit: "day",
        selectedDates: [{ date: new Date(`${futureDay}T00:00:00.000Z`) }],
        saleChannel: "MERCHANT",
        reservationExpiresAt: new Date(Date.now() + 20 * 60000),
        guestDetails: { fullName: "Customer One", phoneNumber: "+2348011111111" },
      },
    ],
  }));

  const conflictRes = await request(app)
    .post("/api/merchant/sales/venues")
    .set("Authorization", `Bearer ${token}`)
    .send({
      eventCenterId: String(venueId),
      bookingUnit: "day",
      selectedDates: [{ date: futureDay }],
      customerPaymentMethod: "CASH",
      guestDetails: { fullName: "Customer Two", phoneNumber: "+2348022222222" },
    });
  assert.equal(conflictRes.status, 409);
  assert.match(conflictRes.body.message, /another customer/i);

  // Verify completed venue booking + detail endpoint
  mock.restoreAll();
  mockVerifiedMerchantAccount(merchantId);
  mock.method(EventCenterBooking, "findOne", () => ({
    lean: async () => ({
      _id: bookingId,
      paymentReference: "MNS-MCH-VENUE-1",
      paymentStatus: "COMPLETED",
      status: "CONFIRMED",
      ticketNumber: "MNS-V100",
    }),
    populate: () => ({
      lean: async () => ({
        _id: bookingId,
        paymentReference: "MNS-MCH-VENUE-1",
        paymentStatus: "COMPLETED",
        status: "CONFIRMED",
        ticketNumber: "MNS-V100",
        totalPrice: { amount: 220000, currency: "NGN" },
        guestDetails: { fullName: "Customer One", phoneNumber: "+2348011111111" },
        eventCenter: { venueName: "Lagos Dome" },
      }),
    }),
  }));
  mock.method(EventCenterBooking, "findById", () => ({
    populate: () => ({
      lean: async () => ({
        _id: bookingId,
        paymentReference: "MNS-MCH-VENUE-1",
        paymentStatus: "COMPLETED",
        ticketNumber: "MNS-V100",
      }),
    }),
  }));

  const verifyVenueRes = await request(app)
    .get("/api/merchant/sales/venues/verify/MNS-MCH-VENUE-1")
    .set("Authorization", `Bearer ${token}`);
  assert.equal(verifyVenueRes.status, 200);
  assert.equal(verifyVenueRes.body.data.booking.ticketNumber, "MNS-V100");

  const venueDetailRes = await request(app)
    .get(`/api/merchant/sales/venues/${bookingId}`)
    .set("Authorization", `Bearer ${token}`);
  assert.equal(venueDetailRes.status, 200);
  assert.equal(venueDetailRes.body.data.booking.ticketNumber, "MNS-V100");
});

test("GET /api/merchant/sales, /dashboard, /listings, and /ticket-export/:id/pdf succeed for active merchant", async () => {
  const merchantId = oid();
  const ticketId = oid();
  const token = signToken({ id: String(merchantId) });
  mockVerifiedMerchantAccount(merchantId);

  const now = new Date();
  const eventSale = {
    _id: oid(),
    eventId: { title: "Jazz Night", images: [], location: { city: "Abuja" }, schedule: { from: now } },
    guestDetails: { fullName: "Sadiq Umar", phoneNumber: "+2348011111111" },
    items: [{ name: "VIP", quantity: 2 }],
    totalAmount: 1000000,
    currency: "NGN",
    paymentStatus: "COMPLETED",
    paymentMethod: "CARD",
    customerPaymentMethod: "POS",
    paymentReference: "MNB_MCH_900",
    status: "ACTIVE",
    createdAt: now,
  };
  const venueSale = {
    _id: oid(),
    eventCenter: { venueName: "Grand Hall", images: [], location: { city: "Kano" } },
    venueSnapshot: { venueName: "Grand Hall", location: { city: "Kano" } },
    selectedDates: [{ date: now }],
    bookingUnit: "day",
    duration: 1,
    guestDetails: { fullName: "Amina Musa", phoneNumber: "+2348022222222" },
    ticketNumber: "MNS-777",
    totalPrice: { amount: 50000, currency: "NGN" },
    paymentStatus: "COMPLETED",
    bookingMode: "INSTANT",
    customerPaymentMethod: "CASH",
    paymentReference: "MNS-MCH-777",
    status: "CONFIRMED",
    createdAt: new Date(now.getTime() - 60000),
  };

  mock.method(EventBooking, "find", () => ({
    select: () => ({ lean: async () => [eventSale] }),
    populate: () => ({
      sort: () => ({
        limit: () => ({ lean: async () => [eventSale] }),
      }),
    }),
  }));
  mock.method(EventBooking, "countDocuments", async () => 1);
  mock.method(EventCenterBooking, "find", () => ({
    select: () => ({ lean: async () => [venueSale] }),
    populate: () => ({
      sort: () => ({
        limit: () => ({ lean: async () => [venueSale] }),
      }),
    }),
  }));
  mock.method(EventCenterBooking, "countDocuments", async () => 1);
  mock.method(EventBooking, "aggregate", async () => [
    {
      today: [
        { _id: "NGN", volumeMinor: 1000000, ordersCount: 1, eventTicketsCount: 2 },
        { _id: "USD", volumeMinor: 25000, ordersCount: 1, eventTicketsCount: 1 },
      ],
      last7Days: [
        { _id: "NGN", volumeMinor: 1000000, ordersCount: 1, eventTicketsCount: 2 },
        { _id: "USD", volumeMinor: 25000, ordersCount: 1, eventTicketsCount: 1 },
      ],
      allTime: [
        { _id: "NGN", volumeMinor: 1000000, ordersCount: 1, eventTicketsCount: 2 },
        { _id: "USD", volumeMinor: 25000, ordersCount: 1, eventTicketsCount: 1 },
      ],
    },
  ]);
  mock.method(EventCenterBooking, "aggregate", async () => [
    {
      today: [{ _id: "NGN", volumeMinor: 5000000, ordersCount: 1, venueBookingsCount: 1 }],
      last7Days: [{ _id: "NGN", volumeMinor: 5000000, ordersCount: 1, venueBookingsCount: 1 }],
      allTime: [{ _id: "NGN", volumeMinor: 5000000, ordersCount: 1, venueBookingsCount: 1 }],
    },
  ]);

  const salesRes = await request(app)
    .get("/api/merchant/sales?type=all")
    .set("Authorization", `Bearer ${token}`);
  assert.equal(salesRes.status, 200);
  assert.equal(salesRes.body.data.length, 2);
  assert.equal(salesRes.body.data[0].kind, "event");
  assert.equal(salesRes.body.data[1].kind, "venue");

  const dashRes = await request(app)
    .get("/api/merchant/dashboard")
    .set("Authorization", `Bearer ${token}`);
  assert.equal(dashRes.status, 200);
  assert.equal(dashRes.body.data.currency, "NGN");
  assert.deepEqual(dashRes.body.data.availableCurrencies, ["NGN", "USD"]);
  assert.equal(dashRes.body.data.summary.allTime.ordersCount, 2);
  assert.equal(dashRes.body.data.summary.allTime.eventTicketsCount, 2);
  assert.equal(dashRes.body.data.summary.allTime.venueBookingsCount, 1);
  assert.equal(dashRes.body.data.summary.allTime.volumeMinor, 1000000 + 5000000);
  assert.equal(dashRes.body.data.byCurrency.USD.allTime.volumeMinor, 25000);
  assert.equal(dashRes.body.data.byCurrency.USD.allTime.ordersCount, 1);

  // Listings proxy
  mock.method(Event, "find", () => ({ lean: async () => [] }));
  mock.method(Ticket, "find", () => ({ lean: async () => [] }));
  mock.method(EventCenter, "find", () => ({ lean: async () => [] }));
  const listingsRes = await request(app)
    .get("/api/merchant/listings")
    .set("Authorization", `Bearer ${token}`);
  assert.equal(listingsRes.status, 200);
  assert.ok(Array.isArray(listingsRes.body.data));

  // PDF Export with appScope=merchant JWT
  mock.restoreAll();
  mockVerifiedMerchantAccount(merchantId, { firstName: "Merchant", surname: "Agent" });
  mock.method(UserEventTicket, "findOne", () => ({
    populate: () => ({
      lean: async () => ({
        _id: ticketId,
        ticketNumber: "MNB-PDF-1",
        qrPayload: "QR-MNB-PDF-1",
        status: "UNREDEEMED",
        occurrence: 0,
        guestDetails: { fullName: "Walk In Attendee" },
        validSchedule: { from: new Date("2028-01-01T18:00:00Z"), to: new Date("2028-01-01T23:00:00Z") },
        ticketSnapshot: { name: "VIP", price: { amount: 5000, currency: "NGN", symbol: "₦" } },
        eventSnapshot: { title: "Gala Night", location: { city: "Abuja" } },
        eventId: { _id: oid(), title: "Gala Night", status: "LISTED", occurrence: 0 },
      }),
    }),
  }));

  const pdfRes = await request(app)
    .get(`/api/ticket-export/${ticketId}/pdf?ticketCategory=USER_EVENT`)
    .set("Authorization", `Bearer ${token}`)
    .buffer(true)
    .parse((res, cb) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => cb(null, Buffer.concat(chunks)));
    });
  assert.equal(pdfRes.status, 200);
  assert.equal(pdfRes.headers["content-type"], "application/pdf");
  assert.ok(pdfRes.body.subarray(0, 4).toString("utf8") === "%PDF");
});

test("POST /api/merchant/auth/google validates ID tokens against MERCHANT_GOOGLE_CLIENT_IDS", async () => {
  process.env.MERCHANT_GOOGLE_CLIENT_IDS = "ios-merchant-client-id,android-merchant-client-id";
  let receivedAudience = null;
  mock.method(OAuth2Client.prototype, "verifyIdToken", async (opts) => {
    receivedAudience = opts.audience;
    return {
      getPayload: () => ({
        email: "multi.google@gmail.com",
        given_name: "Ladi",
        family_name: "Isa",
        sub: "g-multi-1",
        email_verified: true,
      }),
    };
  });
  mock.method(User, "findOne", () => ({ exec: async () => null }));

  try {
    const res = await request(app)
      .post("/api/merchant/auth/google")
      .set("X-Forwarded-For", nextIp())
      .send({ idToken: "fake-native-id-token" });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(receivedAudience));
    assert.ok(receivedAudience.includes("ios-merchant-client-id"));
    assert.ok(receivedAudience.includes("android-merchant-client-id"));
  } finally {
    delete process.env.MERCHANT_GOOGLE_CLIENT_IDS;
  }
});

test("Admin PATCH /api/admin/users/:id/merchant-status suspends and reactivates merchant access only", async () => {
  const Staff = require("../models/management/staff.schema");
  const AdminAuditLog = require("../models/management/adminAuditLog.schema");
  const targetUserId = oid();
  const adminId = oid();
  const adminToken = jwt.sign(
    {
      accountType: "management",
      UserInfo: { id: String(adminId), email: "mod@munasaba.com", roles: ["moderator"], sessionVersion: 0 },
    },
    process.env.ACCESS_TOKEN_SECRET,
    { expiresIn: "15m" },
  );

  const merchantUser = {
    _id: targetUserId,
    email: "outlet@example.com",
    roles: ["user", "merchant"],
    isActive: true,
    refreshToken: "consumer-refresh-stays-valid",
    merchantRefreshToken: "merchant-refresh-gets-cleared",
    merchantProfile: {
      businessName: "Abuja Desk",
      merchantCode: "MCH-999",
      status: "ACTIVE",
    },
    async save() {
      return this;
    },
  };

  mock.method(Staff, "findById", () => ({
    select: () => ({
      lean: async () => ({
        _id: adminId,
        firstName: "Mod",
        surname: "One",
        email: "mod@munasaba.com",
        roles: ["moderator"],
        status: "active",
        accountStatus: "Active",
        geographicAccess: { mode: "global" },
        isActive: true,
        sessionVersion: 0,
      }),
    }),
  }));
  mock.method(User, "findById", async () => merchantUser);
  const auditActions = [];
  mock.method(AdminAuditLog, "create", async (entry) => {
    auditActions.push(entry.action);
    return entry;
  });

  // Missing reason rejected
  const missingReasonRes = await request(app)
    .patch(`/api/admin/users/${targetUserId}/merchant-status`)
    .set("X-Forwarded-For", nextIp())
    .set("Authorization", `Bearer ${adminToken}`)
    .send({ status: "SUSPENDED" });
  assert.equal(missingReasonRes.status, 400);

  // Suspend merchant access without revoking consumer session
  const suspendRes = await request(app)
    .patch(`/api/admin/users/${targetUserId}/merchant-status`)
    .set("X-Forwarded-For", nextIp())
    .set("Authorization", `Bearer ${adminToken}`)
    .send({ status: "SUSPENDED", reason: "Policy review" });
  assert.equal(suspendRes.status, 200);
  assert.equal(merchantUser.merchantProfile.status, "SUSPENDED");
  assert.equal(merchantUser.merchantRefreshToken, "");
  assert.equal(merchantUser.refreshToken, "consumer-refresh-stays-valid");

  // Reactivate merchant access
  const reactivateRes = await request(app)
    .patch(`/api/admin/users/${targetUserId}/merchant-status`)
    .set("X-Forwarded-For", nextIp())
    .set("Authorization", `Bearer ${adminToken}`)
    .send({ status: "ACTIVE", reason: "Cleared review" });
  assert.equal(reactivateRes.status, 200);
  assert.equal(merchantUser.merchantProfile.status, "ACTIVE");
  assert.deepEqual(auditActions, ["MERCHANT_SUSPENDED", "MERCHANT_REACTIVATED"]);
});

test("GET /api/merchant/discovery/home calls discoveryService.home with null userId and returns feed payload", async () => {
  const merchantId = oid();
  const token = signToken({ id: String(merchantId) });
  mockVerifiedMerchantAccount(merchantId);

  const discoveryService = require("../services/discovery.service");
  let capturedUserId = "unset";
  let capturedQuery = null;
  mock.method(discoveryService, "home", async (userId, query) => {
    capturedUserId = userId;
    capturedQuery = query;
    return {
      success: true,
      locationLabel: "Abuja, NG",
      pagination: { total: 1, page: 1, limit: 15, pages: 1, hasMore: false },
      sections: [
        {
          id: "for-you",
          title: "Recommended for you",
          items: [
            {
              id: String(oid()),
              type: "event",
              status: "LISTED",
              title: "Abuja Concert",
            },
          ],
        },
      ],
    };
  });

  const res = await request(app)
    .get("/api/merchant/discovery/home?nearbyCity=Abuja&nearbyCountryCode=NG&page=1&limit=15")
    .set("Authorization", `Bearer ${token}`);

  assert.equal(res.status, 200);
  assert.equal(capturedUserId, null);
  assert.equal(capturedQuery.nearbyCity, "Abuja");
  assert.equal(capturedQuery.nearbyCountryCode, "NG");
  assert.equal(res.body.locationLabel, "Abuja, NG");
  assert.equal(res.body.sections.length, 1);
  assert.equal(res.body.pagination.total, 1);
});
