process.env.NODE_ENV = "test";

const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const User = require("../models/client/user.schema");
const Event = require("../models/client/event.schema");
const EventCenter = require("../models/client/eventCenter.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const ReferralEarning = require("../models/client/referralEarning.schema");
const ReferralPayout = require("../models/client/referralPayout.schema");
const Policy = require("../models/management/referralPolicy.schema");
const PlatformFees = require("../models/management/platformFees.schema");
const financialLedgerService = require("../services/management/financialLedger.service");

const { resolvePolicy } = require("../utils/referralPolicy");
const { getEntryEligibility } = require("../services/referralPolicy.service");
const { codeForUser } = require("../utils/referralCode");
const {
  ensureUserReferralCode,
  applyReferralCode,
  processReferralCommission,
  getReferralStats,
  requestReferralPayout,
  roundDownToWholeUnitMinor,
  calculateAffiliateRewardMinor,
} = require("../services/referral.service");
const {
  createDirectReferralPayout,
  settleOrRejectReferralPayout,
} = require("../controllers/management/referrals.controller");

afterEach(() => mock.restoreAll());

// ── Test helpers ────────────────────────────────────────────────────────────

function makeGlobalPolicy(overrides = {}) {
  return {
    _id: new mongoose.Types.ObjectId(),
    key: "GLOBAL",
    scope: "GLOBAL",
    version: 1,
    revisions: [
      {
        version: 1,
        effectiveAt: new Date("2025-01-01T00:00:00.000Z"),
        name: "Global defaults",
        commissionPercentage: 10,
        duration: { value: 90, unit: "DAYS" },
        entryWindow: { value: 14, unit: "DAYS" },
        minPayoutMinor: 500000, // ₦5,000
        status: "ACTIVE",
        startedAt: null,
        userIds: [],
        priority: 0,
        reason: "Baseline",
        ...overrides,
      },
    ],
  };
}

function stubPolicies(policies) {
  const globalDoc = policies.find((p) => p.key === "GLOBAL") || makeGlobalPolicy();
  mock.method(Policy, "findOne", (filter) => ({
    lean: async () => (filter?.key === "GLOBAL" ? globalDoc : policies.find((p) => p.key === filter?.key) || null),
  }));
  mock.method(Policy, "find", () => ({
    lean: async () => policies,
  }));
}

function makeRes() {
  const out = { statusCode: 200, body: null };
  out.res = {
    status(code) {
      out.statusCode = code;
      return this;
    },
    json(payload) {
      out.body = payload;
      return this;
    },
  };
  return out;
}

function stubLedgerNoop() {
  mock.method(financialLedgerService, "recordReferralVestLedger", async () => null);
  mock.method(financialLedgerService, "recordReferralReversalLedger", async () => null);
}

function makeTicketFixture(overrides = {}) {
  const referrerId = new mongoose.Types.ObjectId();
  const organiserId = new mongoose.Types.ObjectId();
  const eventId = new mongoose.Types.ObjectId();
  const bookingId = new mongoose.Types.ObjectId();
  const referredAt = new Date("2026-06-01T12:00:00.000Z");
  const bookingCreatedAt = new Date("2026-06-10T12:00:00.000Z");

  return {
    referrerId,
    organiserId,
    eventId,
    bookingId,
    referredAt,
    bookingCreatedAt,
    event: {
      _id: eventId,
      createdBy: organiserId,
      status: "COMPLETED",
      occurrence: 0,
      schedule: {
        from: new Date("2026-06-15T10:00:00.000Z"),
        to: new Date("2026-06-15T18:00:00.000Z"),
      },
      ...(overrides.event || {}),
    },
    booking: {
      _id: bookingId,
      eventId,
      occurrence: 0,
      paymentStatus: "COMPLETED",
      status: "ACTIVE",
      saleChannel: "ONLINE",
      settlementSource: "GATEWAY",
      paymentMethod: "CARD",
      subtotalAmount: 10000000, // ₦100,000 in kobo
      platformFeeAmount: 1500000, // ₦15,000 in kobo
      currency: "NGN",
      paymentReference: "PSK_TEST_REF",
      createdAt: bookingCreatedAt,
      referralQualifiedAt: bookingCreatedAt,
      ...(overrides.booking || {}),
    },
    organiser: {
      _id: organiserId,
      firstName: "Host",
      surname: "User",
      referredBy: referrerId,
      referredAt,
      createdAt: new Date("2026-06-01T10:00:00.000Z"),
      ...(overrides.organiser || {}),
    },
    referrer: {
      _id: referrerId,
      isActive: true,
      ...(overrides.referrer || {}),
    },
  };
}

function stubTicketFixture(fixture, initialEarning = null) {
  let stored = initialEarning;
  mock.method(EventBooking, "findById", () => ({ lean: async () => fixture.booking }));
  mock.method(Event, "findById", () => ({ select: () => ({ lean: async () => fixture.event }) }));
  mock.method(User, "findById", (id) => ({
    select: () => ({
      lean: async () =>
        String(id) === String(fixture.organiserId)
          ? fixture.organiser
          : String(id) === String(fixture.referrerId)
            ? fixture.referrer
            : null,
    }),
  }));
  mock.method(ReferralEarning, "findOne", async () => stored);
  mock.method(ReferralEarning, "create", async (values) => {
    stored = { _id: new mongoose.Types.ObjectId(), ...values };
    return stored;
  });
  mock.method(ReferralEarning, "findOneAndUpdate", async (_filter, update) => {
    if (!stored || stored.status !== "PENDING") return null;
    stored = { ...stored, ...update.$set };
    return stored;
  });
  mock.method(ReferralEarning, "updateOne", async (_filter, update) => {
    if (stored) stored = { ...stored, ...update.$set };
    return { modifiedCount: 1 };
  });
  return () => stored;
}

// ── GROUP A — Code Attribution & Entry Window Guards ────────────────────────

test("A1: applyReferralCode links valid code with whitespace/case normalization", async () => {
  const userId = new mongoose.Types.ObjectId();
  const referrerId = new mongoose.Types.ObjectId();
  const now = new Date();
  stubPolicies([makeGlobalPolicy({ entryWindow: { value: 14, unit: "DAYS" } })]);

  mock.method(User, "findById", async () => ({
    _id: userId,
    referralCode: "MNBSELF1",
    referredBy: null,
    createdAt: new Date(now.getTime() - 2 * 86400000),
  }));
  mock.method(User, "findOne", async (filter) => {
    assert.equal(filter.referralCode, "MNBPARTNER");
    assert.deepEqual(filter.isActive, { $ne: false });
    return { _id: referrerId, firstName: "Amina", surname: "Bello", referralCode: "MNBPARTNER", referredBy: null };
  });
  let linkedSet = null;
  mock.method(User, "findOneAndUpdate", async (filter, update) => {
    assert.equal(String(filter._id), String(userId));
    assert.deepEqual(filter.$or, [{ referredBy: null }, { referredBy: { $exists: false } }]);
    linkedSet = update.$set;
    return { _id: userId, ...update.$set };
  });

  const out = await applyReferralCode(userId, "  mnbpartner  ");
  assert.equal(out.success, true);
  assert.equal(out.referrerCode, "MNBPARTNER");
  assert.equal(String(linkedSet.referredBy), String(referrerId));
  assert.ok(linkedSet.referredAt instanceof Date);
});

test("A2: applyReferralCode blocks self-referral by matching code and by matching _id", async () => {
  const userId = new mongoose.Types.ObjectId();
  stubPolicies([makeGlobalPolicy()]);

  mock.method(User, "findById", async () => ({
    _id: userId,
    referralCode: "MNBOWN01",
    referredBy: null,
    createdAt: new Date(),
  }));

  await assert.rejects(() => applyReferralCode(userId, "mnbown01"), /own referral code/i);

  mock.method(User, "findOne", async () => ({
    _id: userId,
    referralCode: "MNBALT01",
    referredBy: null,
  }));
  await assert.rejects(() => applyReferralCode(userId, "MNBALT01"), /own referral code/i);
});

test("A3: applyReferralCode blocks 2-account circular mutual referral rings (A -> B -> A)", async () => {
  const userA = new mongoose.Types.ObjectId();
  const userB = new mongoose.Types.ObjectId();
  stubPolicies([makeGlobalPolicy()]);

  mock.method(User, "findById", async () => ({
    _id: userA,
    referralCode: "MNBAAAA1",
    referredBy: null,
    createdAt: new Date(),
  }));
  mock.method(User, "findOne", async () => ({
    _id: userB,
    firstName: "B",
    surname: "User",
    referralCode: "MNBBBBB1",
    referredBy: userA, // A already referred B
  }));

  await assert.rejects(
    () => applyReferralCode(userA, "MNBBBBB1"),
    /someone you referred/i,
  );
});

test("A4: applyReferralCode blocks already-referred, expired DAYS/WEEKS, signup-only (0d), inactive, unknown, and blank codes", async () => {
  const userId = new mongoose.Types.ObjectId();
  const now = new Date();

  // Blank/invalid input
  await assert.rejects(() => applyReferralCode(userId, ""), /required/i);
  await assert.rejects(() => applyReferralCode(userId, "   "), /required/i);

  // Already referred
  stubPolicies([makeGlobalPolicy()]);
  mock.method(User, "findById", async () => ({
    _id: userId,
    referredBy: new mongoose.Types.ObjectId(),
    createdAt: now,
  }));
  await assert.rejects(() => applyReferralCode(userId, "MNBVALID"), /already linked/i);

  // Expired DAYS window (created 15 days ago, window = 14 DAYS)
  mock.restoreAll();
  stubPolicies([makeGlobalPolicy({ entryWindow: { value: 14, unit: "DAYS" } })]);
  mock.method(User, "findById", async () => ({
    _id: userId,
    referredBy: null,
    createdAt: new Date(now.getTime() - 15 * 86400000),
  }));
  await assert.rejects(() => applyReferralCode(userId, "MNBVALID"), /window has expired/i);

  // Expired WEEKS window (created 15 days ago, window = 2 WEEKS)
  mock.restoreAll();
  stubPolicies([makeGlobalPolicy({ entryWindow: { value: 2, unit: "WEEKS" } })]);
  const weekElig = await getEntryEligibility({
    _id: userId,
    referredBy: null,
    createdAt: new Date(now.getTime() - 15 * 86400000),
  });
  assert.equal(weekElig.canApply, false);

  // Signup-only (entryWindow = 0 DAYS)
  mock.restoreAll();
  stubPolicies([makeGlobalPolicy({ entryWindow: { value: 0, unit: "DAYS" } })]);
  const signupOnlyElig = await getEntryEligibility({
    _id: userId,
    referredBy: null,
    createdAt: new Date(now.getTime() - 1000),
  });
  assert.equal(signupOnlyElig.canApply, false);

  // Inactive / unknown code
  mock.restoreAll();
  stubPolicies([makeGlobalPolicy({ entryWindow: { value: 14, unit: "DAYS" } })]);
  mock.method(User, "findById", async () => ({
    _id: userId,
    referralCode: "MNBSELF1",
    referredBy: null,
    createdAt: now,
  }));
  mock.method(User, "findOne", async () => null); // deactivated or nonexistent
  await assert.rejects(() => applyReferralCode(userId, "MNBDEAD1"), /Invalid referral code/i);
});

// ── GROUP B — Ineligible Bookings & Anti-Fraud Blocks ───────────────────────

test("B1: unreferred, self-referred, inactive referrer, and pre-attribution bookings earn 0", async () => {
  stubPolicies([makeGlobalPolicy()]);
  stubLedgerNoop();

  // Unreferred organiser
  let fx = makeTicketFixture({ organiser: { referredBy: null } });
  stubTicketFixture(fx);
  assert.equal(await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId: fx.bookingId, notify: false }), null);

  // Corrupted self-referral
  mock.restoreAll(); stubPolicies([makeGlobalPolicy()]); stubLedgerNoop();
  fx = makeTicketFixture();
  fx.organiser.referredBy = fx.organiserId;
  stubTicketFixture(fx);
  assert.equal(await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId: fx.bookingId, notify: false }), null);

  // Inactive referrer
  mock.restoreAll(); stubPolicies([makeGlobalPolicy()]); stubLedgerNoop();
  fx = makeTicketFixture({ referrer: { isActive: false } });
  stubTicketFixture(fx);
  assert.equal(await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId: fx.bookingId, notify: false }), null);

  // Pre-attribution booking (created 1 second before referredAt)
  mock.restoreAll(); stubPolicies([makeGlobalPolicy()]); stubLedgerNoop();
  fx = makeTicketFixture({
    organiser: { referredAt: new Date("2026-06-10T12:00:01.000Z") },
    booking: { createdAt: new Date("2026-06-10T12:00:00.000Z") },
  });
  stubTicketFixture(fx);
  assert.equal(await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId: fx.bookingId, notify: false }), null);
});

