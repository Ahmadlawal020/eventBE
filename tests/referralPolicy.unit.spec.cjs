process.env.NODE_ENV = "test";

const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const Policy = require("../models/management/referralPolicy.schema");
const User = require("../models/client/user.schema");
const ReferralEarning = require("../models/client/referralEarning.schema");
const ReferralPayout = require("../models/client/referralPayout.schema");
const { resolvePolicy } = require("../utils/referralPolicy");
const { savePolicy } = require("../services/referralPolicy.service");
const { getReferralStats, requestReferralPayout } = require("../services/referral.service");
const { createDirectReferralPayout } = require("../controllers/management/referrals.controller");
const { previewRates, applyRates } = require("../controllers/management/referralPolicy.controller");

afterEach(() => mock.restoreAll());

function makeGlobalDoc(overrides = {}) {
  return {
    _id: new mongoose.Types.ObjectId(),
    key: "GLOBAL",
    scope: "GLOBAL",
    version: 2,
    revisions: [
      {
        version: 2,
        effectiveAt: new Date("2026-01-01T00:00:00.000Z"),
        name: "Global defaults",
        commissionPercentage: 10,
        duration: { value: 90, unit: "DAYS" },
        entryWindow: { value: 14, unit: "DAYS" },
        minPayoutMinor: 500000,
        status: "ACTIVE",
        userIds: [],
        priority: 0,
        reason: "Initial baseline",
        ...overrides,
      },
    ],
  };
}

function stubGlobalPolicy(doc = makeGlobalDoc()) {
  let capturedPush = null;
  mock.method(Policy, "findOne", (filter) => ({
    lean: async () => (filter?.key === "GLOBAL" ? doc : null),
  }));
  mock.method(Policy, "findOneAndUpdate", async (_filter, update) => {
    capturedPush = update?.$push?.revisions || null;
    return {
      ...doc,
      version: doc.version + 1,
      revisions: [...doc.revisions, capturedPush],
    };
  });
  return () => capturedPush;
}

test("savePolicy enforces commission 0..50 and rounds to 2 decimals", async () => {
  const adminId = new mongoose.Types.ObjectId();
  const getPushed = stubGlobalPolicy();

  await assert.rejects(
    () => savePolicy("GLOBAL", { expectedVersion: 2, commissionPercentage: 51, reason: "Too high" }, adminId),
    (err) => err.status === 400 && /0% and 50%/i.test(err.message),
  );
  await assert.rejects(
    () => savePolicy("GLOBAL", { expectedVersion: 2, commissionPercentage: -1, reason: "Negative" }, adminId),
    (err) => err.status === 400 && /0% and 50%/i.test(err.message),
  );

  await savePolicy("GLOBAL", { expectedVersion: 2, commissionPercentage: 12.556, reason: "Raise partner share" }, adminId);
  assert.equal(getPushed().commissionPercentage, 12.56);
});

