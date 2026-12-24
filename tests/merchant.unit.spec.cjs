process.env.NODE_ENV = "test";
process.env.QR_SIGNING_SECRET = "merchant-test-secret";

const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const User = require("../models/client/user.schema");
const Event = require("../models/client/event.schema");
const Ticket = require("../models/client/eventTicketType.schema");
const UserEventTicket = require("../models/client/userEventTicket.schema");
const requireMerchant = require("../middleware/requireMerchant");
const { createTicketsForBooking } = require("../controllers/client/userEventTicket.controller");
const { eventMoneyBreakdown } = require("../services/eventMoney.service");
const {
  merchantSignupSchema,
  merchantEventSaleSchema,
  merchantVenueSaleSchema,
} = require("../utils/merchantValidationSchemas");

afterEach(() => mock.restoreAll());

function createMockRes() {
  const res = {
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
  return res;
}

test("requireMerchant rejects client appScope tokens", async () => {
  const req = { user: { id: "u1", roles: ["user", "merchant"], appScope: "client" } };
  const res = createMockRes();
  let calledNext = false;

  await requireMerchant(req, res, () => {
    calledNext = true;
  });

  assert.equal(calledNext, false);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, "MERCHANT_SCOPE_REQUIRED");
});

test("requireMerchant rejects accounts without merchant role", async () => {
  const req = { user: { id: "u1", roles: ["user"], appScope: "merchant" } };
  const res = createMockRes();
  let calledNext = false;

  await requireMerchant(req, res, () => {
    calledNext = true;
  });

  assert.equal(calledNext, false);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, "MERCHANT_ROLE_REQUIRED");
});

test("requireMerchant rejects suspended merchant accounts", async () => {
  mock.method(User, "findById", () => ({
    select: () => ({
      lean: async () => ({ _id: "u1", merchantProfile: { status: "SUSPENDED" } }),
    }),
  }));

  const req = { user: { id: "u1", roles: ["user", "merchant"], appScope: "merchant" } };
  const res = createMockRes();
  let calledNext = false;

  await requireMerchant(req, res, () => {
    calledNext = true;
  });

  assert.equal(calledNext, false);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, "MERCHANT_SUSPENDED");
});

test("requireMerchant allows active merchant with merchant appScope", async () => {
  mock.method(User, "findById", () => ({
    select: () => ({
      lean: async () => ({ _id: "u1", merchantProfile: { status: "ACTIVE" } }),
    }),
  }));

  const req = { user: { id: "u1", roles: ["user", "merchant"], appScope: "merchant" } };
  const res = createMockRes();
  let calledNext = false;

  await requireMerchant(req, res, () => {
    calledNext = true;
  });

  assert.equal(calledNext, true);
  assert.equal(res.statusCode, 200);
});

test("createTicketsForBooking assigns recipientUser when matched and records merchant provenance", async () => {
  const eventId = new mongoose.Types.ObjectId();
  const ticketTypeId = new mongoose.Types.ObjectId();
  const merchantId = new mongoose.Types.ObjectId();
  const recipientId = new mongoose.Types.ObjectId();
  const bookingId = new mongoose.Types.ObjectId();

  mock.method(Event, "findById", () => ({
    session: () => ({
      populate: () => ({
        lean: async () => ({
          _id: eventId,
          title: "Kano Music Night",
          eventType: "CONCERT",
          schedule: { from: new Date("2027-01-01T18:00:00Z"), to: new Date("2027-01-01T23:00:00Z") },
          createdBy: { firstName: "Host", surname: "One", email: "host@example.com" },
        }),
      }),
    }),
  }));

  mock.method(Ticket, "find", () => ({
    session: () => ({
      lean: async () => [
        {
          _id: ticketTypeId,
          name: "VIP",
          ticketType: "PAID",
          currency: { code: "NGN", symbol: "₦" },
        },
      ],
    }),
  }));

  let insertedDocs = [];
  mock.method(UserEventTicket, "insertMany", async (docs) => {
    insertedDocs = docs;
    return docs;
  });

  await createTicketsForBooking({
    _id: bookingId,
    eventId,
    buyer: merchantId,
    issuedBy: merchantId,
    recipientUser: recipientId,
    saleChannel: "MERCHANT",
    walkInBuyer: false,
    guestDetails: {
      fullName: "Ibrahim Musa",
      phoneNumber: "+2348012345678",
      email: "ibrahim@example.com",
    },
    items: [{ ticketId: ticketTypeId, name: "VIP", quantity: 2, pricePerUnit: 500000 }],
  });

  assert.equal(insertedDocs.length, 2);
  assert.equal(String(insertedDocs[0].owner), String(recipientId));
  assert.equal(String(insertedDocs[0].issuedBy), String(merchantId));
  assert.equal(insertedDocs[0].saleChannel, "MERCHANT");
  assert.equal(insertedDocs[0].walkInBuyer, false);
  assert.equal(insertedDocs[0].guestDetails.fullName, "Ibrahim Musa");
});