test("B2: earning window boundaries across DAYS, WEEKS, MONTHS and re-started startedAt", async () => {
  stubLedgerNoop();
  const referredAt = new Date("2026-01-15T12:00:00.000Z");

  // Exact expiry passes, +1ms fails (DAYS)
  stubPolicies([makeGlobalPolicy({ duration: { value: 30, unit: "DAYS" } })]);
  let fx = makeTicketFixture({
    organiser: { referredAt },
    booking: {
      createdAt: new Date("2026-01-20T12:00:00.000Z"),
      referralQualifiedAt: new Date("2026-02-14T12:00:00.000Z"), // exactly +30 days
    },
  });
  stubTicketFixture(fx);
  assert.ok(await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId: fx.bookingId, notify: false }));

  mock.restoreAll(); stubLedgerNoop();
  stubPolicies([makeGlobalPolicy({ duration: { value: 30, unit: "DAYS" } })]);
  fx = makeTicketFixture({
    organiser: { referredAt },
    booking: {
      createdAt: new Date("2026-01-20T12:00:00.000Z"),
      referralQualifiedAt: new Date("2026-02-14T12:00:00.001Z"), // +1ms past expiry
    },
  });
  stubTicketFixture(fx);
  assert.equal(await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId: fx.bookingId, notify: false }), null);

  // WEEKS (+1ms past 2 weeks fails)
  mock.restoreAll(); stubLedgerNoop();
  stubPolicies([makeGlobalPolicy({ duration: { value: 2, unit: "WEEKS" } })]);
  fx = makeTicketFixture({
    organiser: { referredAt },
    booking: {
      createdAt: new Date("2026-01-20T12:00:00.000Z"),
      referralQualifiedAt: new Date("2026-01-29T12:00:00.001Z"),
    },
  });
  stubTicketFixture(fx);
  assert.equal(await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId: fx.bookingId, notify: false }), null);

  // MONTHS (Jan 31 + 1 month clamps to Feb 28 in non-leap year 2026)
  mock.restoreAll(); stubLedgerNoop();
  stubPolicies([makeGlobalPolicy({ duration: { value: 1, unit: "MONTHS" } })]);
  fx = makeTicketFixture({
    organiser: { referredAt: new Date("2026-01-31T12:00:00.000Z") },
    booking: {
      createdAt: new Date("2026-02-01T12:00:00.000Z"),
      referralQualifiedAt: new Date("2026-02-28T12:00:00.001Z"),
    },
  });
  stubTicketFixture(fx);
  assert.equal(await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId: fx.bookingId, notify: false }), null);

  // Restarted policy startedAt after qualifiedAt blocks earlier sale
  mock.restoreAll(); stubLedgerNoop();
  stubPolicies([makeGlobalPolicy({ startedAt: new Date("2026-06-20T00:00:00.000Z") })]);
  fx = makeTicketFixture({
    organiser: { referredAt: new Date("2026-06-01T00:00:00.000Z") },
    booking: {
      createdAt: new Date("2026-06-10T00:00:00.000Z"),
      referralQualifiedAt: new Date("2026-06-10T00:00:00.000Z"),
    },
  });
  stubTicketFixture(fx);
  assert.equal(await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId: fx.bookingId, notify: false }), null);
});

