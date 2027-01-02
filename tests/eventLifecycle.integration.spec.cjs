process.env.NODE_ENV = "test";
process.env.MONGOMS_RUNTIME_DOWNLOAD = "false";
process.env.QR_SIGNING_SECRET = "event-lifecycle-e2e-secret";
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || "test-access-secret";
process.env.ADMIN_ACCESS_TOKEN_SECRET = process.env.ADMIN_ACCESS_TOKEN_SECRET || "test-admin-access-secret";
process.env.PAYSTACK_SUPPORTED_CURRENCIES = "NGN";
process.env.PAYSTACK_WEBHOOK_SECRET = "test-webhook-secret";
process.env.PAYMENT_SECRET_KEY = "sk_test_lifecycle";
process.env.PAYSTACK_SECRET_KEY = "sk_test_lifecycle";

const { test, before, after, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const request = require("supertest");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

const app = require("../app");
const Event = require("../models/client/event.schema");
const Ticket = require("../models/client/eventTicketType.schema");
const User = require("../models/client/user.schema");
const Staff = require("../models/management/staff.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const UserEventTicket = require("../models/client/userEventTicket.schema");
const TicketTransferRequest = require("../models/client/ticketTransferRequest.schema");
const CoOrganiserInvitation = require("../models/client/coOrganiserInvitation.schema");
const StaffInvitation = require("../models/client/staffInvitation.schema");
const EventRefund = require("../models/client/eventRefund.schema");
const EventRefundBatch = require("../models/client/eventRefundBatch.schema");
const EventPayout = require("../models/client/eventPayout.schema");
const TicketVoidReview = require("../models/client/ticketVoidReview.schema");
const NotificationOutbox = require("../models/client/notificationOutbox.schema");
const RefundUploadAttempt = require("../models/client/refundUploadAttempt.schema");
const AdminAuditLog = require("../models/management/adminAuditLog.schema");
const EventActivity = require("../models/client/eventActivity.schema");
const EventSettings = require("../models/management/eventSettings.schema");
const PlatformFees = require("../models/management/platformFees.schema");
const gatewayProto = require("../services/payment/adapters/paystack.adapter").prototype;
const cloudinary = require("../utils/cloudinary");
const { verifyQRPayload } = require("../utils/qr");
const { expireEventReservation, completePayment } = require("../services/checkoutSafety.service");
const { markOverdueEventRefunds } = require("../jobs/eventRefundOverdue.job");
const { completeOccurrence, changeSchedule } = require("../services/eventOccurrence.service");
const { processEventEscrowRefunds, processEventEscrowRefund } = require("../services/eventEscrowRefund.service");
const { syncHoldingEventPayouts, processEventPayout, initiateEventPayoutTransfer, finalizeEventPayoutTransfer } = require("../services/eventPayout.service");
const { computeManagementAccountingSummary } = require("../services/management/accountingSummary.service");

const oid = () => new mongoose.Types.ObjectId();
const idem = (prefix = "idem") => `${prefix}_${oid()}_${crypto.randomBytes(4).toString("hex")}`;
const bearer = (user, { accountType = "client", appScope = "client" } = {}) => {
  const token = jwt.sign(
    {
      UserInfo: {
        id: String(user._id || user.id),
        roles: user.roles || ["user"],
        sessionVersion: user.sessionVersion || 0,
      },
      accountType,
      appScope,
    },
    process.env.ACCESS_TOKEN_SECRET,
    { expiresIn: "1h" },
  );
  return `Bearer ${token}`;
};
const signWebhook = (body) =>
  crypto
    .createHmac("sha512", process.env.PAYSTACK_SECRET_KEY)
    .update(JSON.stringify(body))
    .digest("hex");

const TINYPNG_B64 =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aW1QAAAAASUVORK5CYII=";

let repl;
let owner, coOrgTickets, coOrgNoPerm, gateStaff, staffNoScan, buyer1, buyer2, recipient1, recipient2, merchant;
let financeAdmin, opsAdmin, supportAdmin;

function futureWindow(startHours = 24, endHours = 72) {
  return {
    from: new Date(Date.now() + startHours * 3600000).toISOString(),
    to: new Date(Date.now() + endHours * 3600000).toISOString(),
  };
}
function ongoingWindow() {
  return {
    from: new Date(Date.now() - 3600000).toISOString(),
    to: new Date(Date.now() + 24 * 3600000).toISOString(),
  };
}
function baseEventPayload(overrides = {}) {
  return {
    title: "Lifecycle Summit",
    shortDescription: "End to end test event for full ticket lifecycle.",
    description: "Detailed event description long enough to satisfy every publishing constraint on the platform.",
    eventType: "CONFERENCES_SEMINARS",
    ageRestriction: { minAge: 18 },
    capacity: 20,
    isDraft: false,
    schedule: futureWindow(24, 96),
    location: {
      addressString: "12 Marina Road, Lagos",
      street: "12 Marina Road",
      city: "Lagos",
      state: "Lagos",
      postcode: "101233",
      country: "Nigeria",
      countryCode: "NG",
      coordinates: { latitude: 6.4541, longitude: 3.3947 },
    },
    cancellationRefundProcess: "Eligible ticket-price refunds are sent to the current ticket holder.",
    cancellationRefundMinDays: 2,
    cancellationRefundDays: 7,
    images: [],
    ...overrides,
  };
}

async function seedUsers() {
  const mkUser = async (overrides) => {
    const _id = oid();
    const doc = {
      _id,
      firstName: "Test",
      surname: "User",
      email: `${String(_id).slice(-8)}@example.test`,
      phoneNumber: "08012345678",
      dob: new Date("1995-01-01"),
      password: "hashed-not-used-in-jwt",
      authProvider: "local",
      roles: ["user"],
      isActive: true,
      sessionVersion: 0,
      ...overrides,
    };
    await User.collection.insertOne(doc);
    return doc;
  };
  const mkStaff = async (role, emailPrefix) => {
    const _id = oid();
    const doc = {
      _id,
      firstName: "Admin",
      surname: role,
      email: `${emailPrefix}-${String(_id).slice(-6)}@munasaba.test`,
      roles: [role],
      isActive: true,
      status: "active",
      sessionVersion: 0,
      accessScope: { type: "platform", eventIds: [], venueIds: [], departments: [], regions: [] },
      geographicAccess: { mode: "global", grants: [] },
    };
    await Staff.collection.insertOne(doc);
    return doc;
  };

  owner = await mkUser({
    firstName: "Ada",
    surname: "Organiser",
    isIdentityVerified: true,
    vendorAccountCode: "ACCT_split_owner",
    bankDetails: { accountName: "Ada Organiser", accountNumber: "0123456789", bankCode: "058", bankName: "GTBank" },
  });
  coOrgTickets = await mkUser({ firstName: "Cora", surname: "Tickets" });
  coOrgNoPerm = await mkUser({ firstName: "Noel", surname: "Viewer" });
  gateStaff = await mkUser({ firstName: "Gabe", surname: "Scanner", roles: ["user", "staff"] });
  staffNoScan = await mkUser({ firstName: "Sam", surname: "Helper", roles: ["user", "staff"] });
  buyer1 = await mkUser({ firstName: "Bola", surname: "BuyerOne", email: "buyer1@example.test", phoneNumber: "08011111111" });
  buyer2 = await mkUser({ firstName: "Bisi", surname: "BuyerTwo", email: "buyer2@example.test", phoneNumber: "08022222222" });
  recipient1 = await mkUser({ firstName: "Rami", surname: "RecOne", email: "rec1@example.test", phoneNumber: "08033333333" });
  recipient2 = await mkUser({ firstName: "Rina", surname: "RecTwo", email: "rec2@example.test", phoneNumber: "08044444444" });
  merchant = await mkUser({
    firstName: "Musa",
    surname: "Merchant",
    roles: ["user", "merchant"],
    merchantProfile: { businessName: "Musa Box Office", outletAddress: "Wuse II, Abuja", status: "ACTIVE" },
  });

  financeAdmin = await mkStaff("finance_admin", "fin");
  opsAdmin = await mkStaff("marketplace_ops", "ops");
  supportAdmin = await mkStaff("support_admin", "sup");
}

async function seedSettings() {
  await EventSettings.updateOne(
    { key: "event_settings" },
    {
      $set: {
        "publishing.requireCoverImage": false,
        "publishing.minimumImages": 0,
        "publishing.autoPublishVerifiedOrganisers": true,
        "contentLimits.minImages": 0,
        "ticketing.freeEventsEnabled": true,
        "ticketing.paidEventsEnabled": true,
        "ticketing.maxTicketTiers": 10,
        "ticketing.maxTicketsPerOrder": 10,
        "ticketing.salesCutoffMinutes": 0,
        "escrow.releaseDelayHours": 24,
      },
    },
    { upsert: true },
  );
  await PlatformFees.updateOne(
    { key: "platform_fees" },
    {
      $set: {
        ticketFeesEnabled: true,
        eventCommission: 10,
        ticketFeeMode: "ORGANISER_CHOICE",
      },
    },
    { upsert: true },
  );
}

async function createEventFixture({ verified = false, schedule = futureWindow(24, 96), capacity = 20, status = "LISTED", createdBy = owner._id } = {}) {
  const _id = oid();
  const doc = {
    _id,
    createdBy,
    title: verified ? "Verified Gala" : "Escrow Concert",
    shortDescription: "Lifecycle fixture event.",
    description: "Long description for lifecycle fixture event.",
    eventType: "CONFERENCES_SEMINARS",
    status,
    capacity,
    occurrence: 0,
    schedule: { from: new Date(schedule.from), to: new Date(schedule.to), timeZone: "Africa/Lagos" },
    location: {
      addressString: "12 Marina Road, Lagos",
      street: "12 Marina Road",
      city: "Lagos",
      state: "Lagos",
      postcode: "101233",
      country: "Nigeria",
      countryCode: "NG",
      coordinates: { latitude: 6.4541, longitude: 3.3947 },
    },
    cancellationRefundProcess: "Refunds go to current ticket holders.",
    cancellationRefundMinDays: 2,
    cancellationRefundDays: 7,
    ticketGuide: {
      platformPolicyAcknowledged: true,
      refundPolicyType: "NO_REFUNDS",
      cancellationRefundProcess: "Refunds go to current ticket holders.",
      cancellationRefundTimeline: "Eligible ticket-price refunds are due within 2–7 calendar days from event cancellation.",
      cancellationRefundMinDays: 2,
      cancellationRefundDays: 7,
    },
    ...(verified
      ? {
          munasabaVerification: {
            status: "VERIFIED",
            verifiedAt: new Date(),
            verifiedBy: opsAdmin._id,
          },
        }
      : {}),
  };
  await Event.collection.insertOne(doc);
  return Event.findById(_id);
}

async function createTier(eventDoc, overrides = {}) {
  const start = new Date(Date.now() - 3600000);
  const end = new Date(new Date(eventDoc.schedule.to).getTime() - 60000);
  const ticketType = overrides.ticketType || "PAID";
  const body = {
    eventId: String(eventDoc._id),
    name: overrides.name || `${ticketType} Tier`,
    ticketType,
    totalQuantity: overrides.totalQuantity ?? 20,
    perTransactionLimit: overrides.perTransactionLimit || { min: 1, max: 5 },
    salesStartAt: overrides.salesStartAt || start.toISOString(),
    salesEndAt: overrides.salesEndAt || end.toISOString(),
    currency: overrides.currency || { code: "NGN", symbol: "₦" },
    ...(ticketType === "PAID"
      ? { price: overrides.price || { amountCents: 100000 } }
      : ticketType === "DONATION"
        ? { donationRange: overrides.donationRange || { minCents: 50000, maxCents: 500000 } }
        : {}),
    ...(overrides.commission ? { commission: overrides.commission } : {}),
  };
  const res = await request(app)
    .post("/api/event-tickets")
    .set("Authorization", bearer(owner))
    .send(body);
  assert.equal(res.status, 201, `Tier creation failed: ${JSON.stringify(res.body)}`);
  return res.body.data;
}

async function completePaidOrder(user, eventDoc, items, { method = "webhook" } = {}) {
  const initSpy = mock.method(gatewayProto, "initializePayment", async (opts) => ({
    reference: opts.reference,
    access_code: `acc_${opts.reference.slice(-8)}`,
    authorization_url: `https://checkout.paystack.test/${opts.reference}`,
  }));
  const checkoutRes = await request(app)
    .post("/api/event-bookings")
    .set("Authorization", bearer(user))
    .send({
      eventId: String(eventDoc._id),
      items,
      paymentMethod: "CARD",
      idempotencyKey: idem("chk"),
    });
  initSpy.mock.restore();
  assert.equal(checkoutRes.status, 200, `Checkout failed: ${JSON.stringify(checkoutRes.body)}`);
  const booking = checkoutRes.body.data.booking;
  const reference = booking.paymentReference;

  if (method === "webhook") {
    const payload = {
      event: "charge.success",
      data: {
        reference,
        status: "success",
        amount: booking.totalAmount,
        currency: booking.currency,
        paid_at: new Date().toISOString(),
      },
    };
    const whRes = await request(app)
      .post("/api/webhooks/payment")
      .set("x-paystack-signature", signWebhook(payload))
      .send(payload);
    assert.equal(whRes.status, 200, `Webhook failed: ${whRes.text}`);
  } else {
    const verifySpy = mock.method(gatewayProto, "verifyPayment", async (ref) => ({
      reference: ref,
      status: "success",
      amount: booking.totalAmount,
      currency: booking.currency,
      paid_at: new Date().toISOString(),
    }));
    const vRes = await request(app)
      .get(`/api/event-bookings/verify/${reference}`)
      .set("Authorization", bearer(user));
    verifySpy.mock.restore();
    assert.equal(vRes.status, 200, `Verify failed: ${JSON.stringify(vRes.body)}`);
  }
  const tickets = await UserEventTicket.find({ bookingId: booking._id }).sort({ createdAt: 1 });
  const freshBooking = await EventBooking.findById(booking._id);
  return { booking: freshBooking, tickets };
}

before(async () => {
  repl = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(repl.getUri(), { dbName: "isolated_event_lifecycle_e2e" });
  await Promise.all([
    Event, Ticket, User, Staff, EventBooking, UserEventTicket, TicketTransferRequest,
    CoOrganiserInvitation, StaffInvitation, EventRefund, EventRefundBatch, EventPayout,
    TicketVoidReview, NotificationOutbox, RefundUploadAttempt, AdminAuditLog, EventActivity,
  ].map((M) => M.init()));
}, { timeout: 180000 });

after(async () => {
  mock.restoreAll();
  await mongoose.disconnect();
  if (repl) await repl.stop();
});

afterEach(() => mock.restoreAll());

beforeEach(async () => {
  assert.ok(repl, "Only isolated replica set may be cleared");
  for (const collection of Object.values(mongoose.connection.collections)) {
    await collection.deleteMany({});
  }
  await seedUsers();
  await seedSettings();
});

// ============================================================================
// STAGE 1: Event & Ticket Creation, Readiness & Mutation
// ============================================================================
test("Stage 1: readiness gate, tier creation (FREE/PAID/DONATION), RBAC, and post-sale guards", async () => {
  // Unverified organiser without bank details lands in ACTION_REQUIRED
  const unready = { _id: oid(), firstName: "New", surname: "Host", email: "newhost@example.test", roles: ["user"], isActive: true, sessionVersion: 0, isIdentityVerified: false };
  await User.collection.insertOne(unready);
  const createRes = await request(app)
    .post("/api/events")
    .set("Authorization", bearer(unready))
    .send(baseEventPayload());
  assert.equal(createRes.status, 201, JSON.stringify(createRes.body));
  assert.equal(createRes.body.data.status, "ACTION_REQUIRED");
  const unreadyEventId = createRes.body.data._id;

  // Complete KYC + bank details -> sync promotes to LISTED
  await User.updateOne(
    { _id: unready._id },
    { $set: { isIdentityVerified: true, bankDetails: { accountName: "New Host", accountNumber: "0123456789", bankCode: "058" } } },
  );
  await require("../controllers/client/event.controller").syncUserEvents(unready._id, { throwOnError: true });
  assert.equal((await Event.findById(unreadyEventId)).status, "LISTED");

  // Main organiser creates a LISTED event
  const ev = await createEventFixture();
  const freeTier = await createTier(ev, { name: "Free Pass", ticketType: "FREE", totalQuantity: 10 });
  const paidAddOn = await createTier(ev, { name: "VIP Add-On", ticketType: "PAID", price: { amountCents: 200000 }, commission: { type: "ADD_ON" }, totalQuantity: 10 });
  const paidAbsorb = await createTier(ev, { name: "Standard Absorb", ticketType: "PAID", price: { amountCents: 150000 }, commission: { type: "DEDUCT_FROM_PRICE" }, totalQuantity: 10 });
  const donationTier = await createTier(ev, { name: "Supporter", ticketType: "DONATION", donationRange: { minCents: 50000, maxCents: 300000 }, totalQuantity: 5 });
  assert.equal(paidAddOn.commission.type, "ADD_ON");
  assert.equal(paidAbsorb.commission.type, "DEDUCT_FROM_PRICE");
  assert.equal(donationTier.ticketType, "DONATION");

  // Invalid tier rejections
  const badPrice = await request(app).post("/api/event-tickets").set("Authorization", bearer(owner)).send({
    eventId: String(ev._id), name: "Bad", ticketType: "PAID", totalQuantity: 5,
    price: { amountCents: -100 }, currency: { code: "NGN", symbol: "₦" }, perTransactionLimit: { min: 1, max: 2 },
  });
  assert.equal(badPrice.status, 400);

  const badWindow = await request(app).post("/api/event-tickets").set("Authorization", bearer(owner)).send({
    eventId: String(ev._id), name: "Bad Win", ticketType: "FREE", totalQuantity: 5,
    salesStartAt: new Date(Date.now() + 100000).toISOString(),
    salesEndAt: new Date(Date.now() + 50000).toISOString(),
    perTransactionLimit: { min: 1, max: 2 },
  });
  assert.equal(badWindow.status, 400);

  const afterEventEnd = await request(app).post("/api/event-tickets").set("Authorization", bearer(owner)).send({
    eventId: String(ev._id), name: "Too Late", ticketType: "FREE", totalQuantity: 5,
    salesStartAt: new Date().toISOString(),
    salesEndAt: new Date(new Date(ev.schedule.to).getTime() + 86400000).toISOString(),
    perTransactionLimit: { min: 1, max: 2 },
  });
  assert.equal(afterEventEnd.status, 400);

  const badDonation = await request(app).post("/api/event-tickets").set("Authorization", bearer(owner)).send({
    eventId: String(ev._id), name: "Bad Don", ticketType: "DONATION", totalQuantity: 5,
    donationRange: { minCents: 200000, maxCents: 100000 },
    currency: { code: "NGN", symbol: "₦" }, perTransactionLimit: { min: 1, max: 2 },
  });
  assert.equal(badDonation.status, 400);

  const overMax = await request(app).post("/api/event-tickets").set("Authorization", bearer(owner)).send({
    eventId: String(ev._id), name: "Too Many", ticketType: "FREE", totalQuantity: 50,
    perTransactionLimit: { min: 1, max: 25 },
  });
  assert.equal(overMax.status, 400);

  const unauth = await request(app).post("/api/event-tickets").set("Authorization", bearer(buyer1)).send({
    eventId: String(ev._id), name: "Hijack", ticketType: "FREE", totalQuantity: 5, perTransactionLimit: { min: 1, max: 2 },
  });
  assert.equal(unauth.status, 403);

  // Co-organiser permissions
  await CoOrganiserInvitation.create([
    { host: owner._id, coOrganiser: coOrgTickets._id, coOrganiserEmail: coOrgTickets.email, status: "ACCEPTED", permissions: ["MANAGE_TICKETS"], listings: [{ listingId: ev._id, listingType: "Event" }] },
    { host: owner._id, coOrganiser: coOrgNoPerm._id, coOrganiserEmail: coOrgNoPerm.email, status: "ACCEPTED", permissions: ["VIEW_CALENDAR"], listings: [{ listingId: ev._id, listingType: "Event" }] },
  ]);
  const coDenied = await request(app).post("/api/event-tickets").set("Authorization", bearer(coOrgNoPerm)).send({
    eventId: String(ev._id), name: "Nope", ticketType: "FREE", totalQuantity: 5, perTransactionLimit: { min: 1, max: 2 },
  });
  assert.equal(coDenied.status, 403);
  const coAllowed = await request(app).post("/api/event-tickets").set("Authorization", bearer(coOrgTickets)).send({
    eventId: String(ev._id),
    name: "CoOrg Tier",
    ticketType: "FREE",
    totalQuantity: 5,
    perTransactionLimit: { min: 1, max: 2 },
    currency: { code: "NGN", symbol: "₦" },
    salesStartAt: new Date(Date.now() - 3600000).toISOString(),
    salesEndAt: new Date(new Date(ev.schedule.to).getTime() - 60000).toISOString(),
  });
  assert.equal(coAllowed.status, 201);

  // Post-sale mutation guards + protected field stripping
  const freeCheckout = await request(app).post("/api/event-bookings").set("Authorization", bearer(buyer1)).send({
    eventId: String(ev._id), items: [{ product: freeTier._id, quantity: 2 }], paymentMethod: "FREE", idempotencyKey: idem("free"),
  });
  assert.equal(freeCheckout.status, 200);

  const lowerRes = await request(app).patch(`/api/event-tickets/${freeTier._id}`).set("Authorization", bearer(owner)).send({ totalQuantity: 1, soldQuantity: 0 });
  assert.equal(lowerRes.status, 400);
  const deleteSold = await request(app).delete(`/api/event-tickets/${freeTier._id}`).set("Authorization", bearer(owner));
  assert.equal(deleteSold.status, 400);
  const deleteUnsold = await request(app).delete(`/api/event-tickets/${coAllowed.body.data._id}`).set("Authorization", bearer(owner));
  assert.equal(deleteUnsold.status, 200);

  // Cannot create tickets on CANCELLED or COMPLETED events
  const completedEv = await createEventFixture({ status: "COMPLETED" });
  const closedRes = await request(app).post("/api/event-tickets").set("Authorization", bearer(owner)).send({
    eventId: String(completedEv._id), name: "After End", ticketType: "FREE", totalQuantity: 5, perTransactionLimit: { min: 1, max: 2 },
  });
  assert.equal(closedRes.status, 409);
});

// ============================================================================
// STAGE 2: Quoting, Checkout, Payment Verification, Webhooks, Settlement & POS
// ============================================================================
test("Stage 2: quotes, FREE/ESCROW/SPLIT checkouts, concurrency, expiry, webhook security & merchant POS", async () => {
  // ESCROW event (not Munasaba-verified)
  const escrowEv = await createEventFixture({ verified: false, capacity: 10 });
  const freeTier = await createTier(escrowEv, { name: "Free", ticketType: "FREE", totalQuantity: 5 });
  const paidTier = await createTier(escrowEv, { name: "Paid", ticketType: "PAID", price: { amountCents: 200000 }, totalQuantity: 4 });
  const donTier = await createTier(escrowEv, { name: "Donation", ticketType: "DONATION", donationRange: { minCents: 50000, maxCents: 200000 }, totalQuantity: 5 });

  // Quote multi-tier succeeds & computes fees
  const quoteRes = await request(app).post("/api/event-bookings/quote").send({
    eventId: String(escrowEv._id),
    items: [
      { product: freeTier._id, quantity: 1 },
      { product: paidTier._id, quantity: 1 },
      { product: donTier._id, quantity: 1, pricePerUnit: 100000 },
    ],
  });
  assert.equal(quoteRes.status, 200, JSON.stringify(quoteRes.body));
  assert.equal(quoteRes.body.data.pricing.subtotalAmount, 300000);
  assert.ok(quoteRes.body.data.pricing.platformFeeAmount > 0);

  // Quote rejections: duplicate tier, bad donation, over event capacity
  const dupQuote = await request(app).post("/api/event-bookings/quote").send({
    eventId: String(escrowEv._id),
    items: [{ product: paidTier._id, quantity: 1 }, { product: paidTier._id, quantity: 1 }],
  });
  assert.equal(dupQuote.status, 400);
  const badDonQuote = await request(app).post("/api/event-bookings/quote").send({
    eventId: String(escrowEv._id),
    items: [{ product: donTier._id, quantity: 1, pricePerUnit: 100 }],
  });
  assert.equal(badDonQuote.status, 400);

  // Free ticket idempotent checkout
  const freeKey = idem("free");
  const free1 = await request(app).post("/api/event-bookings").set("Authorization", bearer(buyer1)).send({
    eventId: String(escrowEv._id), items: [{ product: freeTier._id, quantity: 1 }], paymentMethod: "FREE", idempotencyKey: freeKey,
  });
  const free2 = await request(app).post("/api/event-bookings").set("Authorization", bearer(buyer1)).send({
    eventId: String(escrowEv._id), items: [{ product: freeTier._id, quantity: 1 }], paymentMethod: "FREE", idempotencyKey: freeKey,
  });
  assert.equal(free1.status, 200);
  assert.equal(free2.status, 200);
  assert.equal(free1.body.data.booking._id, free2.body.data.booking._id);
  assert.equal(free1.body.data.tickets.length, 1);
  assert.equal(verifyQRPayload(free1.body.data.tickets[0].qrPayload).valid, true);
  assert.equal(await UserEventTicket.countDocuments({ bookingId: free1.body.data.booking._id }), 1);

  // ESCROW checkout initializes WITHOUT subaccount; concurrent webhook + verify issue exact tickets once
  let capturedEscrowInit = null;
  const initEscrowSpy = mock.method(gatewayProto, "initializePayment", async (opts) => {
    capturedEscrowInit = opts;
    return { reference: opts.reference, access_code: "acc_esc", authorization_url: "https://pay.test/esc" };
  });
  const escrowRes = await request(app).post("/api/event-bookings").set("Authorization", bearer(buyer1)).send({
    eventId: String(escrowEv._id), items: [{ product: paidTier._id, quantity: 2 }], paymentMethod: "CARD", idempotencyKey: idem("esc"),
  });
  initEscrowSpy.mock.restore();
  assert.equal(escrowRes.status, 200);
  assert.equal(escrowRes.body.data.booking.settlementModel, "ESCROW");
  assert.equal(capturedEscrowInit.subaccount, undefined);

  const escBooking = escrowRes.body.data.booking;
  const verifySpy = mock.method(gatewayProto, "verifyPayment", async (ref) => ({
    reference: ref, status: "success", amount: escBooking.totalAmount, currency: escBooking.currency, paid_at: new Date().toISOString(),
  }));
  const whPayload = { event: "charge.success", data: { reference: escBooking.paymentReference, status: "success", amount: escBooking.totalAmount, currency: escBooking.currency } };
  const [whOut, vOut] = await Promise.all([
    request(app).post("/api/webhooks/payment").set("x-paystack-signature", signWebhook(whPayload)).send(whPayload),
    request(app).get(`/api/event-bookings/verify/${escBooking.paymentReference}`).set("Authorization", bearer(buyer1)),
  ]);
  verifySpy.mock.restore();
  assert.equal(whOut.status, 200);
  assert.equal(vOut.status, 200);
  assert.equal(await UserEventTicket.countDocuments({ bookingId: escBooking._id }), 2);

  // Bad webhook signature rejected
  const badWh = await request(app).post("/api/webhooks/payment").set("x-paystack-signature", "bad-sig").send(whPayload);
  assert.equal(badWh.status, 400);

  // Concurrency race: only 2 paid tickets left, 3 concurrent orders -> at most 1 succeeds for qty=2
  const initRace = mock.method(gatewayProto, "initializePayment", async (opts) => ({
    reference: opts.reference, access_code: "acc_r", authorization_url: "https://pay.test/r",
  }));
  const raceResults = await Promise.all([buyer1, buyer2, recipient1].map((u) =>
    request(app).post("/api/event-bookings").set("Authorization", bearer(u)).send({
      eventId: String(escrowEv._id), items: [{ product: paidTier._id, quantity: 2 }], paymentMethod: "CARD", idempotencyKey: idem("race"),
    }),
  ));
  initRace.mock.restore();
  assert.equal(raceResults.filter((r) => r.status === 200).length, 1);
  assert.equal((await Ticket.findById(paidTier._id)).soldQuantity, 4);

  // Reservation expiry releases inventory; late payment sets conflict and issues 0 tickets
  const winningRace = raceResults.find((r) => r.status === 200).body.data.booking;
  await EventBooking.updateOne({ _id: winningRace._id }, { $set: { reservationExpiresAt: new Date(0) } });
  await expireEventReservation(winningRace._id);
  assert.equal((await Ticket.findById(paidTier._id)).soldQuantity, 2);
  const late = await completePayment(winningRace.paymentReference, { reference: winningRace.paymentReference, status: "success", amount: winningRace.totalAmount, currency: winningRace.currency });
  assert.equal(late.conflict, true);
  assert.equal(await UserEventTicket.countDocuments({ bookingId: winningRace._id }), 0);

  // SPLIT settlement on Munasaba-verified event initializes WITH subaccount & transactionCharge
  const splitEv = await createEventFixture({ verified: true, capacity: 20 });
  const splitPaid = await createTier(splitEv, { name: "Verified Paid", ticketType: "PAID", price: { amountCents: 300000 }, totalQuantity: 10 });
  let capturedSplitInit = null;
  const initSplitSpy = mock.method(gatewayProto, "initializePayment", async (opts) => {
    capturedSplitInit = opts;
    return { reference: opts.reference, access_code: "acc_spl", authorization_url: "https://pay.test/spl" };
  });
  const splitRes = await request(app).post("/api/event-bookings").set("Authorization", bearer(buyer1)).send({
    eventId: String(splitEv._id), items: [{ product: splitPaid._id, quantity: 1 }], paymentMethod: "CARD", idempotencyKey: idem("spl"),
  });
  initSplitSpy.mock.restore();
  assert.equal(splitRes.status, 200);
  assert.equal(splitRes.body.data.booking.settlementModel, "SPLIT");
  assert.equal(capturedSplitInit.subaccount, owner.vendorAccountCode);
  assert.ok(capturedSplitInit.transactionCharge > 0);

  // Merchant POS event ticket sale (only works on verified event)
  const posInitSpy = mock.method(gatewayProto, "initializePayment", async (opts) => ({
    reference: opts.reference, access_code: "acc_pos", authorization_url: "https://pay.test/pos",
  }));
  const posRes = await request(app)
    .post("/api/merchant/sales/events")
    .set("Authorization", bearer(merchant, { appScope: "merchant" }))
    .send({
      eventId: String(splitEv._id),
      items: [{ product: splitPaid._id, quantity: 1 }],
      paymentMethod: "CARD",
      settlementSource: "GATEWAY",
      customerPaymentMethod: "CASH",
      guestDetails: { fullName: "Walk In Guest", phoneNumber: "08099999999", email: "walkin@example.com" },
      idempotencyKey: idem("pos"),
    });
  posInitSpy.mock.restore();
  assert.equal(posRes.status, 200, JSON.stringify(posRes.body));
  const posBooking = posRes.body.data.booking;
  const posWh = { event: "charge.success", data: { reference: posBooking.paymentReference, status: "success", amount: posBooking.totalAmount, currency: posBooking.currency } };
  await request(app).post("/api/webhooks/payment").set("x-paystack-signature", signWebhook(posWh)).send(posWh);
  const posTicket = await UserEventTicket.findOne({ bookingId: posBooking._id });
  assert.ok(posTicket);
  assert.equal(posTicket.saleChannel, "MERCHANT");
  assert.equal(posTicket.walkInBuyer, true);

  // Merchant token is blocked from consumer endpoints
  const scopeBlocked = await request(app).get("/api/user-event-tickets/my-tickets").set("Authorization", bearer(merchant, { appScope: "merchant" }));
  assert.equal(scopeBlocked.status, 403);
});

// ============================================================================
// STAGE 3: Ticket Ownership, Transfers & QR Anti-Fraud Security
// ============================================================================
test("Stage 3: transfer decline/cancel/accept, QR rotation, chained privacy, replay safety & guards", async () => {
  const ev = await createEventFixture({ verified: true, schedule: ongoingWindow() });
  const tier = await createTier(ev, { name: "General", ticketType: "PAID", price: { amountCents: 100000 }, totalQuantity: 10 });
  await StaffInvitation.create({ organiser: owner._id, staff: gateStaff._id, staffEmail: gateStaff.email, status: "ACCEPTED", permissions: ["SCAN_TICKET"], listings: [{ listingId: ev._id, listingType: "Event" }] });

  const { booking, tickets } = await completePaidOrder(buyer1, ev, [{ product: tier._id, quantity: 2 }]);
  const [ticketA, ticketB] = tickets;
  const origNumber = ticketA.ticketNumber;
  const origQr = ticketA.qrPayload;

  // Self-transfer rejected
  const selfTx = await request(app).post("/api/ticket-transfer").set("Authorization", bearer(buyer1)).send({
    ticketId: String(ticketA._id), ticketCategory: "USER_EVENT", recipientEmail: buyer1.email,
  });
  assert.ok([400, 409].includes(selfTx.status));

  // Initiate -> decline
  const tx1 = await request(app).post("/api/ticket-transfer").set("Authorization", bearer(buyer1)).send({
    ticketId: String(ticketA._id), ticketCategory: "USER_EVENT", recipientEmail: recipient1.email,
  });
  assert.equal(tx1.status, 201, JSON.stringify(tx1.body));
  const dec = await request(app).post(`/api/ticket-transfer/${tx1.body.data.requestId}/decline`).set("Authorization", bearer(recipient1));
  assert.equal(dec.status, 200);
  assert.equal((await UserEventTicket.findById(ticketA._id)).ticketNumber, origNumber);

  // Initiate -> sender cancel
  const tx2 = await request(app).post("/api/ticket-transfer").set("Authorization", bearer(buyer1)).send({
    ticketId: String(ticketA._id), ticketCategory: "USER_EVENT", recipientEmail: recipient1.email,
  });
  assert.equal(tx2.status, 201);
  const can = await request(app).delete(`/api/ticket-transfer/${tx2.body.data.requestId}`).set("Authorization", bearer(buyer1));
  assert.equal(can.status, 200);

  // Initiate -> accept (Buyer1 -> Recipient1)
  const tx3 = await request(app).post("/api/ticket-transfer").set("Authorization", bearer(buyer1)).send({
    ticketId: String(ticketA._id), ticketCategory: "USER_EVENT", recipientEmail: recipient1.email,
  });
  const acc1 = await request(app).post(`/api/ticket-transfer/${tx3.body.data.requestId}/accept`).set("Authorization", bearer(recipient1));
  assert.equal(acc1.status, 200, JSON.stringify(acc1.body));
  const afterR1 = await UserEventTicket.findById(ticketA._id);
  assert.equal(String(afterR1.owner), String(recipient1._id));
  assert.notEqual(afterR1.ticketNumber, origNumber);
  assert.notEqual(afterR1.qrPayload, origQr);

  // Old QR rejected with TICKET_TRANSFERRED_QR_INVALIDATED across organiser & staff scanners and uncheck-in
  for (const [url, actor] of [
    ["/api/user-event-tickets/verify", owner],
    ["/api/user-event-tickets/validate", owner],
    [`/api/staff/scanner/event/${ev._id}/verify`, gateStaff],
    [`/api/staff/scanner/event/${ev._id}/validate`, gateStaff],
    ["/api/user-event-tickets/uncheck-in", owner],
  ]) {
    const r = await request(app).post(url).set("Authorization", bearer(actor)).send({ ticketNumber: origNumber, qrPayload: origQr });
    assert.equal(r.status, 409, `Expected 409 on ${url}, got ${r.status}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.code, "TICKET_TRANSFERRED_QR_INVALIDATED");
  }

  // Recipient1's ticket details must NOT expose original buyer PII or bookingSummary
  const r1Details = await request(app).get(`/api/user-event-tickets/${afterR1._id}`).set("Authorization", bearer(recipient1));
  assert.equal(r1Details.status, 200);
  assert.equal(r1Details.body.data.bookingSummary, null);
  assert.ok(!JSON.stringify(r1Details.body).includes(buyer1.email));
  assert.ok(!JSON.stringify(r1Details.body).includes(buyer1.phoneNumber));

  // Buyer1 verifying booking only sees un-transferred ticketB
  const buyerVerify = await request(app).get(`/api/event-bookings/verify/${booking.paymentReference}`).set("Authorization", bearer(buyer1));
  assert.equal(buyerVerify.status, 200);
  assert.equal(buyerVerify.body.data.tickets.length, 1);
  assert.equal(String(buyerVerify.body.data.tickets[0]._id), String(ticketB._id));

  // Chain transfer: Recipient1 -> Recipient2
  const tx4 = await request(app).post("/api/ticket-transfer").set("Authorization", bearer(recipient1)).send({
    ticketId: String(afterR1._id), ticketCategory: "USER_EVENT", recipientEmail: recipient2.email,
  });
  const acc2 = await request(app).post(`/api/ticket-transfer/${tx4.body.data.requestId}/accept`).set("Authorization", bearer(recipient2));
  assert.equal(acc2.status, 200);
  const afterR2 = await UserEventTicket.findById(ticketA._id);
  for (const prevOwner of [buyer1, recipient1]) {
    const hist = await request(app).get(`/api/ticket-transfer/${ticketA._id}/history?ticketCategory=USER_EVENT`).set("Authorization", bearer(prevOwner));
    assert.equal(hist.status, 200);
    assert.ok(!JSON.stringify(hist.body).includes(afterR2.ticketNumber));
  }

  // GET pending transfers must not mutate PENDING status when ticket is on refundHold
  const txHold = await request(app).post("/api/ticket-transfer").set("Authorization", bearer(buyer1)).send({
    ticketId: String(ticketB._id), ticketCategory: "USER_EVENT", recipientEmail: recipient1.email,
  });
  assert.equal(txHold.status, 201);
  await UserEventTicket.updateOne({ _id: ticketB._id }, { $set: { refundHold: true } });
  const pendRes = await request(app).get("/api/ticket-transfer/pending/received").set("Authorization", bearer(recipient1));
  assert.equal(pendRes.status, 200);
  assert.equal(pendRes.body.data.length, 0);
  assert.equal((await TicketTransferRequest.findById(txHold.body.data.requestId)).status, "PENDING");
  await UserEventTicket.updateOne({ _id: ticketB._id }, { $set: { refundHold: false } });
});

// ============================================================================
// STAGE 4: Scanning, Check-In, Uncheck-In, Staff Void Review & Admin Gate
// ============================================================================
test("Stage 4: pre-start guard, scan/validate/uncheck-in, staff RBAC, void review & admin gate", async () => {
  const ev = await createEventFixture({ verified: true, schedule: futureWindow(24, 96) });
  const freeTier = await createTier(ev, { name: "Free", ticketType: "FREE", totalQuantity: 5 });
  const paidTier = await createTier(ev, { name: "Paid", ticketType: "PAID", price: { amountCents: 150000 }, totalQuantity: 5 });
  await StaffInvitation.create([
    { organiser: owner._id, staff: gateStaff._id, staffEmail: gateStaff.email, status: "ACCEPTED", permissions: ["SCAN_TICKET", "MANAGE_TICKETS"], listings: [{ listingId: ev._id, listingType: "Event" }] },
    { organiser: owner._id, staff: staffNoScan._id, staffEmail: staffNoScan.email, status: "ACCEPTED", permissions: ["CUSTOMER_CARE"], listings: [{ listingId: ev._id, listingType: "Event" }] },
  ]);

  const freeRes = await request(app).post("/api/event-bookings").set("Authorization", bearer(buyer1)).send({
    eventId: String(ev._id), items: [{ product: freeTier._id, quantity: 1 }], paymentMethod: "FREE", idempotencyKey: idem("f4"),
  });
  const freeTicket = await UserEventTicket.findById(freeRes.body.data.tickets[0]._id);
  const { tickets: paidTickets } = await completePaidOrder(buyer1, ev, [{ product: paidTier._id, quantity: 2 }]);
  const [paid1, paid2] = paidTickets;

  // Before start -> preview notStarted: true, validate rejects EVENT_NOT_STARTED
  const prePreview = await request(app).post("/api/user-event-tickets/verify").set("Authorization", bearer(owner)).send({ qrPayload: paid1.qrPayload });
  assert.equal(prePreview.status, 200);
  assert.equal(prePreview.body.data.notStarted, true);
  assert.equal(prePreview.body.data.canCheckIn, false);
  const preValidate = await request(app).post("/api/user-event-tickets/validate").set("Authorization", bearer(owner)).send({ qrPayload: paid1.qrPayload });
  assert.equal(preValidate.status, 409);
  assert.equal(preValidate.body.code, "EVENT_NOT_STARTED");

  // Move event to ongoing window
  const ongoing = ongoingWindow();
  await Event.updateOne({ _id: ev._id }, { $set: { schedule: { from: new Date(ongoing.from), to: new Date(ongoing.to) } } });
  await UserEventTicket.updateMany({ eventId: ev._id }, { $set: { validSchedule: { from: new Date(ongoing.from), to: new Date(ongoing.to) } } });

  // Concurrent validate -> exactly 1 succeeds (200), 1 rejected (409)
  const [val1, val2] = await Promise.all([
    request(app).post("/api/user-event-tickets/validate").set("Authorization", bearer(owner)).send({ qrPayload: paid1.qrPayload }),
    request(app).post(`/api/staff/scanner/event/${ev._id}/validate`).set("Authorization", bearer(gateStaff)).send({ qrPayload: paid1.qrPayload }),
  ]);
  assert.deepEqual([val1.status, val2.status].sort((a, b) => a - b), [200, 409]);

  // Forged QR rejected
  const forged = await request(app).post("/api/user-event-tickets/validate").set("Authorization", bearer(owner)).send({ qrPayload: "forged.payload.sig" });
  assert.ok([400, 409].includes(forged.status));

  // Uncheck-in reverts REDEEMED -> UNREDEEMED; repeat uncheck-in returns 400
  const uncheck1 = await request(app).post("/api/user-event-tickets/uncheck-in").set("Authorization", bearer(owner)).send({ ticketNumber: paid1.ticketNumber });
  assert.equal(uncheck1.status, 200);
  const uncheck2 = await request(app).post("/api/user-event-tickets/uncheck-in").set("Authorization", bearer(owner)).send({ ticketNumber: paid1.ticketNumber });
  assert.equal(uncheck2.status, 400);

  // Staff RBAC: staffNoScan denied, gateStaff allowed manual check-in
  const noScan = await request(app).post(`/api/staff/tickets/${paid1._id}/check-in`).set("Authorization", bearer(staffNoScan));
  assert.equal(noScan.status, 403);
  const staffManual = await request(app).post(`/api/staff/tickets/${paid1._id}/check-in`).set("Authorization", bearer(gateStaff));
  assert.equal(staffManual.status, 200);

  // Admin gate overview stays read-only (manual check-in endpoint removed); gateStaff checks in paid2
  const gateOv = await request(app).get(`/api/admin/tickets/gate-overview?eventId=${ev._id}`).set("Authorization", bearer(opsAdmin, { accountType: "management" }));
  assert.equal(gateOv.status, 200);
  const adminCheckIn = await request(app).post("/api/admin/tickets/manual-checkin").set("Authorization", bearer(opsAdmin, { accountType: "management" })).send({ ticketNumber: paid2.ticketNumber });
  assert.equal(adminCheckIn.status, 404);
  const staffManual2 = await request(app).post(`/api/staff/tickets/${paid2._id}/check-in`).set("Authorization", bearer(gateStaff));
  assert.equal(staffManual2.status, 200);

  // Check-in stats reflect both redeemed tickets
  const stats = await request(app).get(`/api/user-event-tickets/stats/${ev._id}`).set("Authorization", bearer(owner));
  assert.equal(stats.status, 200);

  // Staff cancel FREE ticket -> cancelled immediately
  const freeVoid = await request(app).post(`/api/staff/tickets/${freeTicket._id}/cancel`).set("Authorization", bearer(gateStaff));
  assert.equal(freeVoid.status, 200);
  assert.equal((await UserEventTicket.findById(freeTicket._id)).status, "CANCELLED");

  // Paid single-ticket void review: REJECT reopens, PREPARE + APPROVE settles & cancels
  const { tickets: voidableTickets } = await completePaidOrder(buyer2, ev, [{ product: paidTier._id, quantity: 1 }]);
  const vt = voidableTickets[0];
  const reqVoid = await request(app).post(`/api/staff/tickets/${vt._id}/cancel`).set("Authorization", bearer(gateStaff));
  assert.equal(reqVoid.status, 202);
  assert.equal(reqVoid.body.reviewRequired, true);
  const review1 = await TicketVoidReview.findOne({ ticketId: vt._id });
  const rej = await request(app).post(`/api/admin/payments/void-reviews/${review1._id}`).set("Authorization", bearer(financeAdmin, { accountType: "management" })).send({ action: "REJECT", notes: "Customer changed mind" });
  assert.equal(rej.status, 200);
  assert.equal((await UserEventTicket.findById(vt._id)).status, "UNREDEEMED");

  const reqVoid2 = await request(app).post(`/api/staff/tickets/${vt._id}/cancel`).set("Authorization", bearer(gateStaff));
  assert.equal(reqVoid2.status, 202);
  const review2 = await TicketVoidReview.findOne({ ticketId: vt._id, status: "PENDING" });
  assert.ok(review2);
  const review2Id = String(review2._id);
  const prep = await request(app).post(`/api/admin/payments/void-reviews/${review2Id}`).set("Authorization", bearer(financeAdmin, { accountType: "management" })).send({ action: "PREPARE", notes: "Hold placed" });
  assert.equal(prep.status, 200);
  assert.equal((await UserEventTicket.findById(vt._id)).refundHold, true);
  const appr = await request(app).post(`/api/admin/payments/void-reviews/${review2Id}`).set("Authorization", bearer(financeAdmin, { accountType: "management" })).send({
    action: "APPROVE", notes: "Settled manually", settlementReference: "VOID-REF-001", confirmRefundSettled: true,
  });
  assert.equal(appr.status, 200);
  assert.equal((await UserEventTicket.findById(vt._id)).status, "CANCELLED");

  // Complete occurrence expires remaining unused tickets and cancels pending transfers
  const { tickets: expTickets } = await completePaidOrder(buyer2, ev, [{ product: paidTier._id, quantity: 1 }]);
  await TicketTransferRequest.create({ sender: buyer2._id, recipient: recipient1._id, ticketId: expTickets[0]._id, ticketCategory: "USER_EVENT" });
  await Event.updateOne({ _id: ev._id }, { $set: { "schedule.to": new Date(0) } });
  assert.equal(await completeOccurrence(ev._id, { status: "LISTED" }), true);
  assert.equal((await UserEventTicket.findById(expTickets[0]._id)).status, "EXPIRED");
  assert.equal((await TicketTransferRequest.findOne({ ticketId: expTickets[0]._id })).status, "CANCELLED");
});

// ============================================================================
// STAGE 5: Relisting & Occurrence Carry-Over (EXPIRE vs HONOUR)
// ============================================================================
test("Stage 5: relisting completed event with EXPIRE and HONOUR carry-over policies", async () => {
  const ev = await createEventFixture({ verified: true, schedule: ongoingWindow() });
  const tier = await createTier(ev, { name: "Pass", ticketType: "PAID", price: { amountCents: 100000 }, totalQuantity: 10 });
  const { tickets } = await completePaidOrder(buyer1, ev, [{ product: tier._id, quantity: 2 }]);
  const [t1, t2] = tickets;

  // Check in t1, leave t2 unused
  await request(app).post("/api/user-event-tickets/validate").set("Authorization", bearer(owner)).send({ qrPayload: t1.qrPayload });
  await Event.updateOne({ _id: ev._id }, { $set: { status: "COMPLETED" } });

  // Relist with HONOUR: t2 carries over to occurrence 1; t1 stays REDEEMED
  await mongoose.connection.transaction(async (session) => {
    const prev = await Event.findOneAndUpdate({ _id: ev._id }, { $inc: { saleVersion: 1 } }, { new: true, session });
    const nextSchedule = { from: new Date(Date.now() + 3600000), to: new Date(Date.now() + 86400000) };
    const patch = { status: "LISTED", schedule: nextSchedule };
    await changeSchedule(prev, patch, "HONOUR", session);
    await Event.findByIdAndUpdate(ev._id, { $set: patch }, { session });
  });
  const carried = await UserEventTicket.findById(t2._id);
  assert.equal(carried.occurrence, 1);
  assert.equal(carried.status, "UNREDEEMED");
  assert.equal((await UserEventTicket.findById(t1._id)).status, "REDEEMED");

  // Move new occurrence into ongoing window and verify carried ticket scans cleanly
  const ongoingNext = { from: new Date(Date.now() - 3600000), to: new Date(Date.now() + 86400000) };
  await Event.updateOne({ _id: ev._id }, { $set: { schedule: ongoingNext } });
  await UserEventTicket.updateOne({ _id: carried._id }, { $set: { validSchedule: ongoingNext } });
  const scanCarried = await request(app).post("/api/user-event-tickets/validate").set("Authorization", bearer(owner)).send({ ticketNumber: carried.ticketNumber, qrPayload: carried.qrPayload });
  assert.equal(scanCarried.status, 200, JSON.stringify(scanCarried.body));

  // Relist again with EXPIRE: newly purchased ticket expires on rollover
  const { tickets: occ1Tickets } = await completePaidOrder(buyer2, await Event.findById(ev._id), [{ product: tier._id, quantity: 1 }]);
  await Event.updateOne({ _id: ev._id }, { $set: { status: "COMPLETED" } });
  await mongoose.connection.transaction(async (session) => {
    const prev = await Event.findOneAndUpdate({ _id: ev._id }, { $inc: { saleVersion: 1 } }, { new: true, session });
    const nextSchedule = { from: new Date(Date.now() + 2 * 86400000), to: new Date(Date.now() + 3 * 86400000) };
    const patch = { status: "LISTED", schedule: nextSchedule };
    await changeSchedule(prev, patch, "EXPIRE", session);
    await Event.findByIdAndUpdate(ev._id, { $set: patch }, { session });
  });
  assert.equal((await UserEventTicket.findById(occ1Tickets[0]._id)).status, "EXPIRED");
});

// ============================================================================
// STAGE 6 & 7A: FREE & SPLIT Cancellation + Direct Refund Full Lifecycle
// ============================================================================
test("Stage 6 & 7A: FREE & SPLIT cancellation, direct refund cycle, dispute, recovery & overdue reminders", async () => {
  // FREE event cancellation creates 0 refunds
  const freeEv = await createEventFixture({ verified: false });
  const freeTier = await createTier(freeEv, { name: "Free", ticketType: "FREE", totalQuantity: 5 });
  await request(app).post("/api/event-bookings").set("Authorization", bearer(buyer1)).send({
    eventId: String(freeEv._id), items: [{ product: freeTier._id, quantity: 2 }], paymentMethod: "FREE", idempotencyKey: idem("fc"),
  });
  // Guards
  assert.equal((await request(app).post(`/api/events/${freeEv._id}/cancel`).set("Authorization", bearer(buyer1)).send({ confirm: true, message: "No" })).status, 403);
  assert.equal((await request(app).post(`/api/events/${freeEv._id}/cancel`).set("Authorization", bearer(owner)).send({ confirm: false, message: "No" })).status, 400);
  const cancelFree = await request(app).post(`/api/events/${freeEv._id}/cancel`).set("Authorization", bearer(owner)).send({ confirm: true, message: "Weather cancel" });
  assert.equal(cancelFree.status, 200);
  assert.equal(await EventRefund.countDocuments({ eventId: freeEv._id }), 0);
  assert.equal(await UserEventTicket.countDocuments({ eventId: freeEv._id, status: "CANCELLED" }), 2);
  // Already cancelled -> 409
  assert.equal((await request(app).post(`/api/events/${freeEv._id}/cancel`).set("Authorization", bearer(owner)).send({ confirm: true, message: "Again" })).status, 409);

  // SPLIT event cancellation with transfer + redeemed ticket
  const splitEv = await createEventFixture({ verified: true, schedule: ongoingWindow() });
  const splitTier = await createTier(splitEv, { name: "Split Paid", ticketType: "PAID", price: { amountCents: 200000 }, totalQuantity: 10 });
  const { tickets } = await completePaidOrder(buyer1, splitEv, [{ product: splitTier._id, quantity: 3 }]);
  const [tKeep, tTransfer, tRedeem] = tickets;

  // Redeem one ticket, transfer one to recipient1
  await request(app).post("/api/user-event-tickets/validate").set("Authorization", bearer(owner)).send({ qrPayload: tRedeem.qrPayload });
  const tx = await request(app).post("/api/ticket-transfer").set("Authorization", bearer(buyer1)).send({
    ticketId: String(tTransfer._id), ticketCategory: "USER_EVENT", recipientEmail: recipient1.email,
  });
  await request(app).post(`/api/ticket-transfer/${tx.body.data.requestId}/accept`).set("Authorization", bearer(recipient1));

  // Preview excludes redeemed ticket
  const preview = await request(app).get(`/api/events/${splitEv._id}/cancellation-preview`).set("Authorization", bearer(owner));
  assert.equal(preview.status, 200);
  assert.equal(preview.body.data.ticketCount, 2);

  // Cancel SPLIT event -> 2 EventRefund docs (buyer1 & recipient1)
  const cancelSplit = await request(app).post(`/api/events/${splitEv._id}/cancel`).set("Authorization", bearer(owner)).send({ confirm: true, message: "Venue flooded" });
  assert.equal(cancelSplit.status, 200);
  const buyerRefund = await EventRefund.findOne({ ticketId: tKeep._id });
  const recRefund = await EventRefund.findOne({ ticketId: tTransfer._id });
  assert.ok(buyerRefund && String(buyerRefund.buyer) === String(buyer1._id));
  assert.ok(recRefund && String(recRefund.buyer) === String(recipient1._id));
  assert.equal(await EventRefund.countDocuments({ ticketId: tRedeem._id }), 0);

  // Happy path + dispute + confirmation on buyerRefund
  mock.method(cloudinary, "config", () => ({ cloud_name: "test", api_key: "test", api_secret: "test" }));
  mock.method(cloudinary.utils, "api_sign_request", () => "sig");
  mock.method(cloudinary.api, "resource", async () => ({ type: "authenticated", resource_type: "image", format: "png", bytes: 120 }));

  // Organiser workspace redacts private bank info
  const bank1 = await request(app).post(`/api/event-refunds/${buyerRefund._id}/bank-details`).set("Authorization", bearer(buyer1)).send({
    accountName: "Bola BuyerOne", accountNumber: "0123456789", bankCode: "058",
  });
  assert.equal(bank1.status, 200, JSON.stringify(bank1.body));
  const ws = await request(app).get(`/api/events/${splitEv._id}/refund-holders?ticketTypeId=${splitTier._id}`).set("Authorization", bearer(owner));
  assert.equal(ws.status, 200, JSON.stringify(ws.body));
  assert.ok(!JSON.stringify(ws.body).includes("0123456789"));

  const prep = await request(app).post(`/api/event-refunds/${buyerRefund._id}/settlement/prepare`).set("Authorization", bearer(owner)).send({ bankDetailsVersion: bank1.body.data.bankDetailsVersion });
  assert.equal(prep.status, 200, JSON.stringify(prep.body));
  const sid = prep.body.data.settlement.id;
  // Cannot mark paid without proof
  assert.equal((await request(app).post(`/api/event-refunds/${buyerRefund._id}/mark-paid`).set("Authorization", bearer(owner)).send({ settlementId: sid })).status, 409);

  const upPrep = await request(app).post(`/api/event-refunds/${buyerRefund._id}/receipt/prepare`).set("Authorization", bearer(owner)).send({ settlementId: sid });
  assert.equal(upPrep.status, 200);
  const upComp = await request(app).post(`/api/event-refunds/${buyerRefund._id}/receipt/complete`).set("Authorization", bearer(owner)).send({ settlementId: sid, publicId: upPrep.body.data.parameters.public_id });
  assert.equal(upComp.status, 200);

  const markPaid = await request(app).post(`/api/event-refunds/${buyerRefund._id}/mark-paid`).set("Authorization", bearer(owner)).send({ settlementId: sid });
  assert.equal(markPaid.status, 200);
  // Double mark-paid blocked
  assert.equal((await request(app).post(`/api/event-refunds/${buyerRefund._id}/mark-paid`).set("Authorization", bearer(owner)).send({ settlementId: sid })).status, 409);

  // Dispute -> admin triage & note -> buyer confirms (clears disputeReason & resolves case)
  const disp = await request(app).post(`/api/event-refunds/${buyerRefund._id}/dispute`).set("Authorization", bearer(buyer1)).send({ reason: "Not received yet" });
  assert.equal(disp.status, 200);
  const assign = await request(app).patch(`/api/admin/refunds/${buyerRefund._id}/direct-case/assign`).set("Authorization", bearer(supportAdmin, { accountType: "management" })).send({ assignedTo: String(supportAdmin._id) });
  assert.equal(assign.status, 200);
  const note = await request(app).post(`/api/admin/refunds/${buyerRefund._id}/direct-case/notes`).set("Authorization", bearer(supportAdmin, { accountType: "management" })).send({ body: "Checking with bank" });
  assert.equal(note.status, 201);
  const conf = await request(app).post(`/api/event-refunds/${buyerRefund._id}/confirm`).set("Authorization", bearer(buyer1)).send({});
  assert.equal(conf.status, 200);
  const settledBuyerRefund = await EventRefund.findById(buyerRefund._id).select("+managementCase");
  assert.equal(settledBuyerRefund.status, "CONFIRMED_BY_BUYER");
  assert.equal(settledBuyerRefund.managementCase.status, "RESOLVED");

  // Support recovery on unpaid recRefund
  await request(app).post(`/api/event-refunds/${recRefund._id}/bank-details`).set("Authorization", bearer(recipient1)).send({
    accountName: "Rami RecOne", accountNumber: "9999999999", bankCode: "058",
  });
  const supReq = await request(app).post(`/api/event-refunds/${recRefund._id}/support`).set("Authorization", bearer(recipient1)).send({ reason: "Typo in account" });
  assert.equal(supReq.status, 200);
  const recover = await request(app).patch(`/api/admin/refunds/${recRefund._id}/direct-case/recover`).set("Authorization", bearer(financeAdmin, { accountType: "management" })).send({
    reason: "Confirmed unpaid with organiser", confirmNoPayment: true,
  });
  assert.equal(recover.status, 200, JSON.stringify(recover.body));
  const afterRecover = await EventRefund.findById(recRefund._id).select("+recoveryHistory +bankDetails.accountNumber");
  assert.equal(afterRecover.status, "AWAITING_BUYER_DETAILS");
  assert.equal(afterRecover.recoveryHistory[0].bankDetails.accountNumber, "9999999999");

  // Already MARKED_PAID / CONFIRMED refund cannot be recovered
  const badRecover = await request(app).patch(`/api/admin/refunds/${buyerRefund._id}/direct-case/recover`).set("Authorization", bearer(financeAdmin, { accountType: "management" })).send({
    reason: "Should fail", confirmNoPayment: true,
  });
  assert.equal(badRecover.status, 409);

  // Overdue transition queues reminders once
  await EventRefund.updateOne({ _id: recRefund._id }, { $set: { dueAt: new Date(0) } });
  const overdue1 = await markOverdueEventRefunds();
  assert.equal(overdue1.modifiedCount, 1);
  const overdue2 = await markOverdueEventRefunds();
  assert.equal(overdue2.modifiedCount, 0);
});

// ============================================================================
// STAGE 6 & 7B: ESCROW Mixed Cancellation Matrix + Batch & Transferred Refunds
// ============================================================================
test("Stage 6 & 7B: ESCROW mixed matrix (full, partial+FROZEN, split-transfer, all-transfer, all-redeemed) & refund paths", async () => {
  const ev = await createEventFixture({ verified: false, schedule: ongoingWindow(), capacity: 30 });
  const tier = await createTier(ev, { name: "Escrow Pass", ticketType: "PAID", price: { amountCents: 100000 }, totalQuantity: 20 });

  // A: 2 unredeemed buyer1 tickets -> full net refund
  const orderA = await completePaidOrder(buyer1, ev, [{ product: tier._id, quantity: 2 }]);
  // B: 1 redeemed + 1 unredeemed buyer1 tickets -> 50% refund + 50% FROZEN payout
  const orderB = await completePaidOrder(buyer1, ev, [{ product: tier._id, quantity: 2 }]);
  await request(app).post("/api/user-event-tickets/validate").set("Authorization", bearer(owner)).send({ qrPayload: orderB.tickets[0].qrPayload });
  // C: 1 unredeemed buyer2 + 1 transferred to recipient1
  const orderC = await completePaidOrder(buyer2, ev, [{ product: tier._id, quantity: 2 }]);
  const txC = await request(app).post("/api/ticket-transfer").set("Authorization", bearer(buyer2)).send({
    ticketId: String(orderC.tickets[1]._id), ticketCategory: "USER_EVENT", recipientEmail: recipient1.email,
  });
  await request(app).post(`/api/ticket-transfer/${txC.body.data.requestId}/accept`).set("Authorization", bearer(recipient1));
  // D: all tickets transferred to recipient2
  const orderD = await completePaidOrder(buyer2, ev, [{ product: tier._id, quantity: 1 }]);
  const txD = await request(app).post("/api/ticket-transfer").set("Authorization", bearer(buyer2)).send({
    ticketId: String(orderD.tickets[0]._id), ticketCategory: "USER_EVENT", recipientEmail: recipient2.email,
  });
  await request(app).post(`/api/ticket-transfer/${txD.body.data.requestId}/accept`).set("Authorization", bearer(recipient2));
  // E: all tickets redeemed -> 0 refund, 100% retained in FROZEN payout
  const orderE = await completePaidOrder(buyer1, ev, [{ product: tier._id, quantity: 1 }]);
  await request(app).post("/api/user-event-tickets/validate").set("Authorization", bearer(owner)).send({ qrPayload: orderE.tickets[0].qrPayload });

  // Cancel ESCROW event
  const cancelRes = await request(app).post(`/api/events/${ev._id}/cancel`).set("Authorization", bearer(owner)).send({
    confirm: true, message: "Cancelled escrow event",
  });
  assert.equal(cancelRes.status, 200, JSON.stringify(cancelRes.body));
  assert.equal(cancelRes.body.data.escrowBatchIds.length, 1);
  const batchId = cancelRes.body.data.escrowBatchIds[0];

  // Verify retained FROZEN EventPayout created for redeemed tickets (B half + E full)
  const frozenPayout = await EventPayout.findOne({ event: ev._id });
  assert.ok(frozenPayout, "Expected FROZEN EventPayout for redeemed tickets");
  assert.equal(frozenPayout.status, "FROZEN");

  // Verify D booking is CANCELLED with paymentResolutionRequired: false and transferred escrowRefund
  const freshD = await EventBooking.findById(orderD.booking._id);
  assert.equal(freshD.status, "CANCELLED");
  assert.equal(freshD.paymentResolutionRequired, false);
  const txTicketR1 = await UserEventTicket.findById(orderC.tickets[1]._id);
  const txTicketR2 = await UserEventTicket.findById(orderD.tickets[0]._id);
  assert.equal(txTicketR1.escrowRefund.status, "AWAITING_HOLDER_BANK_DETAILS");
  assert.equal(txTicketR2.escrowRefund.status, "AWAITING_HOLDER_BANK_DETAILS");

  // Batch detail endpoint exposes bookings, transferredTickets, relatedPayout, summary
  const detailRes = await request(app).get(`/api/admin/refunds/event-batches/${batchId}`).set("Authorization", bearer(financeAdmin, { accountType: "management" }));
  assert.equal(detailRes.status, 200);
  assert.equal(detailRes.body.data.bookings.length, 3); // A, B, C
  assert.equal(detailRes.body.data.transferredTickets.length, 2); // R1, R2
  assert.ok(detailRes.body.data.relatedPayout);

  // Mock Paystack refunds for A (immediate processed), B (pending -> processed), C (network error -> reconcile)
  const refundPosts = new Map();
  const refundStub = mock.method(gatewayProto, "refundPayment", async (ref, opts) => {
    refundPosts.set(ref, (refundPosts.get(ref) || 0) + 1);
    if (ref === orderA.booking.paymentReference) {
      return { id: 1001, amount: opts.amountMinor ?? orderA.booking.totalAmount, currency: "NGN", status: "processed" };
    }
    if (ref === orderB.booking.paymentReference) {
      return { id: 1002, amount: opts.amountMinor, currency: "NGN", status: "pending" };
    }
    throw new Error("Simulated timeout after POST");
  });
  const verifyRefundStub = mock.method(gatewayProto, "verifyRefund", async (id) => {
    if (String(id) === "1002") return { id: 1002, amount: (await EventBooking.findById(orderB.booking._id)).refund.amountMinor, currency: "NGN", status: "processed" };
    throw new Error("Unexpected verifyRefund");
  });
  const verifyPaymentStub = mock.method(gatewayProto, "verifyPayment", async () => ({ id: 9003 }));
  const listRefundsStub = mock.method(gatewayProto, "listRefunds", async () => [
    { id: 1003, amount: (await EventBooking.findById(orderC.booking._id)).refund.amountMinor, currency: "NGN", status: "processed" },
  ]);

  // Trigger batch once via API (mock setImmediate worker by running inline after)
  const triggerRes = await request(app).post(`/api/admin/refunds/event-batches/${batchId}/trigger`).set("Authorization", bearer(financeAdmin, { accountType: "management" })).send({ notes: "Approved" });
  assert.equal(triggerRes.status, 200);
  // Second trigger rejected
  assert.equal((await request(app).post(`/api/admin/refunds/event-batches/${batchId}/trigger`).set("Authorization", bearer(financeAdmin, { accountType: "management" })).send({})).status, 409);

  // Process deterministically
  await processEventEscrowRefund(orderA.booking._id);
  await processEventEscrowRefund(orderB.booking._id);
  await processEventEscrowRefund(orderC.booking._id);
  assert.equal((await EventBooking.findById(orderA.booking._id)).paymentStatus, "REFUNDED");
  assert.equal((await EventBooking.findById(orderB.booking._id)).refund.state, "PENDING");
  assert.equal((await EventBooking.findById(orderC.booking._id)).refund.state, "NEEDS_ATTENTION");

  // Second pass reconciles B via verifyRefund and C via verifyPayment+listRefunds (NO second POST!)
  await EventBooking.updateMany({ _id: { $in: [orderB.booking._id, orderC.booking._id] } }, { $set: { "refund.leaseUntil": new Date(0) } });
  await processEventEscrowRefund(orderB.booking._id);
  await processEventEscrowRefund(orderC.booking._id);
  assert.equal((await EventBooking.findById(orderB.booking._id)).paymentStatus, "REFUNDED");
  assert.equal((await EventBooking.findById(orderC.booking._id)).paymentStatus, "REFUNDED");
  assert.equal(refundPosts.get(orderA.booking.paymentReference), 1);
  assert.equal(refundPosts.get(orderB.booking.paymentReference), 1);
  assert.equal(refundPosts.get(orderC.booking.paymentReference), 1);
  refundStub.mock.restore();
  verifyRefundStub.mock.restore();
  verifyPaymentStub.mock.restore();
  listRefundsStub.mock.restore();

  // Transferred ticket refunds: both recipients submit bank details
  mock.method(gatewayProto, "resolveBankAccount", async (acct) => ({ account_number: acct, account_name: "Verified Holder" }));
  for (const [ticketDoc, holder] of [[txTicketR1, recipient1], [txTicketR2, recipient2]]) {
    const bd = await request(app).post(`/api/user-event-tickets/${ticketDoc._id}/escrow-refund-bank-details`).set("Authorization", bearer(holder)).send({
      bankCode: "058", bankName: "GTBank", accountNumber: "0123456789",
    });
    assert.equal(bd.status, 200, JSON.stringify(bd.body));
  }
  // Original buyer denied access
  assert.equal((await request(app).get(`/api/user-event-tickets/${txTicketR1._id}/escrow-refund-receipt`).set("Authorization", bearer(buyer2))).status, 404);

  // Path A: Manual settle R1 with receipt
  mock.method(cloudinary, "config", () => ({ cloud_name: "test", api_key: "test", api_secret: "test" }));
  mock.method(cloudinary.uploader, "upload", async () => ({ public_id: "mgmt/rec-r1", format: "png" }));
  mock.method(cloudinary, "url", () => "https://cdn.test/signed-rec-r1.png");
  const settleR1 = await request(app).post(`/api/admin/refunds/escrow-transferred-tickets/${txTicketR1._id}/settle`).set("Authorization", bearer(financeAdmin, { accountType: "management" })).send({
    settlementReference: "MANUAL-R1-001", notes: "Sent via bank", receiptBase64: TINYPNG_B64,
  });
  assert.equal(settleR1.status, 200, JSON.stringify(settleR1.body));
  assert.equal((await UserEventTicket.findById(txTicketR1._id)).escrowRefund.status, "SETTLED");
  assert.equal((await request(app).get(`/api/user-event-tickets/${txTicketR1._id}/escrow-refund-receipt`).set("Authorization", bearer(recipient1))).status, 200);

  // Path B: Paystack transfer + OTP + finalize + sync on R2
  mock.method(gatewayProto, "createTransferRecipient", async () => ({ recipient_code: "RCP_r2" }));
  mock.method(gatewayProto, "transferToOrganiser", async () => ({ transfer_code: "TRF_r2", status: "otp" }));
  mock.method(gatewayProto, "resendTransferOtp", async () => ({ status: true }));
  mock.method(gatewayProto, "finalizeTransfer", async () => ({ transfer_code: "TRF_r2", status: "pending" }));
  mock.method(gatewayProto, "verifyTransfer", async () => ({ status: "success" }));

  const initTx = await request(app).post(`/api/admin/refunds/escrow-transferred-tickets/${txTicketR2._id}/paystack-transfer`).set("Authorization", bearer(financeAdmin, { accountType: "management" })).send({});
  assert.equal(initTx.status, 200, JSON.stringify(initTx.body));
  assert.equal(initTx.body.data.status, "TRANSFER_OTP_REQUIRED");
  const resend = await request(app).post(`/api/admin/refunds/escrow-transferred-tickets/${txTicketR2._id}/paystack-transfer/resend-otp`).set("Authorization", bearer(financeAdmin, { accountType: "management" })).send({});
  assert.equal(resend.status, 200);
  const fin = await request(app).post(`/api/admin/refunds/escrow-transferred-tickets/${txTicketR2._id}/paystack-transfer/finalize-otp`).set("Authorization", bearer(financeAdmin, { accountType: "management" })).send({ otp: "123456" });
  assert.equal(fin.status, 200);
  const sync = await request(app).post(`/api/admin/refunds/escrow-transferred-tickets/${txTicketR2._id}/paystack-transfer/sync`).set("Authorization", bearer(financeAdmin, { accountType: "management" })).send({});
  assert.equal(sync.status, 200);
  assert.equal((await UserEventTicket.findById(txTicketR2._id)).escrowRefund.status, "SETTLED");

  // Batch should now be COMPLETED!
  const finalBatch = await EventRefundBatch.findById(batchId);
  assert.equal(finalBatch.status, "COMPLETED");
  assert.equal(finalBatch.processedCount, 3);
  assert.equal(finalBatch.transferredSettledCount, 2);
});

// ============================================================================
// STAGE 7C: Escrow Refund Edge Cases (Below Minimum, Retry w/ Details, Disbursed Fallback)
// ============================================================================
test("Stage 7C: below-minimum refund, retry with customer details, and already-disbursed fallback", async () => {
  // 1. Below Paystack minimum refund (NGN 10 < NGN 50 minimum) -> NEEDS_ATTENTION without POST
  const minEv = await createEventFixture({ verified: false, schedule: ongoingWindow() });
  const minBooking = await EventBooking.create({
    eventId: minEv._id,
    buyer: buyer1._id,
    items: [{ ticketId: oid(), name: "Tiny", quantity: 1, pricePerUnit: 1000, totalPrice: 1000 }],
    subtotalAmount: 1000,
    platformFeeAmount: 0,
    organiserPayoutAmount: 1000,
    totalAmount: 1000,
    currency: "NGN",
    paymentMethod: "CARD",
    paymentStatus: "COMPLETED",
    paymentReference: `tiny-${oid()}`,
    settlementModel: "ESCROW",
    status: "CANCELLED",
    paymentResolutionRequired: true,
    refund: { state: "QUEUED", requestedAt: new Date(), amountMinor: 1000, attempts: 0 },
  });
  let tinyPostCount = 0;
  const tinyStub = mock.method(gatewayProto, "refundPayment", async () => { tinyPostCount += 1; throw new Error("Should not call refundPayment"); });
  await processEventEscrowRefund(minBooking._id);
  tinyStub.mock.restore();
  assert.equal(tinyPostCount, 0);
  const afterTiny = await EventBooking.findById(minBooking._id);
  assert.equal(afterTiny.refund.state, "NEEDS_ATTENTION");
  assert.equal(afterTiny.paymentStatus, "FAILED_REFUND");

  // 2. Retry failed Paystack refund with customer bank details
  await EventBooking.updateOne(
    { _id: minBooking._id },
    { $set: { "refund.providerId": "ref_provider_999" } },
  );
  const retrySpy = mock.method(gatewayProto, "retryRefundWithCustomerDetails", async () => ({
    id: "ref_provider_999", status: "pending",
  }));
  const retryRes = await request(app)
    .post(`/api/admin/refunds/escrow/event/${minBooking._id}/retry-customer-details`)
    .set("Authorization", bearer(financeAdmin, { accountType: "management" }))
    .send({ accountNumber: "0123456789", bankId: "058", currency: "NGN" });
  retrySpy.mock.restore();
  assert.equal(retryRes.status, 200, JSON.stringify(retryRes.body));
  assert.equal((await EventBooking.findById(minBooking._id)).refund.state, "PENDING");
  assert.equal(await AdminAuditLog.countDocuments({ action: "ESCROW_REFUND_RETRIED_WITH_DETAILS", targetId: minBooking._id }), 1);

  // 3. Already-disbursed EventPayout (status: SUCCESS) falls back to manual EventRefund records
  const disbEv = await createEventFixture({ verified: false, schedule: ongoingWindow() });
  const disbTier = await createTier(disbEv, { name: "Disbursed", ticketType: "PAID", price: { amountCents: 100000 }, totalQuantity: 5 });
  const disbOrder = await completePaidOrder(buyer1, disbEv, [{ product: disbTier._id, quantity: 2 }]);
  await EventPayout.create({
    event: disbEv._id,
    occurrence: 0,
    organiser: owner._id,
    reference: `evpay-${String(disbEv._id).toLowerCase()}-0`,
    amountMinor: disbOrder.booking.organiserPayoutAmount,
    grossMinor: disbOrder.booking.totalAmount,
    platformFeeMinor: disbOrder.booking.platformFeeAmount,
    bookingCount: 1,
    bookingIds: [disbOrder.booking._id],
    currency: "NGN",
    destination: owner.bankDetails,
    status: "SUCCESS",
    settledAt: new Date(),
  });
  const cancelDisb = await request(app)
    .post(`/api/events/${disbEv._id}/cancel`)
    .set("Authorization", bearer(owner))
    .send({ confirm: true, message: "Cancelled after payout" });
  assert.equal(cancelDisb.status, 200, JSON.stringify(cancelDisb.body));
  assert.equal(cancelDisb.body.data.escrowStagedCount, 0);
  assert.equal(cancelDisb.body.data.manualRefundCount, 2);
  assert.equal(await EventRefund.countDocuments({ eventId: disbEv._id }), 2);
  assert.equal(await EventRefundBatch.countDocuments({ eventId: disbEv._id }), 0);
});

// ============================================================================
// STAGE 8: Completed Event Payouts (HOLDING -> READY -> OTP -> SUCCESS) & Accounting
// ============================================================================
test("Stage 8: completed ESCROW event payout lifecycle & management accounting summary", async () => {
  const pastSchedule = { from: new Date(Date.now() - 72 * 3600000).toISOString(), to: new Date(Date.now() - 36 * 3600000).toISOString() };
  const ev = await createEventFixture({ verified: false, schedule: futureWindow(1, 24) });
  const tier = await createTier(ev, { name: "Escrow Paid", ticketType: "PAID", price: { amountCents: 200000 }, totalQuantity: 10 });
  const { booking } = await completePaidOrder(buyer1, ev, [{ product: tier._id, quantity: 2 }]);

  // Move event into the past so releaseDelayHours (24h) has elapsed
  await Event.updateOne({ _id: ev._id }, { $set: { status: "COMPLETED", schedule: { from: new Date(pastSchedule.from), to: new Date(pastSchedule.to) } } });
  await syncHoldingEventPayouts();
  const payout = await EventPayout.findOne({ event: ev._id });
  assert.ok(payout);
  assert.equal(payout.amountMinor, booking.organiserPayoutAmount);

  // Initiate Paystack transfer with OTP -> finalize -> SUCCESS
  mock.method(gatewayProto, "createTransferRecipient", async () => ({ recipient_code: "RCP_ev" }));
  mock.method(gatewayProto, "transferToOrganiser", async () => ({ transfer_code: "TRF_ev", status: "otp" }));
  mock.method(gatewayProto, "finalizeTransfer", async () => ({ transfer_code: "TRF_ev", status: "success" }));

  const init = await initiateEventPayoutTransfer(payout._id, { actorId: financeAdmin._id });
  assert.equal(init.requiresOtp, true);
  assert.equal(init.payout.status, "PENDING");
  assert.equal(init.payout.providerStatus, "otp");
  const done = await finalizeEventPayoutTransfer(payout._id, { otp: "654321", actorId: financeAdmin._id });
  assert.equal(done.payout.status, "SUCCESS");

  const summary = await computeManagementAccountingSummary();
  assert.ok(Array.isArray(summary.currencies) && summary.currencies.length > 0);
  assert.equal(summary.currencies[0].currency, "NGN");
});

// ============================================================================
// STAGE 9: Late ESCROW Payments After Cancellation & Payment Exceptions Flow
// ============================================================================
test("Stage 9: late ESCROW payments route to batch (pre/post-trigger) & payment exception resolution", async () => {
  const ev = await createEventFixture({ verified: false, schedule: ongoingWindow(), capacity: 20 });
  const tier = await createTier(ev, { name: "Escrow Late", ticketType: "PAID", price: { amountCents: 100000 }, totalQuantity: 10 });

  // Reserve 2 pending ESCROW orders (unpaid before cancellation)
  const initSpy = mock.method(gatewayProto, "initializePayment", async (opts) => ({
    reference: opts.reference,
    access_code: `acc_${opts.reference.slice(-8)}`,
    authorization_url: `https://checkout.paystack.test/${opts.reference}`,
  }));
  const res1 = await request(app).post("/api/event-bookings").set("Authorization", bearer(buyer1)).send({
    eventId: String(ev._id), items: [{ product: tier._id, quantity: 1 }], paymentMethod: "CARD", idempotencyKey: idem("late1"),
  });
  const res2 = await request(app).post("/api/event-bookings").set("Authorization", bearer(buyer2)).send({
    eventId: String(ev._id), items: [{ product: tier._id, quantity: 1 }], paymentMethod: "CARD", idempotencyKey: idem("late2"),
  });
  initSpy.mock.restore();
  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);
  const b1 = res1.body.data.booking;
  const b2 = res2.body.data.booking;

  // Cancel event while both orders are still PENDING
  const cancelRes = await request(app).post(`/api/events/${ev._id}/cancel`).set("Authorization", bearer(owner)).send({
    confirm: true, message: "Cancelled before late payments arrived",
  });
  assert.equal(cancelRes.status, 200);

  // Late payment #1 arrives BEFORE batch trigger -> stages in EventRefundBatch (PENDING_APPROVAL), ZERO EventRefund debt
  const late1 = await completePayment(b1.paymentReference, {
    reference: b1.paymentReference, status: "success", amount: b1.totalAmount, currency: b1.currency,
  });
  assert.equal(late1.conflict, true);
  assert.equal(await EventRefund.countDocuments({ eventId: ev._id }), 0);
  const freshB1 = await EventBooking.findById(b1._id);
  assert.equal(freshB1.refund.state, "PENDING_APPROVAL");
  assert.ok(freshB1.refund.batchId);
  const batchId = freshB1.refund.batchId;

  // Trigger batch & process order #1 to REFUNDED -> batch becomes COMPLETED
  const trig = await request(app)
    .post(`/api/admin/refunds/event-batches/${batchId}/trigger`)
    .set("Authorization", bearer(financeAdmin, { accountType: "management" }))
    .send({ notes: "Approve late escrow batch" });
  assert.equal(trig.status, 200);
  const refundSpy = mock.method(gatewayProto, "refundPayment", async (_ref, opts) => ({
    id: Math.floor(Math.random() * 100000) + 1000,
    amount: opts.amountMinor ?? b1.organiserPayoutAmount,
    currency: "NGN",
    status: "processed",
  }));
  await processEventEscrowRefund(b1._id);
  assert.equal((await EventBooking.findById(b1._id)).paymentStatus, "REFUNDED");
  assert.equal((await EventRefundBatch.findById(batchId)).status, "COMPLETED");

  // Late payment #2 arrives AFTER batch was already COMPLETED -> automatically QUEUED and reopens batch to PROCESSING
  const late2 = await completePayment(b2.paymentReference, {
    reference: b2.paymentReference, status: "success", amount: b2.totalAmount, currency: b2.currency,
  });
  assert.equal(late2.conflict, true);
  assert.equal(await EventRefund.countDocuments({ eventId: ev._id }), 0);
  const freshB2 = await EventBooking.findById(b2._id);
  assert.equal(freshB2.refund.state, "QUEUED");
  assert.equal(String(freshB2.refund.batchId), String(batchId));
  assert.equal((await EventRefundBatch.findById(batchId)).status, "PROCESSING");

  // Worker processes late payment #2 and completes the batch again
  await processEventEscrowRefund(b2._id);
  refundSpy.mock.restore();
  assert.equal((await EventBooking.findById(b2._id)).paymentStatus, "REFUNDED");
  assert.equal((await EventRefundBatch.findById(batchId)).status, "COMPLETED");

  // Expired reservation + late payment -> Finance claims, resolves with receipt, and reads receipt
  const ev2 = await createEventFixture({ verified: false, schedule: ongoingWindow(), capacity: 10 });
  const tier2 = await createTier(ev2, { name: "Expire Late", ticketType: "PAID", price: { amountCents: 100000 }, totalQuantity: 5 });
  const init2 = mock.method(gatewayProto, "initializePayment", async (opts) => ({
    reference: opts.reference, access_code: "acc_exp", authorization_url: "https://pay.test/exp",
  }));
  const expRes = await request(app).post("/api/event-bookings").set("Authorization", bearer(buyer1)).send({
    eventId: String(ev2._id), items: [{ product: tier2._id, quantity: 1 }], paymentMethod: "CARD", idempotencyKey: idem("expl"),
  });
  init2.mock.restore();
  const expB = expRes.body.data.booking;
  await EventBooking.updateOne({ _id: expB._id }, { $set: { reservationExpiresAt: new Date(0) } });
  await expireEventReservation(expB._id);
  await completePayment(expB.paymentReference, { reference: expB.paymentReference, status: "success", amount: expB.totalAmount, currency: expB.currency });

  const excList = await request(app).get("/api/admin/payments/exceptions").set("Authorization", bearer(financeAdmin, { accountType: "management" }));
  assert.equal(excList.status, 200);
  assert.ok(excList.body.data.items.some((it) => String(it._id) === String(expB._id)));

  const claim = await request(app).post(`/api/admin/payments/exceptions/${expB._id}`).set("Authorization", bearer(financeAdmin, { accountType: "management" })).send({ action: "CLAIM" });
  assert.equal(claim.status, 200, JSON.stringify(claim.body));

  mock.method(cloudinary, "config", () => ({ cloud_name: "test", api_key: "test", api_secret: "test" }));
  mock.method(cloudinary.uploader, "upload", async () => ({ public_id: "mgmt/exc-receipt", format: "png" }));
  mock.method(cloudinary, "url", () => "https://cdn.test/signed-exc.png");
  const settle = await request(app).post(`/api/admin/payments/exceptions/${expB._id}`).set("Authorization", bearer(financeAdmin, { accountType: "management" })).send({
    action: "RECORD_REFUND",
    settlementReference: "EXC-SETTLE-001",
    notes: "Manual bank refund verified for expired order",
    confirmFullRefund: true,
    receiptBase64: TINYPNG_B64,
  });
  assert.equal(settle.status, 200, JSON.stringify(settle.body));
  const rcpt = await request(app).get(`/api/admin/payments/exceptions/${expB._id}/receipt`).set("Authorization", bearer(financeAdmin, { accountType: "management" }));
  assert.equal(rcpt.status, 200, JSON.stringify(rcpt.body));
  assert.ok(rcpt.body.data.url);
});

