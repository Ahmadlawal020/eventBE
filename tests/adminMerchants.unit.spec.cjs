process.env.QR_SIGNING_SECRET =
  process.env.QR_SIGNING_SECRET || "admin-merchants-test-qr-secret";
const test = require("node:test");
const assert = require("node:assert/strict");
const { mock } = require("node:test");
const mongoose = require("mongoose");

const User = require("../models/client/user.schema");
const Event = require("../models/client/event.schema");
const EventCenter = require("../models/client/eventCenter.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const AdminAuditLog = require("../models/management/adminAuditLog.schema");
const {
  getMerchantOverview,
  updateMerchantStatus,
  updateMerchantProfile,
  listMerchantSales,
  exportMerchantSalesCsv,
} = require("../controllers/management/merchants.controller");

function makeQuery(result) {
  const q = {
    select() { return q; },
    populate() { return q; },
    sort() { return q; },
    skip() { return q; },
    limit() { return q; },
    async lean() { return result; },
    then(resolve, reject) { return Promise.resolve(result).then(resolve, reject); },
  };
  return q;
}

function makeRes() {
  return {
    code: 200,
    body: null,
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

test("getMerchantOverview combines event minor and venue major volumes, methods, top merchants, and recent activity", async (t) => {
  t.after(() => mock.restoreAll());

  const merchantId = new mongoose.Types.ObjectId();
  const now = new Date("2026-12-19T09:00:00Z");

  let userCountCall = 0;
  mock.method(User, "countDocuments", async () => {
    userCountCall += 1;
    return [5, 4, 1, 3, 2][userCountCall - 1] ?? 0;
  });

  mock.method(EventBooking, "aggregate", async (pipeline) => {
    const group = pipeline.find((s) => s.$group)?.$group;
    if (group?._id === "$paymentStatus") {
      return [
        { _id: "COMPLETED", count: 2, volumeMinor: 150000, tickets: 4 },
        { _id: "PENDING", count: 1, volumeMinor: 50000, tickets: 1 },
      ];
    }
    if (group?._id?.$ifNull) {
      return [{ _id: "CASH", count: 2, volumeMinor: 150000 }];
    }
    return [
      { _id: merchantId, eventCount: 2, eventVolumeMinor: 150000, lastSaleAt: now },
    ];
  });

  mock.method(EventCenterBooking, "aggregate", async (pipeline) => {
    const group = pipeline.find((s) => s.$group)?.$group;
    if (group?._id === "$paymentStatus") {
      return [{ _id: "COMPLETED", count: 1, volumeMajor: 2500 }];
    }
    if (group?._id?.$ifNull) {
      return [{ _id: "POS", count: 1, volumeMajor: 2500 }];
    }
    return [
      { _id: merchantId, venueCount: 1, venueVolumeMajor: 2500, lastSaleAt: now },
    ];
  });

  mock.method(EventBooking, "find", () =>
    makeQuery([
      {
        _id: new mongoose.Types.ObjectId(),
        eventId: { _id: new mongoose.Types.ObjectId(), title: "Food Fest", location: { city: "Abuja" } },
        issuedBy: { _id: merchantId, firstName: "Amina", surname: "Bello", merchantProfile: { businessName: "Amina Outlet", merchantCode: "MCH-0001", status: "ACTIVE" } },
        guestDetails: { fullName: "Guest One" },
        items: [{ name: "VIP", quantity: 2 }],
        totalAmount: 100000,
        currency: "NGN",
        paymentStatus: "COMPLETED",
        customerPaymentMethod: "CASH",
        paymentReference: "EV-1",
        createdAt: new Date("2026-12-19T08:00:00Z"),
      },
    ]),
  );

  mock.method(EventCenterBooking, "find", () =>
    makeQuery([
      {
        _id: new mongoose.Types.ObjectId(),
        eventCenter: { _id: new mongoose.Types.ObjectId(), venueName: "Grand Hall", location: { city: "Lagos" } },
        issuedBy: { _id: merchantId, firstName: "Amina", surname: "Bello", merchantProfile: { businessName: "Amina Outlet", merchantCode: "MCH-0001", status: "ACTIVE" } },
        guestDetails: { fullName: "Guest Two" },
        totalPrice: { amount: 2500, currency: "NGN" },
        paymentStatus: "COMPLETED",
        customerPaymentMethod: "POS",
        paymentReference: "VN-1",
        createdAt: new Date("2026-12-19T09:00:00Z"),
      },
    ]),
  );

  mock.method(User, "find", () =>
    makeQuery([
      {
        _id: merchantId,
        firstName: "Amina",
        surname: "Bello",
        email: "amina@example.com",
        isIdentityVerified: true,
        merchantProfile: { businessName: "Amina Outlet", merchantCode: "MCH-0001", status: "ACTIVE" },
      },
    ]),
  );

  const res = makeRes();
  await getMerchantOverview({}, res);

  assert.equal(res.code, 200);
  assert.equal(res.body.data.merchants.total, 5);
  assert.equal(res.body.data.merchants.suspended, 1);
  // 150000 minor + (2500 * 100) minor = 400000 minor
  assert.equal(res.body.data.sales.completedVolumeMinor, 400000);
  assert.equal(res.body.data.sales.ticketsSold, 4);
  assert.equal(res.body.data.sales.venueSalesCount, 1);
  assert.equal(res.body.data.topMerchants[0].businessName, "Amina Outlet");
  assert.equal(res.body.data.topMerchants[0].completedVolumeMinor, 400000);
  assert.equal(res.body.data.recentActivity.length, 2);
  assert.equal(res.body.data.recentActivity[0].kind, "venue");
  assert.equal(res.body.data.paymentMethodBreakdown[0].method, "POS");
  assert.equal(res.body.data.paymentMethodBreakdown[0].volumeMinor, 250000);
});

test("updateMerchantStatus suspends merchant, revokes sessions, and records audit log", async (t) => {
  t.after(() => mock.restoreAll());

  const merchantId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  let saved = false;
  const userDoc = {
    _id: merchantId,
    firstName: "Musa",
    surname: "Dantata",
    email: "musa@example.com",
    roles: ["user", "merchant"],
    sessionVersion: 3,
    merchantRefreshToken: "rt_secret",
    merchantProfile: {
      businessName: "Musa POS",
      merchantCode: "MCH-9999",
      status: "ACTIVE",
    },
    async save() {
      saved = true;
      return this;
    },
  };

  mock.method(User, "findOne", async () => userDoc);
  let auditPayload = null;
  mock.method(AdminAuditLog, "create", async (doc) => {
    auditPayload = Array.isArray(doc) ? doc[0] : doc;
    return auditPayload;
  });

  const res = makeRes();
  await updateMerchantStatus(
    {
      params: { id: String(merchantId) },
      body: { status: "SUSPENDED", reason: "Chargeback review" },
      user: { id: String(adminId) },
      managementStaff: {
        _id: adminId,
        firstName: "Admin",
        surname: "One",
        email: "admin@munasaba.test",
        roles: ["moderator"],
      },
      ip: "127.0.0.1",
    },
    res,
  );

  assert.equal(res.code, 200);
  assert.equal(saved, true);
  assert.equal(userDoc.merchantProfile.status, "SUSPENDED");
  assert.equal(userDoc.merchantRefreshToken, null);
  // Preserves regular Munasaba buyer/organiser app session!
  assert.equal(userDoc.sessionVersion, 3);
  assert.equal(res.body.data.merchantProfile.status, "SUSPENDED");
  assert.equal(auditPayload.action, "MERCHANT_SUSPENDED");
  assert.equal(auditPayload.metadata.reason, "Chargeback review");
});

test("updateMerchantProfile updates outlet fields and records audit log", async (t) => {
  t.after(() => mock.restoreAll());

  const merchantId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  let saved = false;
  const userDoc = {
    _id: merchantId,
    firstName: "Sadiq",
    surname: "Umar",
    email: "sadiq@example.com",
    roles: ["user", "merchant"],
    merchantProfile: {
      businessName: "Old Name",
      outletAddress: "Old Addr",
      merchantCode: "MCH-1234",
      status: "ACTIVE",
    },
    async save() {
      saved = true;
      return this;
    },
  };
  mock.method(User, "findOne", async () => userDoc);
  let auditPayload = null;
  mock.method(AdminAuditLog, "create", async (doc) => {
    auditPayload = Array.isArray(doc) ? doc[0] : doc;
    return auditPayload;
  });

  const res = makeRes();
  await updateMerchantProfile(
    {
      params: { id: String(merchantId) },
      body: { businessName: "  New Outlet  ", outletAddress: "14 Maitama Way" },
      user: { id: String(adminId) },
      managementStaff: { _id: adminId, firstName: "Admin", surname: "One", email: "admin@munasaba.test", roles: ["moderator"] },
    },
    res,
  );
  assert.equal(res.code, 200);
  assert.equal(saved, true);
  assert.equal(userDoc.merchantProfile.businessName, "New Outlet");
  assert.equal(userDoc.merchantProfile.outletAddress, "14 Maitama Way");
  assert.equal(auditPayload.action, "MERCHANT_PROFILE_UPDATED");
});

test("exportMerchantSalesCsv neutralizes formula cells and applies end-of-day date filter", async (t) => {
  t.after(() => mock.restoreAll());

  let capturedFilter = null;
  mock.method(EventBooking, "find", (filter) => {
    capturedFilter = filter;
    return makeQuery([
      {
        _id: new mongoose.Types.ObjectId(),
        eventId: { title: "=SUM(A1:A2)" },
        issuedBy: { _id: new mongoose.Types.ObjectId(), merchantProfile: { businessName: "+Outlet", merchantCode: "MCH-X" } },
        guestDetails: { fullName: "@attacker", email: "a@b.com", phoneNumber: "080" },
        items: [{ name: "GA", quantity: 1 }],
        totalAmount: 10000,
        platformFeeAmount: 500,
        currency: "NGN",
        paymentStatus: "COMPLETED",
        customerPaymentMethod: "CASH",
        paymentReference: "REF-CSV-1",
        createdAt: new Date("2026-12-19T15:30:00Z"),
      },
    ]);
  });
  mock.method(EventCenterBooking, "find", () => makeQuery([]));

  const headers = {};
  const res = {
    code: 200,
    body: "",
    setHeader(k, v) { headers[k] = v; },
    status(c) { this.code = c; return this; },
    send(b) { this.body = b; return this; },
    json(b) { this.body = b; return this; },
  };
  await exportMerchantSalesCsv({ query: { from: "2026-12-01", to: "2026-12-19" } }, res);

  assert.equal(res.code, 200);
  assert.match(headers["Content-Type"], /text\/csv/);
  assert.equal(capturedFilter.createdAt.$gte.toISOString(), "2026-12-01T00:00:00.000Z");
  assert.equal(capturedFilter.createdAt.$lte.toISOString(), "2026-12-19T23:59:59.999Z");
  assert.match(res.body, /'=SUM\(A1:A2\)/);
  assert.match(res.body, /'\+Outlet/);
  assert.match(res.body, /'@attacker/);
});

test("listMerchantSales validates filters, merges/sorts events and venues, and returns pagination + summary", async (t) => {
  t.after(() => mock.restoreAll());

  const badRes = makeRes();
  await listMerchantSales({ query: { type: "invalid" } }, badRes);
  assert.equal(badRes.code, 400);

  const badStatusRes = makeRes();
  await listMerchantSales({ query: { status: "BOGUS" } }, badStatusRes);
  assert.equal(badStatusRes.code, 400);

  const badMethodRes = makeRes();
  await listMerchantSales({ query: { paymentMethod: "CRYPTO" } }, badMethodRes);
  assert.equal(badMethodRes.code, 400);

  mock.method(EventBooking, "find", () =>
    makeQuery([
      {
        _id: new mongoose.Types.ObjectId(),
        eventId: { title: "Concert" },
        issuedBy: { _id: new mongoose.Types.ObjectId(), merchantProfile: { businessName: "Outlet A", merchantCode: "MCH-A" } },
        guestDetails: { fullName: "Ali" },
        items: [{ name: "Regular", quantity: 1 }],
        totalAmount: 50000,
        currency: "NGN",
        paymentStatus: "COMPLETED",
        customerPaymentMethod: "CASH",
        paymentReference: "REF-EV-1",
        createdAt: new Date("2026-12-18T10:00:00Z"),
      },
    ]),
  );
  mock.method(EventBooking, "countDocuments", async () => 1);
  mock.method(EventBooking, "aggregate", async () => [{ _id: null, count: 1, volumeMinor: 50000 }]);

  mock.method(EventCenterBooking, "find", () =>
    makeQuery([
      {
        _id: new mongoose.Types.ObjectId(),
        eventCenter: { venueName: "Emerald Hall" },
        issuedBy: { _id: new mongoose.Types.ObjectId(), merchantProfile: { businessName: "Outlet B", merchantCode: "MCH-B" } },
        guestDetails: { fullName: "Zainab" },
        totalPrice: { amount: 1200, currency: "NGN" },
        paymentStatus: "COMPLETED",
        customerPaymentMethod: "TRANSFER",
        paymentReference: "REF-VN-1",
        createdAt: new Date("2026-12-19T10:00:00Z"),
      },
    ]),
  );
  mock.method(EventCenterBooking, "countDocuments", async () => 1);
  mock.method(EventCenterBooking, "aggregate", async () => [{ _id: null, count: 1, volumeMajor: 1200 }]);

  const res = makeRes();
  await listMerchantSales({ query: { type: "all", page: "1", limit: "20" } }, res);

  assert.equal(res.code, 200);
  assert.equal(res.body.data.items.length, 2);
  assert.equal(res.body.data.items[0].kind, "venue");
  assert.equal(res.body.data.items[1].kind, "event");
  assert.equal(res.body.data.summary.totalRecords, 2);
  assert.equal(res.body.data.summary.completedCount, 2);
  // 50000 minor + 1200 * 100 minor = 170000 minor
  assert.equal(res.body.data.summary.completedVolumeMinor, 170000);
  assert.equal(res.body.data.pagination.total, 2);
  assert.equal(res.body.data.pagination.pages, 1);
});

test("merchant endpoints restrict catalogue, detail, quote, and sale to Munasaba Verified listings", async (t) => {
  t.after(() => mock.restoreAll());

  const {
    getMerchantEventById,
    getMerchantVenueById,
    quoteMerchantEventSale,
    quoteMerchantVenueSale,
    createMerchantEventSale,
    createMerchantVenueSale,
  } = require("../controllers/client/merchantSales.controller");
  const { getListings } = require("../controllers/client/listings.controller");
  const Ticket = require("../models/client/eventTicketType.schema");
  const listingId = new mongoose.Types.ObjectId();

  // 1. listingsController filters out unverified & stale-occurrence listings when munasabaVerifiedOnly: true
  let capturedEventQuery;
  let capturedCenterQuery;
  mock.method(Event, "find", (q) => {
    capturedEventQuery = q;
    return makeQuery([
      { _id: new mongoose.Types.ObjectId(), title: "Verified Live", status: "LISTED", occurrence: 2, munasabaVerification: { status: "VERIFIED", verifiedOccurrence: 2 } },
      { _id: new mongoose.Types.ObjectId(), title: "Stale Occ", status: "LISTED", occurrence: 3, munasabaVerification: { status: "VERIFIED", verifiedOccurrence: 2 } },
      { _id: new mongoose.Types.ObjectId(), title: "Standard KYC", status: "LISTED", occurrence: 0, munasabaVerification: { status: "NONE" } },
    ]);
  });
  mock.method(Ticket, "find", () => makeQuery([]));
  mock.method(EventCenter, "find", (q) => {
    capturedCenterQuery = q;
    return makeQuery([
      { _id: new mongoose.Types.ObjectId(), venueName: "Verified Hall", status: "LISTED", munasabaVerification: { status: "VERIFIED" } },
      { _id: new mongoose.Types.ObjectId(), venueName: "Unverified Hall", status: "LISTED", munasabaVerification: { status: "REQUESTED" } },
    ]);
  });

  const listRes = makeRes();
  await getListings({ query: {} }, listRes, { munasabaVerifiedOnly: true });
  assert.equal(listRes.code, 200);
  assert.equal(capturedEventQuery["munasabaVerification.status"], "VERIFIED");
  assert.equal(capturedCenterQuery["munasabaVerification.status"], "VERIFIED");
  assert.deepEqual(
    listRes.body.data.map((d) => d.title || d.venueName).sort(),
    ["Verified Hall", "Verified Live"],
  );

  // 2. Detail endpoints return 404 for unverified or stale occurrence
  mock.restoreAll();
  mock.method(Event, "findOne", () =>
    makeQuery({ _id: listingId, status: "LISTED", occurrence: 2, munasabaVerification: { status: "VERIFIED", verifiedOccurrence: 1 } }),
  );
  const evDetailRes = makeRes();
  await getMerchantEventById({ params: { id: String(listingId) } }, evDetailRes);
  assert.equal(evDetailRes.code, 404);

  mock.method(EventCenter, "findOne", () =>
    makeQuery({ _id: listingId, status: "LISTED", munasabaVerification: { status: "NONE" } }),
  );
  const vnDetailRes = makeRes();
  await getMerchantVenueById({ params: { id: String(listingId) } }, vnDetailRes);
  assert.equal(vnDetailRes.code, 404);

  // 3. Quote and sale endpoints return 403 MUNASABA_VERIFIED_REQUIRED for unverified listings
  mock.method(Event, "findById", () =>
    makeQuery({ _id: listingId, status: "LISTED", occurrence: 0, munasabaVerification: { status: "NONE" } }),
  );
  const evQuoteRes = makeRes();
  await quoteMerchantEventSale({ body: { eventId: String(listingId) } }, evQuoteRes);
  assert.equal(evQuoteRes.code, 403);
  assert.equal(evQuoteRes.body.code, "MUNASABA_VERIFIED_REQUIRED");

  mock.method(EventBooking, "findOne", () => makeQuery(null));
  mock.method(User, "findById", () => makeQuery({ _id: listingId, email: "m@test.com", isActive: true }));
  const evSaleRes = makeRes();
  await createMerchantEventSale(
    {
      user: { id: String(listingId) },
      body: {
        eventId: String(listingId),
        items: [{ product: String(new mongoose.Types.ObjectId()), quantity: 1 }],
        paymentMethod: "CARD",
        settlementSource: "GATEWAY",
        customerPaymentMethod: "CASH",
        guestDetails: { fullName: "Walk In", phoneNumber: "+2348000000000" },
        idempotencyKey: "mch_unverified_gate_1",
      },
    },
    evSaleRes,
  );
  assert.equal(evSaleRes.code, 403);
  assert.equal(evSaleRes.body.code, "MUNASABA_VERIFIED_REQUIRED");

  mock.method(EventCenter, "findById", async () => ({
    _id: listingId,
    createdBy: new mongoose.Types.ObjectId(),
    status: "LISTED",
    archivedAt: null,
    munasabaVerification: { status: "REVOKED" },
  }));
  const vnQuoteRes = makeRes();
  await quoteMerchantVenueSale(
    { body: { eventCenterId: String(listingId), selectedDates: [], bookingUnit: "day" } },
    vnQuoteRes,
  );
  assert.equal(vnQuoteRes.code, 403);
  assert.equal(vnQuoteRes.body.code, "MUNASABA_VERIFIED_REQUIRED");

  const vnSaleRes = makeRes();
  await createMerchantVenueSale(
    {
      user: { id: String(listingId) },
      body: {
        eventCenterId: String(listingId),
        selectedDates: [],
        bookingUnit: "day",
        settlementSource: "GATEWAY",
        customerPaymentMethod: "POS",
        guestDetails: { fullName: "Walk In", phoneNumber: "+2348000000000" },
      },
    },
    vnSaleRes,
  );
  assert.equal(vnSaleRes.code, 403);
  assert.equal(vnSaleRes.body.code, "MUNASABA_VERIFIED_REQUIRED");
});
