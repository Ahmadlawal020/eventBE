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
const {
  getReferralStats,
  requestReferralPayout,
  setupReferralPayoutMethod,
  removeReferralPayoutMethod,
} = require("../services/referral.service");
const paymentService = require("../services/payment");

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
        referralBankDetails: { bankName: "GTBank", bankCode: "058", accountName: "Amina Bello", accountNumber: "0123456789" },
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
  const AdminAuditLog = require("../models/management/adminAuditLog.schema");
  const Notification = require("../models/client/notification.schema");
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

test("organiser bankDetails never populate referral payoutMethod and cannot be used for referral payouts", async () => {
  const userId = new mongoose.Types.ObjectId().toString();
  const orgBank = {
    bankName: "Access Bank",
    bankCode: "044",
    accountName: "Amina Events Ltd",
    accountNumber: "0987654321",
  };

  mock.method(User, "findById", () => ({
    _id: userId,
    referralCode: "MNBREF999",
    referredBy: null,
    vendorAccountCode: "ACCT_org_123",
    bankDetails: orgBank,
    referralBankDetails: null,
    select: () => ({
      lean: async () => ({
        _id: userId,
        firstName: "Amina",
        surname: "Bello",
        email: "amina@example.com",
        isActive: true,
        vendorAccountCode: "ACCT_org_123",
        bankDetails: orgBank,
        referralBankDetails: null,
      }),
    }),
  }));
  mock.method(User, "findOneAndUpdate", () => ({
    select: () => ({
      lean: async () => ({ referralCode: "MNBREF999" }),
    }),
  }));
  mock.method(User, "find", () => ({
    select: () => ({ sort: () => ({ lean: async () => [] }) }),
  }));
  mock.method(ReferralEarning, "aggregate", async () => []);
  mock.method(ReferralEarning, "find", () => {
    const chain = {
      populate: () => chain,
      sort: () => ({ limit: () => ({ lean: async () => [] }) }),
    };
    return chain;
  });
  mock.method(ReferralPayout, "aggregate", async () => []);
  mock.method(ReferralPayout, "find", () => ({
    sort: () => ({ limit: () => ({ lean: async () => [] }) }),
  }));

  const stats = await getReferralStats(userId);
  assert.equal(stats.payoutMethod, null);

  await assert.rejects(
    () => requestReferralPayout(userId, { amount: 500 }),
    (err) => err.statusCode === 400 && /referral payout bank account/i.test(err.message),
  );
});

test("setupReferralPayoutMethod and removeReferralPayoutMethod only touch referral fields", async () => {
  const userId = new mongoose.Types.ObjectId().toString();
  const financeCtrlPath = require.resolve("../controllers/client/financeDashboard.controller");
  const financeCtrl = require(financeCtrlPath);
  const originalCacheLookup = financeCtrl.getCachedResolvedBankAccount;
  const updateCalls = [];

  mock.method(paymentService, "getPaymentGateway", () => ({
    resolveBankAccount: async (accountNumber, bankCode) => {
      assert.equal(accountNumber, "0123456789");
      assert.equal(bankCode, "058");
      return { account_name: "Amina Bello", account_number: "0123456789" };
    },
  }));

  mock.method(User, "findById", () => ({
    select: (fields) => ({
      lean: async () => {
        if (fields.includes("+password")) {
          return {
            _id: userId,
            authProvider: "google",
            password: null,
            referralBankDetails: {
              bankName: "GTBank",
              bankCode: "058",
              accountName: "Amina Bello",
              accountNumber: "0123456789",
            },
          };
        }
        return {
          _id: userId,
          firstName: "Amina",
          surname: "Bello",
          vendorAccountCode: "ACCT_org_123",
          bankDetails: { bankName: "Access", bankCode: "044", accountNumber: "0987654321" },
          referralBankDetails: null,
        };
      },
    }),
  }));

  mock.method(User, "findByIdAndUpdate", async (_id, update) => {
    updateCalls.push(update);
    return {};
  });
  mock.method(ReferralPayout, "exists", async () => null);

  assert.equal(typeof originalCacheLookup, "function");

  const setupRes = await setupReferralPayoutMethod(userId, {
    bankCode: "058",
    bankName: "GTBank",
    accountNumber: "0123456789",
  });
  assert.equal(setupRes.data.accountNumber, "0123456789");
  assert.deepEqual(Object.keys(updateCalls[0].$set).sort(), [
    "referralBankDetails",
    "referralRecipientCode",
  ]);
  assert.equal("bankDetails" in updateCalls[0].$set, false);
  assert.equal("vendorAccountCode" in updateCalls[0].$set, false);

  await removeReferralPayoutMethod(userId, {});
  assert.deepEqual(Object.keys(updateCalls[1].$unset).sort(), [
    "referralBankDetails",
    "referralRecipientCode",
  ]);
  assert.equal("bankDetails" in updateCalls[1].$unset, false);
  assert.equal("vendorAccountCode" in updateCalls[1].$unset, false);
});