test("B3: PAUSED/ENDED circuit breakers (global, group, user) and 0% / sub-₦1 rewards earn 0", async () => {
  stubLedgerNoop();
  const baseFx = makeTicketFixture();

  const cases = [
    // Global PAUSED blocks even when GROUP & USER are ACTIVE
    [
      makeGlobalPolicy({ status: "PAUSED" }),
      {
        key: "GROUP:vip",
        scope: "GROUP",
        version: 1,
        revisions: [{ version: 1, effectiveAt: new Date("2025-01-01"), userIds: [baseFx.referrerId], priority: 50, commissionPercentage: 25, status: "ACTIVE" }],
      },
      {
        key: `USER:${baseFx.referrerId}`,
        scope: "USER",
        targetUser: baseFx.referrerId,
        version: 1,
        revisions: [{ version: 1, effectiveAt: new Date("2025-01-01"), userIds: [], priority: 0, commissionPercentage: 30, status: "ACTIVE" }],
      },
    ],
    // Global ENDED blocks everything
    [makeGlobalPolicy({ status: "ENDED" })],
    // Group PAUSED blocks active Global
    [
      makeGlobalPolicy({ status: "ACTIVE" }),
      {
        key: "GROUP:paused",
        scope: "GROUP",
        version: 1,
        revisions: [{ version: 1, effectiveAt: new Date("2025-01-01"), userIds: [baseFx.referrerId], priority: 10, commissionPercentage: 10, status: "PAUSED" }],
      },
    ],
    // Individual ENDED blocks active Global
    [
      makeGlobalPolicy({ status: "ACTIVE" }),
      {
        key: `USER:${baseFx.referrerId}`,
        scope: "USER",
        targetUser: baseFx.referrerId,
        version: 1,
        revisions: [{ version: 1, effectiveAt: new Date("2025-01-01"), userIds: [], priority: 0, commissionPercentage: 10, status: "ENDED" }],
      },
    ],
    // 0% commission rate
    [makeGlobalPolicy({ status: "ACTIVE", commissionPercentage: 0 })],
  ];

  for (const policySet of cases) {
    mock.restoreAll();
    stubPolicies(policySet);
    stubLedgerNoop();
    stubTicketFixture(baseFx);
    assert.equal(await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId: baseFx.bookingId, notify: false }), null);
  }

  // Sub-₦1 commission after floor rounding (₦9.90 fee * 10% = 99 kobo -> 0)
  mock.restoreAll();
  stubPolicies([makeGlobalPolicy({ status: "ACTIVE", commissionPercentage: 10 })]);
  stubLedgerNoop();
  const tinyFx = makeTicketFixture({ booking: { subtotalAmount: 6600, platformFeeAmount: 990 } });
  stubTicketFixture(tinyFx);
  assert.equal(await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId: tinyFx.bookingId, notify: false }), null);
});