test("createTicketsForBooking falls back to merchant buyer for walk-in without Munasaba account", async () => {
  const eventId = new mongoose.Types.ObjectId();
  const ticketTypeId = new mongoose.Types.ObjectId();
  const merchantId = new mongoose.Types.ObjectId();
  const bookingId = new mongoose.Types.ObjectId();

  mock.method(Event, "findById", () => ({
    session: () => ({
      populate: () => ({
        lean: async () => ({
          _id: eventId,
          title: "Art Fair",
          eventType: "EXHIBITION",
          schedule: { from: new Date("2027-02-01T10:00:00Z"), to: new Date("2027-02-01T18:00:00Z") },
          createdBy: { firstName: "Host", surname: "Two", email: "host2@example.com" },
        }),
      }),
    }),
  }));

  mock.method(Ticket, "find", () => ({
    session: () => ({
      lean: async () => [
        {
          _id: ticketTypeId,
          name: "Regular",
          ticketType: "PAID",
          currency: { code: "NGN", symbol: "₦" },
        },
      ],
    }),
  }));

  let insertedDocs = [];
  mock.method(UserEventTicket, "insertMany", async (docs) => {
    insertedDocs = docs;
    return docs;
  });

  await createTicketsForBooking({
    _id: bookingId,
    eventId,
    buyer: merchantId,
    issuedBy: merchantId,
    recipientUser: null,
    saleChannel: "MERCHANT",
    walkInBuyer: true,
    guestDetails: {
      fullName: "Walk In Buyer",
      phoneNumber: "+2348099998888",
    },
    items: [{ ticketId: ticketTypeId, name: "Regular", quantity: 1, pricePerUnit: 200000 }],
  });

  assert.equal(insertedDocs.length, 1);
  assert.equal(String(insertedDocs[0].owner), String(merchantId));
  assert.equal(insertedDocs[0].walkInBuyer, true);
  assert.equal(insertedDocs[0].saleChannel, "MERCHANT");
});

test("eventMoneyBreakdown counts MERCHANT channel sales in online gateway revenue", () => {
  const report = eventMoneyBreakdown([
    {
      currency: "NGN",
      saleChannel: "MERCHANT",
      paymentStatus: "COMPLETED",
      status: "ACTIVE",
      subtotalAmount: 100000,
      platformFeeAmount: 15000,
      organiserPayoutAmount: 85000,
      totalAmount: 100000,
      items: [{ quantity: 2 }],
    },
  ]);

  assert.equal(report.length, 1);
  assert.equal(report[0].onlineGrossSales, 1000);
  assert.equal(report[0].onlinePlatformFees, 150);
  assert.equal(report[0].onlineNetReceived, 850);
  assert.equal(report[0].completedOrdersCount, 1);
});

test("merchantValidationSchemas validate event, venue, and signup payloads", () => {
  const validSignup = merchantSignupSchema.validate({
    firstName: "Amina",
    surname: "Bello",
    email: "amina@outlet.ng",
    password: "password123",
    dob: "1995-03-10",
    businessName: "Amina Tickets",
  });
  assert.equal(validSignup.error, undefined);

  const validEventSale = merchantEventSaleSchema.validate({
    eventId: "65f0a1b2c3d4e5f60708090a",
    items: [{ product: "65f0a1b2c3d4e5f60708090b", quantity: 2 }],
    paymentMethod: "CARD",
    customerPaymentMethod: "CASH",
    guestDetails: { fullName: "Sadiq Umar", phoneNumber: "+2348011122233" },
    idempotencyKey: "mch_order_1234567890",
  });
  assert.equal(validEventSale.error, undefined);

  const validVenueSale = merchantVenueSaleSchema.validate({
    eventCenterId: "65f0a1b2c3d4e5f60708090c",
    bookingUnit: "day",
    selectedDates: [{ date: "2027-04-12" }],
    customerPaymentMethod: "POS",
    guestDetails: { fullName: "Zainab Ali", phoneNumber: "+2348022233344" },
  });
  assert.equal(validVenueSale.error, undefined);

  const invalidSale = merchantEventSaleSchema.validate({
    eventId: "bad-id",
    items: [],
    paymentMethod: "CARD",
    customerPaymentMethod: "CASH",
    guestDetails: { fullName: "A", phoneNumber: "1" },
    idempotencyKey: "short",
  });
  assert.ok(invalidSale.error);
});