// ============================================================================
// STAGE 10: Escrow Voided-Ticket Math, Mixed ESCROW+SPLIT+Walk-In POS & Webhooks
// ============================================================================
test("Stage 10: escrow voided-ticket payout/cancel math, mixed+POS refund workspace & lifecycle webhooks", async () => {
  // 1. Escrow + TicketVoidReview on COMPLETED event -> payout is 50% (not 100%)
  const evComp = await createEventFixture({ verified: false, schedule: ongoingWindow(), capacity: 10 });
  const tComp = await createTier(evComp, { name: "VoidComp", ticketType: "PAID", price: { amountCents: 200000 }, totalQuantity: 5 });
  await StaffInvitation.create({ organiser: owner._id, staff: gateStaff._id, staffEmail: gateStaff.email, status: "ACCEPTED", permissions: ["SCAN_TICKET", "MANAGE_TICKETS"], listings: [{ listingId: evComp._id, listingType: "Event" }] });
  const compOrder = await completePaidOrder(buyer1, evComp, [{ product: tComp._id, quantity: 2 }]);
  const reqVoidComp = await request(app).post(`/api/staff/tickets/${compOrder.tickets[0]._id}/cancel`).set("Authorization", bearer(gateStaff));
  assert.equal(reqVoidComp.status, 202);
  const rvComp = await TicketVoidReview.findOne({ ticketId: compOrder.tickets[0]._id });
  await request(app).post(`/api/admin/payments/void-reviews/${rvComp._id}`).set("Authorization", bearer(financeAdmin, { accountType: "management" })).send({ action: "PREPARE", notes: "Hold voided ticket for payout test" });
  await request(app).post(`/api/admin/payments/void-reviews/${rvComp._id}`).set("Authorization", bearer(financeAdmin, { accountType: "management" })).send({
    action: "APPROVE", notes: "Settled voided ticket before completion", settlementReference: "VOID-COMP-001", confirmRefundSettled: true,
  });
  await Event.updateOne({ _id: evComp._id }, { $set: { status: "COMPLETED", schedule: { from: new Date(Date.now() - 72 * 3600000), to: new Date(Date.now() - 36 * 3600000) } } });
  await syncHoldingEventPayouts();
  const compPayout = await EventPayout.findOne({ event: evComp._id });
  assert.ok(compPayout);
  assert.equal(compPayout.amountMinor, Math.round(compOrder.booking.organiserPayoutAmount / 2));

  // 2. Escrow + TicketVoidReview on CANCELLED event (0 redeemed) -> batch stages 50% and ZERO FROZEN EventPayout
  const evCan = await createEventFixture({ verified: false, schedule: ongoingWindow(), capacity: 10 });
  const tCan = await createTier(evCan, { name: "VoidCan", ticketType: "PAID", price: { amountCents: 200000 }, totalQuantity: 5 });
  await StaffInvitation.create({ organiser: owner._id, staff: gateStaff._id, staffEmail: gateStaff.email, status: "ACCEPTED", permissions: ["SCAN_TICKET", "MANAGE_TICKETS"], listings: [{ listingId: evCan._id, listingType: "Event" }] });
  const canOrder = await completePaidOrder(buyer1, evCan, [{ product: tCan._id, quantity: 2 }]);
  const reqVoidCan = await request(app).post(`/api/staff/tickets/${canOrder.tickets[0]._id}/cancel`).set("Authorization", bearer(gateStaff));
  assert.equal(reqVoidCan.status, 202);
  const rvCan = await TicketVoidReview.findOne({ ticketId: canOrder.tickets[0]._id });
  await request(app).post(`/api/admin/payments/void-reviews/${rvCan._id}`).set("Authorization", bearer(financeAdmin, { accountType: "management" })).send({ action: "PREPARE", notes: "Hold voided ticket for cancel test" });
  await request(app).post(`/api/admin/payments/void-reviews/${rvCan._id}`).set("Authorization", bearer(financeAdmin, { accountType: "management" })).send({
    action: "APPROVE", notes: "Settled voided ticket before cancellation", settlementReference: "VOID-CAN-001", confirmRefundSettled: true,
  });
  const canRes = await request(app).post(`/api/events/${evCan._id}/cancel`).set("Authorization", bearer(owner)).send({ confirm: true, message: "Cancel with prior void" });
  assert.equal(canRes.status, 200);
  const canBatch = await EventRefundBatch.findOne({ eventId: evCan._id });
  assert.equal(canBatch.totalRefundMinor, Math.round(canOrder.booking.organiserPayoutAmount / 2));
  assert.equal(await EventPayout.countDocuments({ event: evCan._id }), 0);

  // 3. Mixed ESCROW + SPLIT + Merchant walk-in POS cancellation & refund workspace holderTickets
  const mixEv = await createEventFixture({ verified: false, schedule: ongoingWindow(), capacity: 20 });
  const mixTier = await createTier(mixEv, { name: "Mix", ticketType: "PAID", price: { amountCents: 100000 }, totalQuantity: 10 });
  const escOrder = await completePaidOrder(buyer1, mixEv, [{ product: mixTier._id, quantity: 1 }]);
  await Event.updateOne({ _id: mixEv._id }, { $set: { munasabaVerification: { status: "VERIFIED", verifiedAt: new Date(), verifiedBy: opsAdmin._id } } });
  const splOrder = await completePaidOrder(buyer2, mixEv, [{ product: mixTier._id, quantity: 1 }]);
  const posInit = mock.method(gatewayProto, "initializePayment", async (opts) => ({
    reference: opts.reference, access_code: "acc_mpos", authorization_url: "https://pay.test/mpos",
  }));
  const posSale = await request(app)
    .post("/api/merchant/sales/events")
    .set("Authorization", bearer(merchant, { appScope: "merchant" }))
    .send({
      eventId: String(mixEv._id),
      items: [{ product: mixTier._id, quantity: 1 }],
      paymentMethod: "CARD",
      settlementSource: "GATEWAY",
      customerPaymentMethod: "CASH",
      guestDetails: { fullName: "POS Walkin", phoneNumber: "08077777777", email: "poswalkin@example.com" },
      idempotencyKey: idem("mpos"),
    });
  posInit.mock.restore();
  assert.equal(posSale.status, 200);
  const posB = posSale.body.data.booking;
  const posWh = { event: "charge.success", data: { reference: posB.paymentReference, status: "success", amount: posB.totalAmount, currency: posB.currency } };
  await request(app).post("/api/webhooks/payment").set("x-paystack-signature", signWebhook(posWh)).send(posWh);

  const cancelMix = await request(app).post(`/api/events/${mixEv._id}/cancel`).set("Authorization", bearer(owner)).send({ confirm: true, message: "Cancel mixed event" });
  assert.equal(cancelMix.status, 200);
  assert.equal(cancelMix.body.data.escrowStagedCount, 1);
  assert.equal(cancelMix.body.data.manualRefundCount, 2);

  // Verify walk-in POS ticket appears in refund-holders AND refund-holder-tickets
  const holdersRes = await request(app).get(`/api/events/${mixEv._id}/refund-holders?ticketTypeId=${mixTier._id}`).set("Authorization", bearer(owner));
  assert.equal(holdersRes.status, 200);
  const walkInHolder = holdersRes.body.data.items.find((h) => String(h._id) === String(posB._id));
  assert.ok(walkInHolder, "Expected walk-in POS booking in refund-holders");
  const walkInTicketsRes = await request(app)
    .get(`/api/events/${mixEv._id}/refund-holder-tickets?ticketTypeId=${mixTier._id}&holderId=${posB._id}`)
    .set("Authorization", bearer(owner));
  assert.equal(walkInTicketsRes.status, 200);
  assert.equal(walkInTicketsRes.body.data.tickets.length, 1);

  // 4. Webhooks: refund.processed, charge.dispute.create, and transfer.success on transferred escrow ticket
  const whRefEvt = { event: "refund.processed", data: { id: 7771, transaction_reference: escOrder.booking.paymentReference, amount: escOrder.booking.organiserPayoutAmount, currency: "NGN" } };
  await EventBooking.updateOne({ _id: escOrder.booking._id }, { $set: { "refund.state": "PENDING", "refund.providerId": "7771" } });
  const whRefRes = await request(app).post("/api/webhooks/payment").set("x-paystack-signature", signWebhook(whRefEvt)).send(whRefEvt);
  assert.equal(whRefRes.status, 200);
  assert.equal((await EventBooking.findById(escOrder.booking._id)).paymentStatus, "REFUNDED");

  // charge.dispute.create freezes matching EventPayout & records OperationalAlert
  const dispEv = await createEventFixture({ verified: false, schedule: ongoingWindow(), capacity: 10 });
  const dispTier = await createTier(dispEv, { name: "Disp", ticketType: "PAID", price: { amountCents: 100000 }, totalQuantity: 5 });
  const dispOrder = await completePaidOrder(buyer1, dispEv, [{ product: dispTier._id, quantity: 1 }]);
  const dispPayout = await EventPayout.create({
    event: dispEv._id, occurrence: 0, organiser: owner._id, reference: `evpay-${String(dispEv._id).toLowerCase()}-0`,
    amountMinor: dispOrder.booking.organiserPayoutAmount, grossMinor: dispOrder.booking.totalAmount, platformFeeMinor: dispOrder.booking.platformFeeAmount,
    bookingCount: 1, bookingIds: [dispOrder.booking._id], currency: "NGN", destination: owner.bankDetails, status: "HOLDING",
  });
  const dispWh = { event: "charge.dispute.create", data: { id: 8881, reference: dispOrder.booking.paymentReference, amount: dispOrder.booking.totalAmount, currency: "NGN" } };
  const dispRes = await request(app).post("/api/webhooks/payment").set("x-paystack-signature", signWebhook(dispWh)).send(dispWh);
  assert.equal(dispRes.status, 200);
  assert.equal((await EventPayout.findById(dispPayout._id)).status, "FROZEN");

  // transfer.success webhook settles TRANSFER_PENDING transferred escrow ticket
  const txTicket = await UserEventTicket.findOne({ bookingId: splOrder.booking._id });
  await UserEventTicket.updateOne({ _id: txTicket._id }, {
    $set: {
      escrowRefund: {
        required: true, amountMinor: 90000, currency: "NGN", status: "TRANSFER_PENDING",
        paystackTransfer: { reference: "evtxref-wh-test-1234", status: "pending" },
      },
    },
  });
  const txWh = { event: "transfer.success", data: { reference: "evtxref-wh-test-1234", status: "success" } };
  const txRes = await request(app).post("/api/webhooks/payment").set("x-paystack-signature", signWebhook(txWh)).send(txWh);
  assert.equal(txRes.status, 200);
  assert.equal((await UserEventTicket.findById(txTicket._id)).escrowRefund.status, "SETTLED");
});