test("B4: non-NGN, unpaid, failed, PENDING_REVIEW, offline MANUAL/COMP/FREE/CASH/POS, 0 fee, missing ref, and in-flight refunds earn 0", async () => {
  const ineligibleTicketBookings = [
    { currency: "USD" },
    { currency: "GHS" },
    { paymentStatus: "PENDING" },
    { paymentStatus: "FAILED" },
    { saleChannel: "MANUAL" },
    { saleChannel: "COMP" },
    { settlementSource: "FREE" },
    { paymentMethod: "FREE" },
    { paymentMethod: "CASH" },
    { paymentMethod: "POS" },
    { platformFeeAmount: 0 },
    { paymentReference: "", paystackReference: "" },
    { refund: { state: "PENDING_APPROVAL" } },
    { refund: { state: "QUEUED" } },
    { refund: { state: "SUBMITTING" } },
    { refund: { state: "PENDING" } },
    { refund: { state: "NEEDS_ATTENTION" } },
  ];

  for (const bookingPatch of ineligibleTicketBookings) {
    mock.restoreAll();
    stubPolicies([makeGlobalPolicy()]);
    stubLedgerNoop();
    const fx = makeTicketFixture({ booking: bookingPatch });
    stubTicketFixture(fx);
    assert.equal(
      await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId: fx.bookingId, notify: false }),
      null,
      `Expected null for ticket patch: ${JSON.stringify(bookingPatch)}`,
    );
  }

  // Existing PENDING earning does NOT vest while booking has an in-flight refund
  mock.restoreAll();
  stubPolicies([makeGlobalPolicy()]);
  stubLedgerNoop();
  const inflightFx = makeTicketFixture({ booking: { refund: { state: "QUEUED" } } });
  const existingPending = { _id: new mongoose.Types.ObjectId(), status: "PENDING", commissionAmount: 1500 };
  const getStored = stubTicketFixture(inflightFx, existingPending);
  const res = await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId: inflightFx.bookingId, notify: false });
  assert.equal(res.status, "PENDING");
  assert.equal(getStored().status, "PENDING");

  // Unaccepted REVIEW-mode venue booking earns 0 until CONFIRMED
  mock.restoreAll();
  stubPolicies([makeGlobalPolicy()]);
  stubLedgerNoop();
  const referrerId = new mongoose.Types.ObjectId();
  const organiserId = new mongoose.Types.ObjectId();
  const venueId = new mongoose.Types.ObjectId();
  const venueBookingId = new mongoose.Types.ObjectId();
  const venueBooking = {
    _id: venueBookingId,
    eventCenter: venueId,
    bookingMode: "REVIEW",
    status: "PENDING_REVIEW",
    paymentStatus: "COMPLETED",
    saleChannel: "ONLINE",
    settlementSource: "GATEWAY",
    subtotalPrice: { amount: 100000, currency: "NGN" },
    totalPrice: { amount: 100000, currency: "NGN" },
    platformFeeAmount: 15000,
    paymentReference: "PSK_VEN_REV",
    createdAt: new Date("2026-06-10T10:00:00.000Z"),
  };
  mock.method(EventCenterBooking, "findById", () => ({ lean: async () => venueBooking }));
  mock.method(EventCenter, "findById", () => ({ select: () => ({ lean: async () => ({ _id: venueId, createdBy: organiserId }) }) }));
  mock.method(User, "findById", (id) => ({
    select: () => ({
      lean: async () =>
        String(id) === String(organiserId)
          ? { _id: organiserId, referredBy: referrerId, referredAt: new Date("2026-06-01T00:00:00.000Z"), createdAt: new Date("2026-06-01T00:00:00.000Z") }
          : { _id: referrerId, isActive: true },
    }),
  }));
  mock.method(ReferralEarning, "findOne", async () => null);
  assert.equal(await processReferralCommission({ sourceType: "EVENT_CENTER_BOOKING", bookingId: venueBookingId, notify: false }), null);
});

// ── GROUP C — Event & Venue Cancellations + Recurring Occurrence Isolation ──

test("C1: cancelled event blocks new rewards, flips PENDING & COMPLETED on same occurrence to REFUNDED, and preserves earlier completed occurrence", async () => {
  stubPolicies([makeGlobalPolicy()]);
  stubLedgerNoop();

  // 1. New booking on cancelled event (even while SPLIT EventBooking.status is ACTIVE) -> null
  let fx = makeTicketFixture({
    event: { status: "CANCELLED", occurrence: 0 },
    booking: { status: "ACTIVE", occurrence: 0 },
  });
  stubTicketFixture(fx);
  assert.equal(await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId: fx.bookingId, notify: false }), null);

  // 2. Existing PENDING earning on cancelled occurrence -> REFUNDED
  mock.restoreAll(); stubPolicies([makeGlobalPolicy()]); stubLedgerNoop();
  fx = makeTicketFixture({
    event: { status: "CANCELLED", occurrence: 0 },
    booking: { status: "ACTIVE", occurrence: 0 },
  });
  stubTicketFixture(fx, { _id: new mongoose.Types.ObjectId(), status: "PENDING", commissionAmount: 1500 });
  const revPending = await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId: fx.bookingId, notify: false });
  assert.equal(revPending.status, "REFUNDED");
  assert.equal(revPending.notes, "Source event cancelled");

  // 3. Existing COMPLETED earning on cancelled occurrence -> REFUNDED + calls reversal ledger
  mock.restoreAll(); stubPolicies([makeGlobalPolicy()]);
  let reversalCalled = false;
  mock.method(financialLedgerService, "recordReferralReversalLedger", async () => {
    reversalCalled = true;
  });
  fx = makeTicketFixture({
    event: { status: "CANCELLED", occurrence: 0 },
    booking: { status: "ACTIVE", occurrence: 0 },
  });
  stubTicketFixture(fx, { _id: new mongoose.Types.ObjectId(), status: "COMPLETED", commissionAmount: 1500 });
  const revCompleted = await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId: fx.bookingId, notify: false });
  assert.equal(revCompleted.status, "REFUNDED");
  assert.equal(reversalCalled, true);

  // 4. Recurring event cancelled on occurrence 1 PRESERVES COMPLETED earning from occurrence 0
  mock.restoreAll(); stubPolicies([makeGlobalPolicy()]); stubLedgerNoop();
  fx = makeTicketFixture({
    event: { status: "CANCELLED", occurrence: 1 },
    booking: { status: "ACTIVE", occurrence: 0 },
  });
  stubTicketFixture(fx, { _id: new mongoose.Types.ObjectId(), status: "COMPLETED", commissionAmount: 1500 });
  const preserved = await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId: fx.bookingId, notify: false });
  assert.equal(preserved.status, "COMPLETED");
});

// ── GROUP D — 3-Tier Policy Precedence & Forward-Only Revision Immutability ─