test("savePolicy enforces unit-aware duration and entryWindow bounds", async () => {
  const adminId = new mongoose.Types.ObjectId();
  const getPushed = stubGlobalPolicy();

  await assert.rejects(
    () => savePolicy("GLOBAL", { expectedVersion: 2, duration: { value: 37, unit: "MONTHS" }, reason: "Too long" }, adminId),
    (err) => err.status === 400 && /MONTHS.*1 and 36/i.test(err.message),
  );
  await assert.rejects(
    () => savePolicy("GLOBAL", { expectedVersion: 2, duration: { value: 157, unit: "WEEKS" }, reason: "Too long" }, adminId),
    (err) => err.status === 400 && /WEEKS.*1 and 156/i.test(err.message),
  );
  await assert.rejects(
    () => savePolicy("GLOBAL", { expectedVersion: 2, duration: { value: 1096, unit: "DAYS" }, reason: "Too long" }, adminId),
    (err) => err.status === 400 && /DAYS.*1 and 1095/i.test(err.message),
  );

  await savePolicy("GLOBAL", { expectedVersion: 2, duration: { value: 36, unit: "MONTHS" }, reason: "Three year cap" }, adminId);
  assert.deepEqual(getPushed().duration, { value: 36, unit: "MONTHS" });

  await savePolicy("GLOBAL", { expectedVersion: 2, duration: { value: 156, unit: "WEEKS" }, reason: "Three year weeks" }, adminId);
  assert.deepEqual(getPushed().duration, { value: 156, unit: "WEEKS" });

  await savePolicy("GLOBAL", { expectedVersion: 2, duration: { value: 1095, unit: "DAYS" }, reason: "Three year days" }, adminId);
  assert.deepEqual(getPushed().duration, { value: 1095, unit: "DAYS" });

  await assert.rejects(
    () => savePolicy("GLOBAL", { expectedVersion: 2, entryWindow: { value: 91, unit: "DAYS" }, reason: "Too wide" }, adminId),
    (err) => err.status === 400 && /DAYS.*0 and 90/i.test(err.message),
  );
  await assert.rejects(
    () => savePolicy("GLOBAL", { expectedVersion: 2, entryWindow: { value: 13, unit: "WEEKS" }, reason: "Too wide" }, adminId),
    (err) => err.status === 400 && /WEEKS.*0 and 12/i.test(err.message),
  );

  await savePolicy("GLOBAL", { expectedVersion: 2, entryWindow: { value: 0, unit: "DAYS" }, reason: "Signup only" }, adminId);
  assert.deepEqual(getPushed().entryWindow, { value: 0, unit: "DAYS" });

  await savePolicy("GLOBAL", { expectedVersion: 2, entryWindow: { value: 90, unit: "DAYS" }, reason: "90 day window" }, adminId);
  assert.deepEqual(getPushed().entryWindow, { value: 90, unit: "DAYS" });

  await savePolicy("GLOBAL", { expectedVersion: 2, entryWindow: { value: 12, unit: "WEEKS" }, reason: "12 week window" }, adminId);
  assert.deepEqual(getPushed().entryWindow, { value: 12, unit: "WEEKS" });
});

test("savePolicy enforces minPayoutMinor bounds (GLOBAL-only), mandatory reason, and separates action from rule edits", async () => {
  const adminId = new mongoose.Types.ObjectId();
  const getPushed = stubGlobalPolicy();

  await assert.rejects(
    () => savePolicy("GLOBAL", { expectedVersion: 2, minPayoutMinor: 50000, reason: "Below floor" }, adminId),
    (err) => err.status === 400 && /NGN 1,000/i.test(err.message),
  );
  await assert.rejects(
    () => savePolicy("GLOBAL", { expectedVersion: 2, minPayoutMinor: 10000001, reason: "Above ceiling" }, adminId),
    (err) => err.status === 400 && /NGN 100,000/i.test(err.message),
  );
  await savePolicy("GLOBAL", { expectedVersion: 2, minPayoutMinor: 250000, reason: "Lower min threshold" }, adminId);
  assert.equal(getPushed().minPayoutMinor, 250000);

  await assert.rejects(
    () => savePolicy("GLOBAL", { expectedVersion: 2, commissionPercentage: 15, reason: "x" }, adminId),
    (err) => err.status === 400 && /reason of 3 to 500/i.test(err.message),
  );
  await assert.rejects(
    () => savePolicy("GLOBAL", { expectedVersion: 2, commissionPercentage: 15, action: "PAUSE", reason: "Combined change" }, adminId),
    (err) => err.status === 400 && /separately from reward rule edits/i.test(err.message),
  );

  // Non-GLOBAL rejects minPayoutMinor
  const groupId = new mongoose.Types.ObjectId();
  await assert.rejects(
    () => savePolicy(`GROUP:${groupId}`, { expectedVersion: 0, minPayoutMinor: 300000, reason: "Group min" }, adminId),
    (err) => err.status === 400 && /global setting/i.test(err.message),
  );
});