test("verifyJWT restricts appScope=merchant tokens to merchant and ticket-export routes", async () => {
  const jwt = require("jsonwebtoken");
  process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || "merchant-jwt-secret";
  const verifyJWT = require("../middleware/verifyJWT");

  const token = jwt.sign(
    {
      accountType: "client",
      appScope: "merchant",
      UserInfo: { id: "m1", email: "m@test.com", roles: ["user", "merchant"], sessionVersion: 0 },
    },
    process.env.ACCESS_TOKEN_SECRET,
  );

  const blockedRes = createMockRes();
  let blockedNext = false;
  await verifyJWT(
    { headers: { authorization: `Bearer ${token}` }, originalUrl: "/api/events/123" },
    blockedRes,
    () => { blockedNext = true; },
  );
  assert.equal(blockedNext, false);
  assert.equal(blockedRes.statusCode, 403);
  assert.equal(blockedRes.body.code, "MERCHANT_SCOPE_RESTRICTED");

  mock.method(User, "findById", () => ({
    select: () => ({
      lean: async () => ({
        _id: "m1",
        email: "m@test.com",
        roles: ["user", "merchant"],
        isActive: true,
        sessionVersion: 0,
      }),
    }),
  }));

  for (const allowedUrl of ["/api/merchant/sales", "/api/ticket-export/abc/pdf"]) {
    const allowedRes = createMockRes();
    let allowedNext = false;
    await verifyJWT(
      { headers: { authorization: `Bearer ${token}` }, originalUrl: allowedUrl },
      allowedRes,
      () => { allowedNext = true; },
    );
    assert.equal(allowedNext, true, `Expected ${allowedUrl} to pass verifyJWT`);
  }
});