test("D1: multi-group priority, partial overrides, and forward-only time-travel policy resolution", () => {
  const userId = new mongoose.Types.ObjectId();
  const t0 = new Date("2026-01-01T00:00:00.000Z");
  const t1 = new Date("2026-02-01T00:00:00.000Z"); // booking qualified at 10%
  const t2 = new Date("2026-03-01T00:00:00.000Z"); // global rate raised to 25%

  const globalPolicy = {
    key: "GLOBAL",
    scope: "GLOBAL",
    version: 2,
    revisions: [
      {
        version: 1,
        effectiveAt: t0,
        commissionPercentage: 10,
        duration: { value: 90, unit: "DAYS" },
        entryWindow: { value: 14, unit: "DAYS" },
        minPayoutMinor: 500000,
        status: "ACTIVE",
        userIds: [],
        priority: 0,
      },
      {
        version: 2,
        effectiveAt: t2,
        commissionPercentage: 25,
        duration: { value: 180, unit: "DAYS" },
        entryWindow: { value: 30, unit: "DAYS" },
        minPayoutMinor: 1000000,
        status: "ACTIVE",
        userIds: [],
        priority: 0,
      },
    ],
  };

  const groupLow = {
    key: "GROUP:a_low",
    scope: "GROUP",
    version: 1,
    revisions: [
      { version: 1, effectiveAt: t0, userIds: [userId], priority: 10, commissionPercentage: 12, duration: { value: 3, unit: "MONTHS" }, status: "INHERIT" },
    ],
  };
  const groupHigh = {
    key: "GROUP:b_high",
    scope: "GROUP",
    version: 1,
    revisions: [
      { version: 1, effectiveAt: t0, userIds: [userId], priority: 50, commissionPercentage: null, duration: { value: 6, unit: "MONTHS" }, status: "INHERIT" },
    ],
  };
  const individual = {
    key: `USER:${userId}`,
    scope: "USER",
    targetUser: userId,
    version: 1,
    revisions: [
      { version: 1, effectiveAt: t0, userIds: [], priority: 0, commissionPercentage: 20, duration: null, status: "INHERIT" },
    ],
  };

  // Time-travel at t1 sees global v1 minPayout/entryWindow, groupHigh duration, individual rate
  const atT1 = resolvePolicy([globalPolicy, groupLow, groupHigh, individual], userId, t1);
  assert.equal(atT1.commissionPercentage, 20);
  assert.deepEqual(atT1.duration, { value: 6, unit: "MONTHS" });
  assert.deepEqual(atT1.entryWindow, { value: 14, unit: "DAYS" });
  assert.equal(atT1.minPayoutMinor, 500000);

  // Forward-only proof without individual override: booking qualified at t1 gets 10%, booking at t2 gets 25%
  assert.equal(resolvePolicy([globalPolicy], userId, t1).commissionPercentage, 10);
  assert.equal(resolvePolicy([globalPolicy], userId, new Date("2026-04-01T00:00:00.000Z")).commissionPercentage, 25);

  // Equal-priority tie-break uses later effectiveAt, then key lexicographically
  const g1 = {
    key: "GROUP:001",
    scope: "GROUP",
    version: 1,
    revisions: [{ version: 1, effectiveAt: t0, userIds: [userId], priority: 20, commissionPercentage: 11, status: "INHERIT" }],
  };
  const g2 = {
    key: "GROUP:002",
    scope: "GROUP",
    version: 1,
    revisions: [{ version: 1, effectiveAt: t0, userIds: [userId], priority: 20, commissionPercentage: 14, status: "INHERIT" }],
  };
  assert.equal(resolvePolicy([globalPolicy, g2, g1], userId, t1).commissionPercentage, 14);
});

// ── GROUP E — Downward 100-Kobo Rounding & Webhook Idempotency ──────────────

test("E1: downward 100-kobo rounding handles exact, fractional, decimal%, and sub-₦1; duplicate 11000 race returns existing", async () => {
  assert.equal(roundDownToWholeUnitMinor(150000), 150000); // ₦1,500.00
  assert.equal(roundDownToWholeUnitMinor(150099), 150000); // ₦1,500.99 -> ₦1,500.00
  assert.equal(roundDownToWholeUnitMinor(99), 0); // ₦0.99 -> ₦0.00
  assert.equal(calculateAffiliateRewardMinor(125990, 12.5), 15700); // 1259.90 * 12.5% = 157.4875 -> ₦157.00
  assert.equal(calculateAffiliateRewardMinor(790, 12.5), 0); // 7.90 * 12.5% = 0.9875 -> ₦0.00

  // Duplicate Mongo 11000 error gracefully returns existing earning
  const fx = makeTicketFixture();
  const existingDoc = { _id: new mongoose.Types.ObjectId(), status: "COMPLETED", commissionAmount: 1500 };
  stubPolicies([makeGlobalPolicy()]);
  stubLedgerNoop();
  mock.method(EventBooking, "findById", () => ({ lean: async () => fx.booking }));
  mock.method(Event, "findById", () => ({ select: () => ({ lean: async () => fx.event }) }));
  mock.method(User, "findById", (id) => ({
    select: () => ({
      lean: async () =>
        String(id) === String(fx.organiserId) ? fx.organiser : fx.referrer,
    }),
  }));
  let findCount = 0;
  mock.method(ReferralEarning, "findOne", async () => (++findCount === 1 ? null : existingDoc));
  mock.method(ReferralEarning, "create", async () => {
    const err = new Error("duplicate key");
    err.code = 11000;
    throw err;
  });
  const recovered = await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId: fx.bookingId, notify: false });
  assert.equal(String(recovered._id), String(existingDoc._id));
});

// ── GROUP F — Clawback Debt Offset, Payout Request & Admin Settlement Guards ─

test("F1: PENDING excluded from balance; post-payout refund creates clawbackDebt absorbed before new withdrawals", async () => {
  const userId = new mongoose.Types.ObjectId().toString();
  stubPolicies([makeGlobalPolicy({ minPayoutMinor: 500000 })]);

  const bank = { bankName: "GTBank", bankCode: "058", accountName: "Amina Bello", accountNumber: "0123456789" };
  let completedTotal = 3000; // paid out 5000 previously -> clawbackDebt = 2000
  const paidOutTotal = 5000;
  const pendingTotal = 4000;

  mock.method(User, "findById", () => ({
    _id: userId,
    referralCode: "MNBCLAWX",
    referredBy: null,
    referralBankDetails: bank,
    select: () => ({ lean: async () => ({ _id: userId, isActive: true, referralCode: "MNBCLAWX", referralBankDetails: bank }) }),
  }));
  mock.method(User, "findOneAndUpdate", () => ({ select: () => ({ lean: async () => ({ referralCode: "MNBCLAWX" }) }) }));
  mock.method(User, "find", () => ({ select: () => ({ sort: () => ({ lean: async () => [] }) }) }));
  mock.method(ReferralEarning, "aggregate", async (pipeline) => {
    const groupStage = pipeline.find((s) => s.$group);
    if (groupStage?.$group?._id === "$referredUser") return [];
    return [{ _id: null, totalEarned: completedTotal, ticketEarnings: completedTotal, venueEarnings: 0, pendingEarnings: pendingTotal, totalTransactions: 1 }];
  });
  mock.method(ReferralEarning, "find", () => {
    const chain = { populate: () => chain, sort: () => ({ limit: () => ({ lean: async () => [] }) }) };
    return chain;
  });
  mock.method(ReferralPayout, "aggregate", async () => [{ _id: null, paidOut: paidOutTotal, requestedAmount: 0, reserved: paidOutTotal }]);
  mock.method(ReferralPayout, "find", () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) }));
  mock.method(ReferralPayout, "exists", async () => null);
  mock.method(ReferralPayout, "create", async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc }));

  // With 3000 completed, 5000 paid, 4000 pending -> available = 0, clawbackDebt = 2000
  let stats = await getReferralStats(userId);
  assert.equal(stats.stats.availableBalance, 0);
  assert.equal(stats.stats.pendingEarnings, 4000);
  assert.equal(stats.stats.clawbackDebt, 2000);

  await assert.rejects(() => requestReferralPayout(userId, { amount: 5000 }), (err) => err.statusCode === 409);

  // New earning of 5000 vests -> total = 8000 -> 2000 offsets debt, available = 3000 (< 5000 min payout!)
  completedTotal = 8000;
  stats = await getReferralStats(userId);
  assert.equal(stats.stats.clawbackDebt, 0);
  assert.equal(stats.stats.availableBalance, 3000);
  await assert.rejects(() => requestReferralPayout(userId, { amount: 3000 }), (err) => err.statusCode === 400 && /NGN 5,000/i.test(err.message));

  // Additional 2000 vests -> total = 10000 -> available = 5000 -> withdrawal succeeds
  completedTotal = 10000;
  const payout = await requestReferralPayout(userId, { amount: 5000 });
  assert.equal(payout.amountMinor, 500000);
});