test("settleOrRejectReferralPayout initiates and finalizes Paystack transfer using referralBankDetails", async () => {
  const payoutId = new mongoose.Types.ObjectId().toString();
  const referrerId = new mongoose.Types.ObjectId();
  const AdminAuditLog = require("../models/management/adminAuditLog.schema");
  const Notification = require("../models/client/notification.schema");
  const { settleOrRejectReferralPayout } = require("../controllers/management/referrals.controller");

  const payoutDoc = {
    _id: payoutId,
    referrer: referrerId,
    amount: 7500,
    currency: "NGN",
    status: "REQUESTED",
    settlementMethod: "PAYSTACK_TRANSFER",
    bankDetails: {
      bankName: "GTBank",
      bankCode: "058",
      accountName: "Amina Bello",
      accountNumber: "0123456789",
    },
    paystackTransfer: {},
    save: async function () {
      return this;
    },
    toObject: function () {
      const { save, toObject, ...rest } = this;
      void save;
      void toObject;
      return { ...rest };
    },
  };

  let createdRecipientArgs = null;
  let transferArgs = null;
  let finalizeArgs = null;
  const userUpdates = [];

  mock.method(ReferralPayout, "findById", () => ({
    select: async () => payoutDoc,
  }));
  mock.method(ReferralPayout, "findOneAndUpdate", async (_filter, update) => {
    if (update?.$set) {
      for (const [key, val] of Object.entries(update.$set)) {
        if (key.startsWith("paystackTransfer.")) {
          const sub = key.slice("paystackTransfer.".length);
          payoutDoc.paystackTransfer[sub] = val;
        } else {
          payoutDoc[key] = val;
        }
      }
    }
    if (update?.$inc) {
      for (const [key, val] of Object.entries(update.$inc)) {
        if (key.startsWith("paystackTransfer.")) {
          const sub = key.slice("paystackTransfer.".length);
          payoutDoc.paystackTransfer[sub] = Number(payoutDoc.paystackTransfer[sub] || 0) + val;
        }
      }
    }
    return payoutDoc;
  });
  mock.method(ReferralEarning, "aggregate", async () => [{ _id: null, total: 10000 }]);
  mock.method(ReferralPayout, "aggregate", async () => [{ _id: null, total: 0 }]);
  mock.method(User, "findById", () => ({
    select: () => ({
      lean: async () => ({
        _id: referrerId,
        firstName: "Amina",
        surname: "Bello",
        email: "amina@example.com",
        referralBankDetails: payoutDoc.bankDetails,
        referralRecipientCode: null,
      }),
    }),
  }));
  mock.method(User, "findByIdAndUpdate", async (_id, update) => {
    userUpdates.push(update);
    return {};
  });
  mock.method(AdminAuditLog, "create", async (payload) => payload);
  mock.method(Notification, "create", async (payload) => payload);
  mock.method(paymentService, "getPaymentGateway", () => ({
    createTransferRecipient: async (args) => {
      createdRecipientArgs = args;
      return { recipient_code: "RCP_ref_123" };
    },
    transferToOrganiser: async (args) => {
      transferArgs = args;
      return { transfer_code: "TRF_ref_456", status: "otp" };
    },
    finalizeTransfer: async (args) => {
      finalizeArgs = args;
      return { transfer_code: "TRF_ref_456", status: "success", reference: transferArgs.reference };
    },
  }));

  const makeRes = () => {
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
  };

  const staffCtx = {
    _id: new mongoose.Types.ObjectId(),
    firstName: "Finance",
    surname: "Admin",
    email: "finance@munasaba.test",
    roles: ["finance_manager"],
  };

  const initOut = makeRes();
  await settleOrRejectReferralPayout(
    {
      params: { payoutId },
      body: { action: "INITIATE_TRANSFER" },
      user: { id: String(staffCtx._id) },
      managementStaff: staffCtx,
    },
    initOut.res,
    () => {},
  );

  assert.equal(initOut.statusCode, 200);
  assert.equal(initOut.body.requiresOtp, true);
  assert.equal(initOut.body.transferCode, "TRF_ref_456");
  assert.equal(createdRecipientArgs.accountNumber, "0123456789");
  assert.equal(createdRecipientArgs.bankCode, "058");
  assert.equal(transferArgs.amount, 750000);
  assert.equal(transferArgs.recipient, "RCP_ref_123");
  assert.match(transferArgs.reference, /^refpay_[a-z0-9_]+$/);
  assert.equal(userUpdates[0].$set.referralRecipientCode, "RCP_ref_123");
  assert.equal(payoutDoc.status, "REQUESTED");
  assert.equal(payoutDoc.paystackTransfer.status, "otp");

  const finalOut = makeRes();
  await settleOrRejectReferralPayout(
    {
      params: { payoutId },
      body: { action: "FINALIZE_TRANSFER", otp: "123456" },
      user: { id: String(staffCtx._id) },
      managementStaff: staffCtx,
    },
    finalOut.res,
    () => {},
  );

  assert.equal(finalOut.statusCode, 200);
  assert.deepEqual(finalizeArgs, { transferCode: "TRF_ref_456", otp: "123456" });
  assert.equal(payoutDoc.status, "PAID");
  assert.equal(payoutDoc.settlementMethod, "PAYSTACK_TRANSFER");
  assert.equal(payoutDoc.settlementReference, transferArgs.reference);
});
