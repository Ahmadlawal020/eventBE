process.env.NODE_ENV = "test";

const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const User = require("../models/client/user.schema");
const ReferralEarning = require("../models/client/referralEarning.schema");
const ReferralPayout = require("../models/client/referralPayout.schema");

const policyPath = require.resolve("../services/referralPolicy.service");
const servicePath = require.resolve("../services/referral.service");

const originalPolicyModule = require.cache[policyPath];
const originalServiceModule = require.cache[servicePath];

require.cache[policyPath] = {
  id: policyPath,
  filename: policyPath,
  loaded: true,
  exports: {
    getEffectivePolicy: async () => ({
      commissionPercentage: 10,
      duration: { value: 90, unit: "DAYS" },
      status: "ACTIVE",
    }),
    getEntryEligibility: async () => ({
      canApply: false,
      deadline: new Date("2026-12-31T00:00:00.000Z"),
      window: { value: 7, unit: "DAYS" },
    }),
  },
};
delete require.cache[servicePath];
const { getReferralStats, requestReferralPayout } = require("../services/referral.service");

afterEach(() => mock.restoreAll());

test.after(() => {
  if (originalPolicyModule) {
    require.cache[policyPath] = originalPolicyModule;
  } else {
    delete require.cache[policyPath];
  }
  if (originalServiceModule) {
    require.cache[servicePath] = originalServiceModule;
  } else {
    delete require.cache[servicePath];
  }
});

test("getReferralStats includes organiser name and per-organiser commission total while stripping sensitive PII and sale data", async () => {
  const userId = new mongoose.Types.ObjectId().toString();
  const org1Id = new mongoose.Types.ObjectId("676000000000000000001111");
  const org2Id = new mongoose.Types.ObjectId("676000000000000000002222");
  const ticketEarningId = new mongoose.Types.ObjectId("67600000000000000000aa11");
  const venueEarningId = new mongoose.Types.ObjectId("67600000000000000000bb22");
  const createdAt = new Date("2026-12-01T14:30:00.000Z");

  mock.method(User, "findById", () => ({
    _id: userId,
    referralCode: "MNBREF123",
    referredBy: null,
    bankDetails: null,
    select: () => ({
      lean: async () => ({ referralCode: "MNBREF123" }),
    }),
  }));

  mock.method(User, "findOneAndUpdate", () => ({
    select: () => ({
      lean: async () => ({ referralCode: "MNBREF123" }),
    }),
  }));

  mock.method(User, "find", (filter) => {
    assert.equal(filter.referredBy, userId);
    return {
      select: (fields) => {
        assert.equal(fields, "firstName surname roles createdAt referredAt");
        return {
          sort: () => ({
            lean: async () => [
              {
                _id: org1Id,
                firstName: "Amina",
                surname: "Bello",
                email: "amina@secret.test",
                profilePicture: { url: "https://secret.test/pic.jpg" },
                roles: ["user", "organiser"],
                referredAt: createdAt,
              },
              {
                _id: org2Id,
                firstName: "Musa",
                surname: "Danladi",
                email: "musa@secret.test",
                roles: ["user"],
                createdAt,
              },
            ],
          }),
        };
      },
    };
  });

  mock.method(ReferralEarning, "aggregate", async (pipeline) => {
    const groupStage = pipeline.find((s) => s.$group);
    if (groupStage && groupStage.$group._id === "$referredUser") {
      return [
        { _id: org1Id, earned: 5000.5 },
        { _id: org2Id, earned: 10000 },
      ];
    }
    return [
      {
        _id: null,
        totalEarned: 15000.5,
        ticketEarnings: 5000.5,
        venueEarnings: 10000,
        pendingEarnings: 2000,
        totalTransactions: 2,
      },
    ];
  });

  mock.method(ReferralPayout, "aggregate", async () => [
    { _id: null, paidOut: 4000, requestedAmount: 1000 },
  ]);

  mock.method(ReferralPayout, "find", () => ({
    sort: () => ({
      limit: () => ({
        lean: async () => [],
      }),
    }),
  }));

  mock.method(ReferralEarning, "find", () => {
    const chain = {
      populate: (path, fields) => {
        if (path !== "referredUser" || fields !== "firstName surname") {
          throw new Error(`Unexpected populate: ${path} (${fields})`);
        }
        return chain;
      },
      sort: () => ({
        limit: () => ({
          lean: async () => [
            {
              _id: ticketEarningId,
              sourceType: "EVENT_TICKET",
              createdAt,
              commissionAmount: 5000,
              commissionPercentage: 10,
              status: "COMPLETED",
              totalAmount: 50000,
              platformFeeAmount: 5000,
              bookingReference: "PSK-SECRET-123",
              referredUser: { _id: org1Id, firstName: "Amina", surname: "Bello" },
              eventId: "secret-event-id",
            },
            {
              _id: venueEarningId,
              sourceType: "EVENT_CENTER_BOOKING",
              createdAt,
              commissionAmount: 10000,
              commissionPercentage: 10,
              status: "PENDING",
              totalAmount: 100000,
              platformFeeAmount: 10000,
              bookingReference: "PSK-SECRET-456",
              referredUser: { _id: org2Id, firstName: "Musa", surname: "Danladi" },
              eventCenterId: "secret-venue-id",
            },
          ],
        }),
      }),
    };
    return chain;
  });

  const result = await getReferralStats(userId);

  assert.equal(result.stats.totalReferrals, 2);
  assert.equal(result.stats.organiserReferrals, 1);
  assert.equal(result.stats.totalEarned, 15000.5);
  assert.equal(result.stats.availableBalance, 10000.5);
  assert.equal(result.stats.totalTransactions, 2);

  assert.equal(result.referrals.length, 2);
  assert.deepEqual(result.referrals[0], {
    id: org1Id.toString(),
    name: "Amina Bello",
    date: createdAt,
    isOrganiser: true,
    status: "Active Organiser",
    totalEarned: 5000.5,
    reward: "₦5,000.5",
  });
  assert.deepEqual(result.referrals[1], {
    id: org2Id.toString(),
    name: "Musa Danladi",
    date: createdAt,
    isOrganiser: false,
    status: "Registered",
    totalEarned: 10000,
    reward: "₦10,000",
  });
  for (const ref of result.referrals) {
    assert.equal("email" in ref, false);
    assert.equal("avatar" in ref, false);
    assert.equal("salesCount" in ref, false);
  }

  assert.equal(result.recentTransactions.length, 2);
  const [ticketTx, venueTx] = result.recentTransactions;
  assert.equal(ticketTx.referredUserName, "Amina Bello");
  assert.equal(ticketTx.title, "Event Ticket Commission");
  assert.equal(ticketTx.reference, `REF-${ticketEarningId.toString().slice(-6).toUpperCase()}`);
  assert.equal(venueTx.referredUserName, "Musa Danladi");
  assert.equal(venueTx.title, "Venue Booking Commission");
  assert.equal(venueTx.reference, `REF-${venueEarningId.toString().slice(-6).toUpperCase()}`);

  for (const tx of result.recentTransactions) {
    assert.equal("email" in tx, false);
    assert.equal("itemTitle" in tx, false);
    assert.equal("saleAmount" in tx, false);
    assert.equal("platformFeeAmount" in tx, false);
    assert.equal("bookingReference" in tx, false);
    assert.match(tx.reference, /^REF-[0-9A-F]{6}$/);
  }
});