test("F2: requestReferralPayout rejects inactive referrer (403) and organiser-only bankDetails (400)", async () => {
  const userId = new mongoose.Types.ObjectId().toString();
  stubPolicies([makeGlobalPolicy({ minPayoutMinor: 500000 })]);

  // Inactive account
  mock.method(User, "findById", () => ({ select: () => ({ lean: async () => ({ _id: userId, isActive: false }) }) }));
  await assert.rejects(() => requestReferralPayout(userId, { amount: 5000 }), (err) => err.statusCode === 403);

  // Has organiser bankDetails only, no referralBankDetails
  mock.restoreAll();
  stubPolicies([makeGlobalPolicy({ minPayoutMinor: 500000 })]);
  mock.method(User, "findById", () => ({
    select: () => ({
      lean: async () => ({
        _id: userId,
        isActive: true,
        bankDetails: { bankName: "Access", bankCode: "044", accountNumber: "0987654321" },
        referralBankDetails: null,
      }),
    }),
  }));
  await assert.rejects(() => requestReferralPayout(userId, { amount: 5000 }), (err) => err.statusCode === 400);
});

test("F3: admin INITIATE_TRANSFER rejects < NGN 100 (400) and post-request refund balance drop (409)", async () => {
  const referrerId = new mongoose.Types.ObjectId();
  const staffCtx = { _id: new mongoose.Types.ObjectId(), roles: ["finance_manager"] };

  // < ₦100 blocked in INITIATE_TRANSFER
  const tinyPayout = {
    _id: new mongoose.Types.ObjectId(),
    referrer: referrerId,
    amount: 50,
    amountMinor: 5000,
    status: "REQUESTED",
    paystackTransfer: {},
  };
  mock.method(ReferralPayout, "findById", () => ({ select: async () => tinyPayout }));
  mock.method(ReferralEarning, "aggregate", async () => [{ _id: null, total: 5000 }]);
  mock.method(ReferralPayout, "aggregate", async () => [{ _id: null, total: 0 }]);

  let out = makeRes();
  await settleOrRejectReferralPayout(
    { params: { payoutId: String(tinyPayout._id) }, body: { action: "INITIATE_TRANSFER" }, user: { id: String(staffCtx._id) }, managementStaff: staffCtx },
    out.res,
    () => {},
  );
  assert.equal(out.statusCode, 400);
  assert.match(out.body.message, /minimum of NGN 100/i);

  // Post-request refund reduces live balance below requested payout -> 409
  mock.restoreAll();
  const largePayout = {
    _id: new mongoose.Types.ObjectId(),
    referrer: referrerId,
    amount: 8000,
    amountMinor: 800000,
    status: "REQUESTED",
    paystackTransfer: {},
  };
  mock.method(ReferralPayout, "findById", () => ({ select: async () => largePayout }));
  mock.method(ReferralEarning, "aggregate", async () => [{ _id: null, total: 5000 }]);
  mock.method(ReferralPayout, "aggregate", async () => [{ _id: null, total: 0 }]);

  out = makeRes();
  await settleOrRejectReferralPayout(
    { params: { payoutId: String(largePayout._id) }, body: { action: "INITIATE_TRANSFER" }, user: { id: String(staffCtx._id) }, managementStaff: staffCtx },
    out.res,
    () => {},
  );
  assert.equal(out.statusCode, 409);
  assert.match(out.body.message, /current unpaid balance/i);

  // createDirectReferralPayout also rejects < ₦100 Paystack transfer
  mock.restoreAll();
  mock.method(User, "findById", () => ({
    select: () => ({
      lean: async () => ({
        _id: referrerId,
        referralBankDetails: { bankName: "GTBank", bankCode: "058", accountName: "Test", accountNumber: "0123456789" },
      }),
    }),
  }));
  mock.method(ReferralEarning, "aggregate", async () => [{ _id: null, total: 5000 }]);
  mock.method(ReferralPayout, "aggregate", async () => [{ _id: null, reserved: 0 }]);
  out = makeRes();
  await createDirectReferralPayout(
    { params: { id: String(referrerId) }, body: { amount: 99.99, method: "PAYSTACK_TRANSFER" }, user: { id: String(staffCtx._id) } },
    out.res,
    () => {},
  );
  assert.equal(out.statusCode, 400);
  assert.match(out.body.message, /minimum of NGN 100/i);
});

// ── GROUP G — Cross-Organiser Isolation, Double-Referral Race & DB Invariants ─