test("resolvePolicy inherits GLOBAL minPayoutMinor (default 500000), enforces precedence, and global stop gates overrides", () => {
  const userId = new mongoose.Types.ObjectId();
  const baseDate = new Date("2026-01-01T00:00:00.000Z");

  const globalNoMin = makeGlobalDoc({ minPayoutMinor: undefined, status: "ACTIVE", commissionPercentage: 5 });
  const resDefault = resolvePolicy([globalNoMin], userId);
  assert.equal(resDefault.minPayoutMinor, 500000);
  assert.equal(resDefault.commissionPercentage, 5);

  const globalPaused = makeGlobalDoc({ minPayoutMinor: 300000, status: "PAUSED", commissionPercentage: 5 });
  const groupLow = {
    key: "GROUP:low",
    scope: "GROUP",
    version: 1,
    revisions: [{ version: 1, effectiveAt: baseDate, userIds: [userId], priority: 1, commissionPercentage: 12, status: "ACTIVE" }],
  };
  const groupHigh = {
    key: "GROUP:high",
    scope: "GROUP",
    version: 1,
    revisions: [{ version: 1, effectiveAt: baseDate, userIds: [userId], priority: 10, commissionPercentage: 18, status: "ACTIVE" }],
  };
  const individual = {
    key: `USER:${userId}`,
    scope: "USER",
    targetUser: userId,
    version: 1,
    revisions: [{ version: 1, effectiveAt: baseDate, userIds: [], priority: 0, commissionPercentage: 22, status: "ACTIVE" }],
  };

  const gated = resolvePolicy([globalPaused, groupLow, groupHigh, individual], userId);
  assert.equal(gated.commissionPercentage, 22);
  assert.equal(gated.minPayoutMinor, 300000);
  assert.equal(gated.status, "PAUSED");

  const activeGroup = resolvePolicy([makeGlobalDoc({ status: "ACTIVE", minPayoutMinor: 250000 }), groupHigh, groupLow], userId);
  assert.equal(activeGroup.commissionPercentage, 18);
  assert.equal(activeGroup.minPayoutMinor, 250000);
  assert.equal(activeGroup.status, "ACTIVE");
});

test("requestReferralPayout enforces policy minPayoutMinor floor", async () => {
  const userId = new mongoose.Types.ObjectId().toString();
  mock.method(Policy, "findOne", () => ({
    lean: async () => makeGlobalDoc({ minPayoutMinor: 500000 }),
  }));
  mock.method(Policy, "find", () => ({
    lean: async () => [makeGlobalDoc({ minPayoutMinor: 500000 })],
  }));
  mock.method(User, "findById", () => ({
    select: () => ({
      lean: async () => ({
        _id: userId,
        isActive: true,
        referralBankDetails: {
          bankName: "GTBank",
          bankCode: "058",
          accountName: "Amina Bello",
          accountNumber: "0123456789",
        },
      }),
    }),
  }));
  mock.method(ReferralPayout, "exists", async () => null);
  mock.method(ReferralEarning, "aggregate", async () => [{ totalEarned: 20000 }]);
  mock.method(ReferralPayout, "aggregate", async () => [{ reserved: 0 }]);
  mock.method(ReferralPayout, "create", async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc }));

  await assert.rejects(
    () => requestReferralPayout(userId, { amount: 4999 }),
    (err) => err.statusCode === 400 && /Minimum referral payout is NGN 5,000/i.test(err.message),
  );

  const ok = await requestReferralPayout(userId, { amount: 5000 });
  assert.equal(ok.amount, 5000);
  assert.equal(ok.amountMinor, 500000);
});

test("previewRates and applyRates return 410 Gone with append-only ledger message", () => {
  for (const handler of [previewRates, applyRates]) {
    let statusCode = 200;
    let payload = null;
    const res = {
      status(code) {
        statusCode = code;
        return this;
      },
      json(body) {
        payload = body;
        return this;
      },
    };
    handler({}, res);
    assert.equal(statusCode, 410);
    assert.equal(payload.success, false);
    assert.match(payload.message, /append-only ledger/i);
  }
});