test("requestReferralPayout rejects with 409 when an open REQUESTED payout already exists", async () => {
  const userId = new mongoose.Types.ObjectId().toString();
  mock.method(User, "findById", () => ({
    select: () => ({
      lean: async () => ({
        _id: userId,
        firstName: "Amina",
        surname: "Bello",
        email: "amina@example.com",
        isActive: true,
        bankDetails: { bankName: "GTBank", bankCode: "058", accountName: "Amina Bello", accountNumber: "0123456789" },
      }),
    }),
  }));
  mock.method(ReferralPayout, "exists", async () => ({ _id: new mongoose.Types.ObjectId() }));
  mock.method(ReferralPayout, "create", async () => {
    throw new Error("Should not create a second concurrent payout request");
  });

  await assert.rejects(
    () => requestReferralPayout(userId, { amount: 1000 }),
    (err) => err.statusCode === 409 && /pending referral payout request/i.test(err.message),
  );
});

test("settleOrRejectReferralPayout rejects SETTLE with 409 if requested amount exceeds live unpaid balance", async () => {
  const payoutId = new mongoose.Types.ObjectId().toString();
  const referrerId = new mongoose.Types.ObjectId();
  const { settleOrRejectReferralPayout } = require("../controllers/management/referrals.controller");

  mock.method(ReferralPayout, "findById", () => ({
    select: async () => ({
      _id: payoutId,
      referrer: referrerId,
      amount: 10000,
      status: "REQUESTED",
      save: async () => {
        throw new Error("Should not save payout when balance dropped after refund");
      },
    }),
  }));
  mock.method(ReferralEarning, "aggregate", async () => [{ _id: null, total: 6000 }]);
  mock.method(ReferralPayout, "aggregate", async () => [{ _id: null, total: 1000 }]);

  let statusCode = 200;
  let body = null;
  const req = {
    params: { payoutId },
    body: { action: "SETTLE", settlementReference: "NIP-12345", receiptBase64: "data:image/png;base64,AA==" },
    user: { id: new mongoose.Types.ObjectId().toString() },
  };
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(payload) {
      body = payload;
      return this;
    },
  };

  await settleOrRejectReferralPayout(req, res, () => {});
  assert.equal(statusCode, 409);
  assert.equal(body.success, false);
  assert.match(body.message, /current unpaid balance/i);
});