test("G1: buyer, co-organiser, staff, and merchant referrers never earn; only listing createdBy referrer earns", async () => {
  const realReferrerId = new mongoose.Types.ObjectId();
  const buyerReferrerId = new mongoose.Types.ObjectId();
  const coOrgReferrerId = new mongoose.Types.ObjectId();
  const staffReferrerId = new mongoose.Types.ObjectId();
  const merchantReferrerId = new mongoose.Types.ObjectId();
  const buyerId = new mongoose.Types.ObjectId();
  const coOrgId = new mongoose.Types.ObjectId();
  const staffId = new mongoose.Types.ObjectId();
  const merchantId = new mongoose.Types.ObjectId();
  const organiserId = new mongoose.Types.ObjectId();
  const eventId = new mongoose.Types.ObjectId();
  const bookingId = new mongoose.Types.ObjectId();
  const now = new Date("2026-06-10T12:00:00.000Z");

  // 1. Organiser (createdBy) has NO referrer, even though buyer, co-organiser, staff & merchant all do
  stubPolicies([makeGlobalPolicy()]);
  stubLedgerNoop();
  mock.method(EventBooking, "findById", () => ({
    lean: async () => ({
      _id: bookingId,
      eventId,
      buyer: buyerId,
      issuedBy: merchantId,
      occurrence: 0,
      paymentStatus: "COMPLETED",
      status: "ACTIVE",
      saleChannel: "MERCHANT",
      settlementSource: "GATEWAY",
      paymentMethod: "CARD",
      subtotalAmount: 10000000,
      platformFeeAmount: 1500000,
      currency: "NGN",
      paymentReference: "PSK_CROSS_1",
      createdAt: now,
      referralQualifiedAt: now,
    }),
  }));
  mock.method(Event, "findById", () => ({
    select: () => ({
      lean: async () => ({
        _id: eventId,
        createdBy: organiserId,
        coOrganisers: [coOrgId],
        staff: [staffId],
        status: "COMPLETED",
        occurrence: 0,
      }),
    }),
  }));
  const usersById = new Map([
    [String(organiserId), { _id: organiserId, referredBy: null, createdAt: new Date("2026-06-01T00:00:00.000Z") }],
    [String(buyerId), { _id: buyerId, referredBy: buyerReferrerId, referredAt: new Date("2026-06-01T00:00:00.000Z") }],
    [String(coOrgId), { _id: coOrgId, referredBy: coOrgReferrerId, referredAt: new Date("2026-06-01T00:00:00.000Z") }],
    [String(staffId), { _id: staffId, referredBy: staffReferrerId, referredAt: new Date("2026-06-01T00:00:00.000Z") }],
    [String(merchantId), { _id: merchantId, referredBy: merchantReferrerId, referredAt: new Date("2026-06-01T00:00:00.000Z") }],
    [String(realReferrerId), { _id: realReferrerId, isActive: true }],
    [String(buyerReferrerId), { _id: buyerReferrerId, isActive: true }],
    [String(coOrgReferrerId), { _id: coOrgReferrerId, isActive: true }],
    [String(staffReferrerId), { _id: staffReferrerId, isActive: true }],
    [String(merchantReferrerId), { _id: merchantReferrerId, isActive: true }],
  ]);
  mock.method(User, "findById", (id) => ({ select: () => ({ lean: async () => usersById.get(String(id)) || null }) }));
  mock.method(ReferralEarning, "findOne", async () => null);
  let createdEarning = null;
  mock.method(ReferralEarning, "create", async (vals) => {
    createdEarning = vals;
    return { _id: new mongoose.Types.ObjectId(), ...vals };
  });

  const noneEarned = await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId, notify: false });
  assert.equal(noneEarned, null);
  assert.equal(createdEarning, null);

  // 2. Now createdBy IS referred by realReferrerId while buyer/co-org/staff/merchant have other referrers -> ONLY realReferrerId earns
  usersById.set(String(organiserId), {
    _id: organiserId,
    referredBy: realReferrerId,
    referredAt: new Date("2026-06-01T00:00:00.000Z"),
    createdAt: new Date("2026-06-01T00:00:00.000Z"),
  });
  const earned = await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId, notify: false });
  assert.ok(earned);
  assert.equal(String(earned.referrer), String(realReferrerId));
  assert.equal(String(earned.referredUser), String(organiserId));
});

test("G2: concurrent double-referral race allows only ONE client to link referredBy", async () => {
  const organiserId = new mongoose.Types.ObjectId();
  const clientA = new mongoose.Types.ObjectId();
  const clientB = new mongoose.Types.ObjectId();
  const userState = { _id: organiserId, referralCode: "MNBORGG2", referredBy: null, referredAt: null, createdAt: new Date() };
  let winner = null;
  let notifiedCount = 0;

  stubPolicies([makeGlobalPolicy({ entryWindow: { value: 14, unit: "DAYS" } })]);
  mock.method(User, "findById", (id) => {
    if (String(id) === String(organiserId)) {
      return Promise.resolve({ ...userState });
    }
    return {
      select: () => ({
        lean: async () => ({ _id: id, firstName: "Client", surname: "Winner", notificationPreferences: { categories: {} } }),
      }),
    };
  });
  mock.method(User, "findOne", async (filter) => {
    if (filter.referralCode === "MNBCLIA1") return { _id: clientA, firstName: "Client", surname: "A", referralCode: "MNBCLIA1", referredBy: null };
    if (filter.referralCode === "MNBCLIB1") return { _id: clientB, firstName: "Client", surname: "B", referralCode: "MNBCLIB1", referredBy: null };
    return null;
  });
  mock.method(User, "findOneAndUpdate", async (filter, update) => {
    // Atomic CAS: succeeds only if referredBy is still unset
    assert.deepEqual(filter.$or, [{ referredBy: null }, { referredBy: { $exists: false } }]);
    if (userState.referredBy) return null;
    userState.referredBy = update.$set.referredBy;
    userState.referredAt = update.$set.referredAt;
    winner = String(update.$set.referredBy);
    return { ...userState };
  });
  const Notification = require("../models/client/notification.schema");
  mock.method(Notification, "create", async (doc) => {
    notifiedCount++;
    return { ...doc, save: async () => doc };
  });

  const results = await Promise.allSettled([
    applyReferralCode(organiserId, "MNBCLIA1"),
    applyReferralCode(organiserId, "MNBCLIB1"),
  ]);

  const fulfilled = results.filter((r) => r.status === "fulfilled");
  const rejected = results.filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason.message, /already linked/i);
  assert.equal(winner, String(fulfilled[0].value.referrerCode === "MNBCLIA1" ? clientA : clientB));
  assert.equal(String(userState.referredBy), winner);
  assert.equal(notifiedCount, 1);
});