test("createDirectReferralPayout rejects Paystack transfers below NGN 100 with 400", async () => {
  const referrerId = new mongoose.Types.ObjectId();
  let created = false;
  mock.method(User, "findById", () => ({
    select: () => ({
      lean: async () => ({
        _id: referrerId,
        firstName: "Amina",
        surname: "Bello",
        referralBankDetails: {
          bankName: "GTBank",
          bankCode: "058",
          accountName: "Amina Bello",
          accountNumber: "0123456789",
        },
      }),
    }),
  }));
  mock.method(ReferralEarning, "aggregate", async () => [{ _id: null, total: 5000 }]);
  mock.method(ReferralPayout, "aggregate", async () => [{ _id: null, reserved: 0 }]);
  mock.method(ReferralPayout, "create", async () => {
    created = true;
    throw new Error("Should not create a payout below NGN 100");
  });

  let statusCode = 200;
  let payload = null;
  const req = {
    params: { id: String(referrerId) },
    body: { amount: 50, method: "PAYSTACK_TRANSFER" },
    user: { id: String(new mongoose.Types.ObjectId()) },
  };
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(body) {
      payload = body;
      return this;
    },
  };

  await createDirectReferralPayout(req, res, () => {});
  assert.equal(statusCode, 400);
  assert.equal(payload.success, false);
  assert.match(payload.message, /minimum of NGN 100/i);
  assert.equal(created, false);
});

test("getReferralStats returns formattedMinPayout, singularized durationLabel, and vestsAt", async () => {
  const userId = new mongoose.Types.ObjectId().toString();
  const vestsAt = new Date("2027-02-01T12:00:00.000Z");
  const globalMonth = makeGlobalDoc({
    duration: { value: 1, unit: "MONTHS" },
    minPayoutMinor: 750000,
  });

  mock.method(Policy, "findOne", () => ({ lean: async () => globalMonth }));
  mock.method(Policy, "find", () => ({ lean: async () => [globalMonth] }));
  mock.method(User, "findById", () => ({
    _id: userId,
    referralCode: "MNBSTAT1",
    referredBy: null,
    createdAt: new Date("2027-01-01T00:00:00.000Z"),
    select: () => ({ lean: async () => ({ referralCode: "MNBSTAT1" }) }),
  }));
  mock.method(User, "findOneAndUpdate", () => ({
    select: () => ({ lean: async () => ({ referralCode: "MNBSTAT1" }) }),
  }));
  mock.method(User, "find", () => ({ select: () => ({ sort: () => ({ lean: async () => [] }) }) }));
  mock.method(ReferralEarning, "aggregate", async (pipeline) => {
    const groupStage = pipeline.find((s) => s.$group);
    if (groupStage?.$group?._id === "$referredUser") return [];
    return [{ _id: null, totalEarned: 0, ticketEarnings: 0, venueEarnings: 0, pendingEarnings: 1500, totalTransactions: 0 }];
  });
  mock.method(ReferralEarning, "find", () => {
    const chain = {
      populate: () => chain,
      sort: () => ({
        limit: () => ({
          lean: async () => [
            {
              _id: new mongoose.Types.ObjectId(),
              sourceType: "EVENT_TICKET",
              createdAt: new Date("2027-01-02T00:00:00.000Z"),
              vestsAt,
              commissionAmount: 1500,
              commissionPercentage: 10,
              status: "PENDING",
              referredUser: { firstName: "Amina", surname: "Bello" },
            },
          ],
        }),
      }),
    };
    return chain;
  });
  mock.method(ReferralPayout, "aggregate", async () => []);
  mock.method(ReferralPayout, "find", () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) }));

  const stats = await getReferralStats(userId);
  assert.equal(stats.programSettings.durationLabel, "1 month Commission Window");
  assert.equal(stats.programSettings.minPayoutMinor, 750000);
  assert.equal(stats.programSettings.minPayoutAmount, 7500);
  assert.equal(stats.programSettings.formattedMinPayout, "₦7,500");
  assert.equal(stats.recentTransactions[0].vestsAt.toISOString(), vestsAt.toISOString());
});