test("getAllMyTickets includes recipientUser venues and excludes merchant walk-in pollution", async () => {
  const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
  const { getAllMyTickets } = require("../controllers/client/ticket.controller");

  let venueFilter = null;
  let ticketFilter = null;
  mock.method(EventCenterBooking, "find", (filter) => {
    venueFilter = filter;
    return {
      populate: () => ({ sort: () => ({ lean: async () => [] }) }),
    };
  });
  mock.method(UserEventTicket, "find", (filter) => {
    ticketFilter = filter;
    return {
      populate: () => ({ populate: () => ({ sort: () => ({ lean: async () => [] }) }) }),
    };
  });

  const res = createMockRes();
  await getAllMyTickets({ user: { id: "user-1" } }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(venueFilter, {
    paymentStatus: { $in: ["COMPLETED", "REFUNDED", "FAILED_REFUND"] },
    $or: [
      { buyer: "user-1", saleChannel: { $ne: "MERCHANT" } },
      { recipientUser: "user-1" },
    ],
  });
  assert.deepEqual(ticketFilter, {
    owner: "user-1",
    $or: [
      { saleChannel: { $ne: "MERCHANT" } },
      { walkInBuyer: { $ne: true } },
      { issuedBy: { $ne: "user-1" } },
    ],
  });
});

test("validateTicket displays customer guestDetails instead of merchant buyer for MERCHANT venue sales", async () => {
  const EventCenter = require("../models/client/eventCenter.schema");
  const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
  const attendanceService = require("../services/bookingAttendance.service");
  const { validateTicket } = require("../controllers/client/eventCenterTicket.controller");

  const venueId = new mongoose.Types.ObjectId();
  const hostId = new mongoose.Types.ObjectId();
  let callCount = 0;

  mock.method(EventCenterBooking, "findOne", () => {
    callCount += 1;
    if (callCount === 1) {
      return {
        select: () => ({ lean: async () => ({ _id: "vb1", eventCenter: venueId }) }),
      };
    }
    return {
      populate: () => ({
        populate: async () => ({
          _id: "vb1",
          ticketNumber: "MNS-123",
          saleChannel: "MERCHANT",
          buyer: { firstName: "Merchant", surname: "Outlet" },
          guestDetails: { fullName: "Amina Customer", phoneNumber: "+2348011111111" },
          eventCenter: { _id: venueId, venueName: "Grand Hall" },
          venueSnapshot: { venueName: "Grand Hall" },
        }),
      }),
    };
  });
  mock.method(EventCenter, "findById", () => ({
    select: () => ({ lean: async () => ({ _id: venueId, createdBy: hostId }) }),
  }));
  mock.method(attendanceService, "checkInCurrentSession", async () => ({
    recordedAt: new Date("2027-01-01T10:00:00Z"),
  }));

  const res = createMockRes();
  await validateTicket({ user: { id: String(hostId) }, body: { ticketNumber: "MNS-123" } }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.guestName, "Amina Customer");
});

test("eventCheckoutAttempt identity changes fingerprint when guestDetails change", () => {
  const { identity } = require("../services/eventCheckoutAttempt.service");
  const base = {
    idempotencyKey: "mch_attempt_key_123456",
    eventId: "65f0a1b2c3d4e5f60708090a",
    paymentMethod: "CARD",
    items: [{ product: "65f0a1b2c3d4e5f60708090b", quantity: 1 }],
  };
  const first = identity({
    ...base,
    guestDetails: { fullName: "Buyer One", phoneNumber: "+2348011111111", email: "one@test.com" },
  });
  const second = identity({
    ...base,
    guestDetails: { fullName: "Buyer Two", phoneNumber: "+2348011111111", email: "one@test.com" },
  });
  assert.notEqual(first.checkoutFingerprint, second.checkoutFingerprint);
});

test("buildUnifiedLedgerEntries labels MERCHANT channel as Merchant Ticket", () => {
  const { buildUnifiedLedgerEntries } = require("../services/financeLedger.service");
  const entries = buildUnifiedLedgerEntries({
    eventBookings: [
      {
        _id: new mongoose.Types.ObjectId(),
        eventId: { _id: new mongoose.Types.ObjectId(), title: "Food Fest" },
        saleChannel: "MERCHANT",
        paymentStatus: "COMPLETED",
        paymentMethod: "CARD",
        subtotalAmount: 50000,
        organiserPayoutAmount: 42500,
        organiserFeeAmount: 7500,
        totalAmount: 50000,
        items: [{ quantity: 1 }],
        guestDetails: { fullName: "Walk In" },
        createdAt: new Date(),
      },
    ],
  });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].title, "Merchant Ticket - Food Fest");
  assert.equal(entries[0].subCategory, "MERCHANT_TICKET");
});