test("G3: schema invariants block self-referral, reassigning referredBy, and ReferralEarning referrer === referredUser", async () => {
  // 1. User schema rejects referredBy === _id
  const userId = new mongoose.Types.ObjectId();
  const selfRefUser = new User({
    _id: userId,
    firstName: "Self",
    surname: "Ref",
    email: "self@example.test",
    referredBy: userId,
  });
  await assert.rejects(() => selfRefUser.validate(), /cannot refer themselves/i);

  // 2. User pre-save hook rejects reassigning an already-linked referredBy
  const clientA = new mongoose.Types.ObjectId();
  const clientB = new mongoose.Types.ObjectId();
  mock.method(User, "findById", () => ({
    select: () => ({ lean: async () => ({ _id: userId, referredBy: clientA }) }),
  }));
  const existingUser = new User({
    _id: userId,
    firstName: "Org",
    surname: "One",
    email: "org@example.test",
    referredBy: clientB,
  });
  existingUser.isNew = false;
  existingUser.markModified("referredBy");
  const saveHooks = User.schema.s.hooks._pres.get("save") || [];
  let blocked = false;
  for (const h of saveHooks) {
    if (String(h.fn).includes("immutable once linked")) {
      await assert.rejects(() => h.fn.call(existingUser), /immutable once linked/i);
      blocked = true;
    }
  }
  assert.equal(blocked, true);

  // 3. ReferralEarning schema rejects referrer === referredUser
  const selfEarning = new ReferralEarning({
    referrer: userId,
    referredUser: userId,
    sourceType: "EVENT_TICKET",
    bookingId: new mongoose.Types.ObjectId(),
    bookingReference: "PSK_SELF_1",
    totalAmount: 10000,
    platformFeeAmount: 1500,
    commissionPercentage: 10,
    commissionAmount: 150,
  });
  await assert.rejects(() => selfEarning.validate(), /cannot be the same account/i);
});

test("G4: unique bookingId+sourceType index exists and tampered organiser.referredBy cannot hijack a PENDING earning", async () => {
  // Verify DB-level unique index on { bookingId: 1, sourceType: 1 }
  const indexes = ReferralEarning.schema.indexes();
  const bookingUnique = indexes.find(
    ([spec, opts]) => spec.bookingId === 1 && spec.sourceType === 1 && opts?.unique === true,
  );
  assert.ok(bookingUnique, "Expected unique index on { bookingId: 1, sourceType: 1 }");

  // Simulate tampered DB: PENDING earning belongs to clientA, organiser.referredBy was altered to clientB
  const clientA = new mongoose.Types.ObjectId();
  const clientB = new mongoose.Types.ObjectId();
  const fx = makeTicketFixture({
    organiser: { referredBy: clientB },
    referrer: { _id: clientB, isActive: true },
  });
  fx.referrerId = clientB;

  const originalPending = {
    _id: new mongoose.Types.ObjectId(),
    referrer: clientA,
    referredUser: fx.organiserId,
    status: "PENDING",
    commissionAmount: 1500,
  };
  let updated = false;
  stubPolicies([makeGlobalPolicy()]);
  stubLedgerNoop();
  const getStored = stubTicketFixture(fx, originalPending);
  mock.restoreAll();
  stubPolicies([makeGlobalPolicy()]);
  stubLedgerNoop();
  mock.method(EventBooking, "findById", () => ({ lean: async () => fx.booking }));
  mock.method(Event, "findById", () => ({ select: () => ({ lean: async () => fx.event }) }));
  mock.method(User, "findById", (id) => ({
    select: () => ({
      lean: async () =>
        String(id) === String(fx.organiserId) ? fx.organiser : { _id: clientB, isActive: true },
    }),
  }));
  mock.method(ReferralEarning, "findOne", async () => originalPending);
  mock.method(ReferralEarning, "findOneAndUpdate", async () => {
    updated = true;
    return null;
  });
  mock.method(ReferralEarning, "updateOne", async () => {
    updated = true;
    return { modifiedCount: 1 };
  });

  const result = await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId: fx.bookingId, notify: false });
  assert.equal(updated, false);
  assert.equal(String(result.referrer), String(clientA));
  assert.equal(result.status, "PENDING");
  assert.ok(getStored);
});

test("G5: referral code collision fallback produces distinct code and retries on E11000", async () => {
  const userId = new mongoose.Types.ObjectId();
  const c0 = codeForUser(userId, 0);
  const c1 = codeForUser(userId, 1);
  assert.match(c0, /^MN[0-9A-Z]{6}$/);
  assert.match(c1, /^MN[0-9A-Z]{6}$/);
  assert.notEqual(c0, c1);

  const triedCodes = [];
  mock.method(User, "findOneAndUpdate", (_filter, update) => {
    triedCodes.push(update.$set.referralCode);
    if (triedCodes.length === 1) {
      return {
        select: () => ({
          lean: async () => {
            const err = new Error("duplicate referralCode");
            err.code = 11000;
            throw err;
          },
        }),
      };
    }
    return {
      select: () => ({
        lean: async () => ({ referralCode: update.$set.referralCode }),
      }),
    };
  });

  const assigned = await ensureUserReferralCode(userId);
  assert.equal(triedCodes.length, 2);
  assert.equal(triedCodes[0], c0);
  assert.equal(triedCodes[1], c1);
  assert.equal(assigned, c1);
});

test("G6: user with 0 referrals has 0 balance and cannot request or receive a payout", async () => {
  const zeroUserId = new mongoose.Types.ObjectId().toString();
  const bank = { bankName: "GTBank", bankCode: "058", accountName: "Zero User", accountNumber: "0123456789" };
  stubPolicies([makeGlobalPolicy({ minPayoutMinor: 500000 })]);

  mock.method(User, "findById", () => ({
    _id: zeroUserId,
    referralCode: "MNBZERO1",
    referredBy: null,
    referralBankDetails: bank,
    select: () => ({ lean: async () => ({ _id: zeroUserId, isActive: true, referralCode: "MNBZERO1", referralBankDetails: bank }) }),
  }));
  mock.method(User, "findOneAndUpdate", () => ({ select: () => ({ lean: async () => ({ referralCode: "MNBZERO1" }) }) }));
  mock.method(User, "find", () => ({ select: () => ({ sort: () => ({ lean: async () => [] }) }) }));
  mock.method(ReferralEarning, "aggregate", async () => []);
  mock.method(ReferralEarning, "find", () => {
    const chain = { populate: () => chain, sort: () => ({ limit: () => ({ lean: async () => [] }) }) };
    return chain;
  });
  mock.method(ReferralPayout, "aggregate", async () => []);
  mock.method(ReferralPayout, "find", () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) }));
  mock.method(ReferralPayout, "exists", async () => null);

  const stats = await getReferralStats(zeroUserId);
  assert.equal(stats.stats.totalReferrals, 0);
  assert.equal(stats.stats.totalEarned, 0);
  assert.equal(stats.stats.availableBalance, 0);
  assert.equal(stats.stats.clawbackDebt, 0);

  await assert.rejects(
    () => requestReferralPayout(zeroUserId, { amount: 5000 }),
    (err) => err.statusCode === 409 && /no available referral balance/i.test(err.message),
  );

  const out = makeRes();
  await createDirectReferralPayout(
    { params: { id: zeroUserId }, body: { amount: 5000, method: "PAYSTACK_TRANSFER" }, user: { id: String(new mongoose.Types.ObjectId()) } },
    out.res,
    () => {},
  );
  assert.equal(out.statusCode, 409);
  assert.match(out.body.message, /exceeds unrequested unpaid balance/i);
});