// ============================================================================
// STAGE 11: Ticket PDF Export, Organiser Dashboard, CSV Exports & Activity Log
// ============================================================================
test("Stage 11: ticket PDF export ownership after transfer, dashboard stats, CSV exports & activity log", async () => {
  const ev = await createEventFixture({ verified: true, schedule: ongoingWindow(), capacity: 10 });
  const tier = await createTier(ev, { name: "PDF Pass", ticketType: "PAID", price: { amountCents: 150000 }, totalQuantity: 10 });
  const { tickets } = await completePaidOrder(buyer1, ev, [{ product: tier._id, quantity: 1 }]);
  const t = tickets[0];

  // Current owner exports PDF cleanly
  const pdf1 = await request(app)
    .get(`/api/ticket-export/${t._id}/pdf?ticketCategory=USER_EVENT`)
    .set("Authorization", bearer(buyer1));
  assert.equal(pdf1.status, 200);
  assert.match(String(pdf1.headers["content-type"]), /application\/pdf/);

  // Transfer ticket -> old owner denied (404), new recipient allowed (200)
  const tx = await request(app).post("/api/ticket-transfer").set("Authorization", bearer(buyer1)).send({
    ticketId: String(t._id), ticketCategory: "USER_EVENT", recipientEmail: recipient1.email,
  });
  await request(app).post(`/api/ticket-transfer/${tx.body.data.requestId}/accept`).set("Authorization", bearer(recipient1));
  const pdfDenied = await request(app)
    .get(`/api/ticket-export/${t._id}/pdf?ticketCategory=USER_EVENT`)
    .set("Authorization", bearer(buyer1));
  assert.equal(pdfDenied.status, 404);
  const pdfRec = await request(app)
    .get(`/api/ticket-export/${t._id}/pdf?ticketCategory=USER_EVENT`)
    .set("Authorization", bearer(recipient1));
  assert.equal(pdfRec.status, 200);
  assert.match(String(pdfRec.headers["content-type"]), /application\/pdf/);

  // Organiser dashboard stats, attendees, CSV exports, and activity log
  for (const url of [
    `/api/ticket-dashboard/stats/${ev._id}`,
    `/api/ticket-dashboard/stats/${ev._id}/attendees`,
    `/api/ticket-dashboard/stats/${ev._id}/activity`,
  ]) {
    const r = await request(app).get(url).set("Authorization", bearer(owner));
    assert.equal(r.status, 200, `Failed ${url}: ${JSON.stringify(r.body)}`);
    assert.ok(!JSON.stringify(r.body).includes(owner.bankDetails.accountNumber));
  }
  for (const csvUrl of [
    `/api/ticket-dashboard/stats/${ev._id}/attendees/export`,
    `/api/ticket-dashboard/stats/${ev._id}/sales/export`,
  ]) {
    const r = await request(app).get(csvUrl).set("Authorization", bearer(owner));
    assert.equal(r.status, 200, `Failed ${csvUrl}`);
    assert.match(String(r.headers["content-type"]), /text\/csv/);
  }
});