test("handleMerchantLogin auto-adds merchant role to existing user and signals needsMerchantSetup", async () => {
  const bcrypt = require("bcrypt");
  process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || "merchant-jwt-secret";
  process.env.REFRESH_TOKEN_SECRET = process.env.REFRESH_TOKEN_SECRET || "merchant-refresh-secret";
  const { handleMerchantLogin } = require("../controllers/client/merchantAuth.controller");

  const fakeUser = {
    _id: new mongoose.Types.ObjectId(),
    email: "existing@munasaba.test",
    firstName: "Sani",
    surname: "Kano",
    password: "hashed-password",
    roles: ["user"],
    isActive: true,
    sessionVersion: 0,
    merchantProfile: undefined,
    async save() { return this; },
  };

  mock.method(User, "findOne", () => ({ exec: async () => fakeUser }));
  mock.method(bcrypt, "compare", async () => true);

  const res = createMockRes();
  await handleMerchantLogin(
    { body: { email: "existing@munasaba.test", password: "secret" } },
    res,
    () => {},
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.ok(fakeUser.roles.includes("merchant"));
  assert.ok(res.body.data.user.roles.includes("merchant"));
  assert.ok(res.body.data.user.merchantProfile.merchantCode.startsWith("MCH-"));
  assert.equal(res.body.data.needsMerchantSetup, true);

  fakeUser.merchantProfile.businessName = "Sani Desk";
  const res2 = createMockRes();
  await handleMerchantLogin(
    { body: { email: "existing@munasaba.test", password: "secret" } },
    res2,
    () => {},
  );
  assert.equal(res2.body.data.needsMerchantSetup, false);
});

test("merchantSignupSchema validates Google and Apple OAuth signup payloads and merchantAuth routes mount /google and /apple", () => {
  const googleRes = merchantSignupSchema.validate({
    firstName: "Amina",
    surname: "Bello",
    email: "amina@gmail.com",
    dob: "1995-03-10",
    businessName: "Amina Tickets",
    authProvider: "google",
    googleId: "google-sub-123",
    googleSignupToken: "signed-token",
  });
  assert.equal(googleRes.error, undefined);

  const appleRes = merchantSignupSchema.validate({
    firstName: "Musa",
    surname: "Dan",
    email: "musa@icloud.com",
    dob: "1992-01-01",
    businessName: "Musa Desk",
    authProvider: "apple",
    appleId: "apple-sub-456",
    appleSignupToken: "signed-apple-token",
  });
  assert.equal(appleRes.error, undefined);

  const router = require("../routes/client/merchantAuth.route");
  const paths = router.stack
    .filter((layer) => layer.route)
    .map((layer) => layer.route.path);
  assert.ok(paths.includes("/google"));
  assert.ok(paths.includes("/apple"));
});

test("Mongoose schemas accept merchant provenance fields and hide merchantRefreshToken by default", () => {
  const EventBooking = require("../models/client/eventBooking.schema");
  const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
  const merchantId = new mongoose.Types.ObjectId();
  const recipientId = new mongoose.Types.ObjectId();

  assert.equal(User.schema.path("merchantRefreshToken").options.select, false);

  const userDoc = new User({
    firstName: "Amina",
    surname: "Bello",
    email: "amina.schema@example.com",
    password: "hashed-password",
    dob: new Date("1995-03-10"),
    roles: ["user", "merchant"],
    merchantRefreshToken: "secret-merchant-refresh",
    merchantProfile: {
      businessName: "Amina Box Office",
      outletAddress: "Wuse II, Abuja",
      merchantCode: "MCH-SCHEMA01",
      status: "ACTIVE",
      activatedAt: new Date(),
    },
  });
  assert.equal(userDoc.validateSync(), undefined);
  assert.equal(userDoc.merchantProfile.businessName, "Amina Box Office");

  const eventBookingDoc = new EventBooking({
    eventId: new mongoose.Types.ObjectId(),
    buyer: merchantId,
    issuedBy: merchantId,
    recipientUser: recipientId,
    payerEmail: "merchant@example.com",
    saleChannel: "MERCHANT",
    walkInBuyer: false,
    customerPaymentMethod: "POS",
    settlementSource: "GATEWAY",
    paymentMethod: "CARD",
    totalAmount: 500000,
    items: [
      {
        ticketId: new mongoose.Types.ObjectId(),
        name: "VIP",
        quantity: 1,
        pricePerUnit: 500000,
        totalPrice: 500000,
      },
    ],
  });
  assert.equal(eventBookingDoc.validateSync(), undefined);

  const userTicketDoc = new UserEventTicket({
    bookingId: eventBookingDoc._id,
    eventId: eventBookingDoc.eventId,
    ticketTypeId: new mongoose.Types.ObjectId(),
    owner: recipientId,
    issuedBy: merchantId,
    saleChannel: "MERCHANT",
    walkInBuyer: false,
    ticketName: "VIP",
    ticketNumber: "MNB-SCHEMA-1",
    eventSnapshot: {
      title: "Schema Fest",
      schedule: { startDate: new Date("2027-01-01T10:00:00Z"), endDate: new Date("2027-01-01T18:00:00Z") },
    },
    ticketSnapshot: {
      name: "VIP",
      ticketType: "PAID",
    },
  });
  assert.equal(userTicketDoc.validateSync(), undefined);

  const venueBookingDoc = new EventCenterBooking({
    buyer: merchantId,
    organiser: new mongoose.Types.ObjectId(),
    eventCenter: new mongoose.Types.ObjectId(),
    issuedBy: merchantId,
    recipientUser: recipientId,
    payerEmail: "merchant@example.com",
    saleChannel: "MERCHANT",
    customerPaymentMethod: "CASH",
    settlementSource: "GATEWAY",
    selectedDates: [{ date: new Date("2027-02-01T00:00:00Z") }],
    bookingUnit: "day",
    duration: 1,
    totalPrice: { amount: 150000, currency: "NGN" },
  });
  assert.equal(venueBookingDoc.validateSync(), undefined);
});
