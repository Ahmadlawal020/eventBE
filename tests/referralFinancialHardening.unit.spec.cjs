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
const AdminAuditLog = require("../models/management/adminAuditLog.schema");
const Notification = require("../models/client/notification.schema");
const paymentService = require("../services/payment");

const policyPath = require.resolve("../services/referralPolicy.service");
const servicePath = require.resolve("../services/referral.service");
const reconPath = require.resolve("../services/referralReconciliation.service");
const originalPolicyModule = require.cache[policyPath];
const originalServiceModule = require.cache[servicePath];
const originalReconModule = require.cache[reconPath];

require.cache[policyPath] = {
  id: policyPath,
  filename: policyPath,
  loaded: true,
  exports: {
    getEffectivePolicy: async () => ({
      commissionPercentage: 10,
      duration: { value: 90, unit: "DAYS" },
      status: "ACTIVE",
      policyVersions: [{ key: "default", version: 1 }],
    }),
    getEntryEligibility: async () => ({
      canApply: false,
      deadline: new Date("2028-12-31T00:00:00.000Z"),
      window: { value: 7, unit: "DAYS" },
    }),
  },
};
delete require.cache[servicePath];
delete require.cache[reconPath];

const {
  evaluateReferralVesting,
  processReferralCommission,
  getReferralStats,
  requestReferralPayout,
  roundDownToWholeUnitMinor,
  calculateAffiliateReward,
  calculateAffiliateRewardMinor,
} = require("../services/referral.service");
const { reconcileReferrals } = require("../services/referralReconciliation.service");
const { settleOrRejectReferralPayout } = require("../controllers/management/referrals.controller");
const ReferralPolicy = require("../models/management/referralPolicy.schema");
const ReferralAdjustment = require("../models/management/referralAdjustment.schema");
const PlatformFees = require("../models/management/platformFees.schema");
const { previewAdjustment } = require("../services/referralAdjustment.service");

afterEach(() => mock.restoreAll());

test.after(() => {
  if (originalPolicyModule) require.cache[policyPath] = originalPolicyModule;
  else delete require.cache[policyPath];
  if (originalServiceModule) require.cache[servicePath] = originalServiceModule;
  else delete require.cache[servicePath];
  if (originalReconModule) require.cache[reconPath] = originalReconModule;
  else delete require.cache[reconPath];
});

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

function makePayoutDoc(overrides = {}) {
  const doc = {
    _id: new mongoose.Types.ObjectId("67700000000000000000abcd"),
    referrer: new mongoose.Types.ObjectId(),
    amount: 5000,
    amountMinor: 500000,
    currency: "NGN",
    status: "REQUESTED",
    settlementMethod: "PAYSTACK_TRANSFER",
    bankDetails: {
      bankName: "GTBank",
      bankCode: "058",
      accountName: "Amina Bello",
      accountNumber: "0123456789",
    },
    paystackTransfer: {
      recipientCode: "RCP_ref_existing",
      attemptSequence: 0,
      attempts: 0,
      status: null,
      leaseToken: null,
      leaseUntil: null,
    },
    ...overrides,
    save: async function () {
      return this;
    },
    toObject: function () {
      const { save, toObject, ...rest } = this;
      void save;
      void toObject;
      return { ...rest, paystackTransfer: { ...this.paystackTransfer } };
    },
  };
  return doc;
}

function applyMongoUpdate(doc, update) {
  if (update?.$set) {
    for (const [key, val] of Object.entries(update.$set)) {
      if (key.startsWith("paystackTransfer.")) {
        doc.paystackTransfer[key.slice("paystackTransfer.".length)] = val;
      } else {
        doc[key] = val;
      }
    }
  }
  if (update?.$inc) {
    for (const [key, val] of Object.entries(update.$inc)) {
      if (key.startsWith("paystackTransfer.")) {
        const sub = key.slice("paystackTransfer.".length);
        doc.paystackTransfer[sub] = Number(doc.paystackTransfer[sub] || 0) + val;
      }
    }
  }
  return doc;
}

test("concurrent INITIATE_TRANSFER allows only one lease claim and uses deterministic attempt reference", async () => {
  const payoutDoc = makePayoutDoc();
  const staffCtx = {
    _id: new mongoose.Types.ObjectId(),
    firstName: "Finance",
    surname: "Admin",
    email: "finance@munasaba.test",
    roles: ["finance_manager"],
  };

  let claimCount = 0;
  let transferCalls = [];
  mock.method(ReferralPayout, "findById", () => ({ select: async () => payoutDoc }));
  mock.method(ReferralPayout, "findOneAndUpdate", async (filter, update) => {
    claimCount++;
    if (
      payoutDoc.status !== "REQUESTED" ||
      filter["paystackTransfer.status"].$nin.includes(payoutDoc.paystackTransfer.status)
    ) {
      return null;
    }
    return applyMongoUpdate(payoutDoc, update);
  });
  mock.method(ReferralEarning, "aggregate", async () => [{ _id: null, total: 10000 }]);
  mock.method(ReferralPayout, "aggregate", async () => [{ _id: null, total: 0 }]);
  mock.method(User, "findById", () => ({
    select: () => ({
      lean: async () => ({
        _id: payoutDoc.referrer,
        firstName: "Amina",
        surname: "Bello",
        referralBankDetails: payoutDoc.bankDetails,
        referralRecipientCode: "RCP_ref_existing",
      }),
    }),
  }));
  mock.method(AdminAuditLog, "create", async (p) => p);
  mock.method(Notification, "create", async (p) => p);
  mock.method(paymentService, "getPaymentGateway", () => ({
    transferToOrganiser: async (args) => {
      transferCalls.push(args);
      await new Promise((r) => setTimeout(r, 25));
      return { transfer_code: "TRF_001", status: "pending", reference: args.reference };
    },
  }));

  const reqA = {
    params: { payoutId: String(payoutDoc._id) },
    body: { action: "INITIATE_TRANSFER" },
    user: { id: String(staffCtx._id) },
    managementStaff: staffCtx,
  };
  const reqB = { ...reqA };
  const outA = makeRes();
  const outB = makeRes();

  await Promise.all([
    settleOrRejectReferralPayout(reqA, outA.res, () => {}),
    settleOrRejectReferralPayout(reqB, outB.res, () => {}),
  ]);

  const statuses = [outA.statusCode, outB.statusCode].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409]);
  assert.equal(claimCount, 2);
  assert.equal(transferCalls.length, 1);
  assert.equal(transferCalls[0].amount, 500000);
  assert.equal(transferCalls[0].reference, `refpay_${String(payoutDoc._id).slice(-12).toLowerCase()}_a1`);
  assert.equal(payoutDoc.paystackTransfer.leaseToken, null);
  assert.equal(payoutDoc.paystackTransfer.leaseUntil, null);
  assert.equal(payoutDoc.paystackTransfer.status, "pending");
});

test("transfer 5xx leaves status pending (forcing sync), while 4xx marks failed (allowing retry with _a2)", async () => {
  const payoutDoc = makePayoutDoc();
  const staffCtx = {
    _id: new mongoose.Types.ObjectId(),
    firstName: "Finance",
    surname: "Admin",
    email: "finance@munasaba.test",
    roles: ["finance_manager"],
  };

  let mode = "4xx";
  const refs = [];
  mock.method(ReferralPayout, "findById", () => ({ select: async () => payoutDoc }));
  mock.method(ReferralPayout, "findOneAndUpdate", async (filter, update) => {
    if (filter["paystackTransfer.status"].$nin.includes(payoutDoc.paystackTransfer.status)) {
      return null;
    }
    return applyMongoUpdate(payoutDoc, update);
  });
  mock.method(ReferralEarning, "aggregate", async () => [{ _id: null, total: 10000 }]);
  mock.method(ReferralPayout, "aggregate", async () => [{ _id: null, total: 0 }]);
  mock.method(User, "findById", () => ({
    select: () => ({
      lean: async () => ({
        _id: payoutDoc.referrer,
        referralBankDetails: payoutDoc.bankDetails,
        referralRecipientCode: "RCP_ref_existing",
      }),
    }),
  }));
  mock.method(AdminAuditLog, "create", async (p) => p);
  mock.method(paymentService, "getPaymentGateway", () => ({
    transferToOrganiser: async (args) => {
      refs.push(args.reference);
      const err = new Error(mode === "4xx" ? "Invalid recipient" : "Gateway timeout");
      err.response = { status: mode === "4xx" ? 400 : 504, data: { message: err.message } };
      throw err;
    },
  }));

  const req = {
    params: { payoutId: String(payoutDoc._id) },
    body: { action: "INITIATE_TRANSFER" },
    user: { id: String(staffCtx._id) },
    managementStaff: staffCtx,
  };

  const out1 = makeRes();
  await settleOrRejectReferralPayout(req, out1.res, () => {});
  assert.equal(out1.statusCode, 400);
  assert.equal(payoutDoc.paystackTransfer.status, "failed");
  assert.equal(payoutDoc.paystackTransfer.leaseToken, null);
  assert.equal(refs[0], `refpay_${String(payoutDoc._id).slice(-12).toLowerCase()}_a1`);

  // Retry succeeds in claiming because 4xx was definitive failure, advancing to _a2.
  mode = "5xx";
  const out2 = makeRes();
  await settleOrRejectReferralPayout(req, out2.res, () => {});
  assert.equal(out2.statusCode, 502);
  assert.equal(payoutDoc.paystackTransfer.status, "pending");
  assert.equal(payoutDoc.paystackTransfer.leaseToken, null);
  assert.equal(refs[1], `refpay_${String(payoutDoc._id).slice(-12).toLowerCase()}_a2`);

  // Third attempt is blocked with 409 because ambiguous 5xx requires SYNC_TRANSFER first.
  const out3 = makeRes();
  await settleOrRejectReferralPayout(req, out3.res, () => {});
  assert.equal(out3.statusCode, 409);
  assert.equal(refs.length, 2);
});

test("manual SETTLE and REJECT return 409 while a Paystack transfer is submitting, pending, or awaiting OTP", async () => {
  const staffCtx = {
    _id: new mongoose.Types.ObjectId(),
    firstName: "Finance",
    surname: "Admin",
    email: "finance@munasaba.test",
    roles: ["finance_manager"],
  };

  for (const status of ["submitting", "pending", "otp"]) {
    const payoutDoc = makePayoutDoc({
      paystackTransfer: { status, transferCode: "TRF_x", reference: "refpay_x_a1" },
    });
    mock.method(ReferralPayout, "findById", () => ({ select: async () => payoutDoc }));

    const rejectOut = makeRes();
    await settleOrRejectReferralPayout(
      {
        params: { payoutId: String(payoutDoc._id) },
        body: { action: "REJECT", notes: "Trying to reject in-flight transfer" },
        user: { id: String(staffCtx._id) },
        managementStaff: staffCtx,
      },
      rejectOut.res,
      () => {},
    );
    assert.equal(rejectOut.statusCode, 409, `REJECT should block status=${status}`);

    const settleOut = makeRes();
    await settleOrRejectReferralPayout(
      {
        params: { payoutId: String(payoutDoc._id) },
        body: {
          action: "SETTLE",
          settlementReference: "NIP-123456",
          receiptBase64: "data:image/png;base64,AA==",
        },
        user: { id: String(staffCtx._id) },
        managementStaff: staffCtx,
      },
      settleOut.res,
      () => {},
    );
    assert.equal(settleOut.statusCode, 409, `SETTLE should block status=${status}`);

    mock.restoreAll();
  }
});

test("EVENT_TICKET referral earning starts PENDING for future event, vests on completion, and flips REFUNDED on cancellation", async () => {
  const referrerId = new mongoose.Types.ObjectId();
  const organiserId = new mongoose.Types.ObjectId();
  const eventId = new mongoose.Types.ObjectId();
  const bookingId = new mongoose.Types.ObjectId();
  const referredAt = new Date("2026-12-01T00:00:00.000Z");
  const bookingCreatedAt = new Date("2026-12-10T10:00:00.000Z");
  const futureEnd = new Date(Date.now() + 7 * 86400000);

  let storedEarning = null;
  let eventDoc = {
    _id: eventId,
    createdBy: organiserId,
    status: "LISTED",
    occurrence: 0,
    schedule: { from: new Date(Date.now() + 6 * 86400000), to: futureEnd },
  };
  let bookingDoc = {
    _id: bookingId,
    eventId,
    occurrence: 0,
    paymentStatus: "COMPLETED",
    status: "ACTIVE",
    subtotalAmount: 5000000, // ₦50,000.00 in kobo
    platformFeeAmount: 750000, // ₦7,500.00 in kobo
    currency: "NGN",
    paymentReference: "PSK_EVT_1",
    createdAt: bookingCreatedAt,
    referralQualifiedAt: bookingCreatedAt,
  };

  mock.method(EventBooking, "findById", () => ({ lean: async () => bookingDoc }));
  mock.method(Event, "findById", () => ({ select: () => ({ lean: async () => eventDoc }) }));
  mock.method(User, "findById", (id) => ({
    select: () => ({
      lean: async () =>
        String(id) === String(organiserId)
          ? { _id: organiserId, referredBy: referrerId, referredAt, createdAt: referredAt }
          : { _id: referrerId, isActive: true },
    }),
  }));
  mock.method(ReferralEarning, "findOne", async () => storedEarning);
  mock.method(ReferralEarning, "create", async (values) => {
    storedEarning = { _id: new mongoose.Types.ObjectId(), ...values };
    return storedEarning;
  });
  mock.method(ReferralEarning, "findOneAndUpdate", async (_filter, update) => {
    if (!storedEarning || storedEarning.status !== "PENDING") return null;
    storedEarning = { ...storedEarning, ...update.$set };
    return storedEarning;
  });
  mock.method(ReferralEarning, "updateOne", async (_filter, update) => {
    if (storedEarning) storedEarning = { ...storedEarning, ...update.$set };
    return { modifiedCount: 1 };
  });
  mock.method(Notification, "create", async (p) => p);

  // 1. Future event => PENDING with kobo minor units
  const created = await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId, notify: false });
  assert.equal(created.status, "PENDING");
  assert.equal(created.totalAmountMinor, 5000000);
  assert.equal(created.platformFeeAmountMinor, 750000);
  assert.equal(created.commissionAmountMinor, 75000);
  assert.equal(created.commissionAmount, 750);
  assert.equal(created.vestedAt, null);
  assert.equal(new Date(created.vestsAt).getTime(), futureEnd.getTime());

  // 2. Event completes => vests PENDING -> COMPLETED
  eventDoc = { ...eventDoc, status: "COMPLETED" };
  const vested = await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId, notify: false });
  assert.equal(vested.status, "COMPLETED");
  assert.ok(vested.vestedAt instanceof Date);

  // 3. Later refund/cancellation => flips COMPLETED -> REFUNDED
  bookingDoc = { ...bookingDoc, paymentStatus: "REFUNDED", status: "CANCELLED" };
  const refunded = await processReferralCommission({ sourceType: "EVENT_TICKET", bookingId, notify: false });
  assert.equal(refunded.status, "REFUNDED");
});

test("EVENT_CENTER_BOOKING vests on check-in or ended session and never downgrades legacy COMPLETED earnings", async () => {
  const referrerId = new mongoose.Types.ObjectId();
  const organiserId = new mongoose.Types.ObjectId();
  const venueId = new mongoose.Types.ObjectId();
  const bookingId = new mongoose.Types.ObjectId();
  const referredAt = new Date("2026-12-01T00:00:00.000Z");
  const bookingCreatedAt = new Date("2026-12-10T10:00:00.000Z");
  const futureDate = new Date(Date.now() + 5 * 86400000);

  // Direct evaluator checks
  const futureVest = evaluateReferralVesting({
    sourceType: "EVENT_CENTER_BOOKING",
    booking: {
      bookingUnit: "day",
      selectedDates: [{ date: futureDate }],
      status: "CONFIRMED",
      checkIn: { isCheckedIn: false },
    },
    listing: {},
  });
  assert.equal(futureVest.isVested, false);
  assert.ok(futureVest.vestsAt instanceof Date);

  const checkInVest = evaluateReferralVesting({
    sourceType: "EVENT_CENTER_BOOKING",
    booking: {
      bookingUnit: "day",
      selectedDates: [{ date: futureDate }],
      status: "CONFIRMED",
      checkIn: { isCheckedIn: true },
    },
    listing: {},
  });
  assert.equal(checkInVest.isVested, true);

  let storedEarning = null;
  let bookingDoc = {
    _id: bookingId,
    eventCenter: venueId,
    bookingMode: "INSTANT",
    bookingUnit: "day",
    selectedDates: [{ date: futureDate }],
    status: "ACTIVE",
    paymentStatus: "COMPLETED",
    subtotalPrice: { amount: 100000, currency: "NGN" },
    totalPrice: { amount: 100000, currency: "NGN" },
    platformFeeAmount: 15000,
    paymentReference: "PSK_VEN_1",
    createdAt: bookingCreatedAt,
    referralQualifiedAt: bookingCreatedAt,
    checkIn: { isCheckedIn: false },
  };

  mock.method(EventCenterBooking, "findById", () => ({ lean: async () => bookingDoc }));
  mock.method(EventCenter, "findById", () => ({ select: () => ({ lean: async () => ({ _id: venueId, createdBy: organiserId }) }) }));
  mock.method(User, "findById", (id) => ({
    select: () => ({
      lean: async () =>
        String(id) === String(organiserId)
          ? { _id: organiserId, referredBy: referrerId, referredAt, createdAt: referredAt }
          : { _id: referrerId, isActive: true },
    }),
  }));
  mock.method(ReferralEarning, "findOne", async () => storedEarning);
  mock.method(ReferralEarning, "create", async (values) => {
    storedEarning = { _id: new mongoose.Types.ObjectId(), ...values };
    return storedEarning;
  });
  mock.method(ReferralEarning, "findOneAndUpdate", async (_filter, update) => {
    if (!storedEarning || storedEarning.status !== "PENDING") return null;
    storedEarning = { ...storedEarning, ...update.$set };
    return storedEarning;
  });

  // 1. Future INSTANT booking => PENDING
  const pending = await processReferralCommission({ sourceType: "EVENT_CENTER_BOOKING", bookingId, notify: false });
  assert.equal(pending.status, "PENDING");
  assert.equal(pending.commissionAmountMinor, 150000);

  // 2. Guest checks in => vests PENDING -> COMPLETED
  bookingDoc = { ...bookingDoc, checkIn: { isCheckedIn: true } };
  const vested = await processReferralCommission({ sourceType: "EVENT_CENTER_BOOKING", bookingId, notify: false });
  assert.equal(vested.status, "COMPLETED");

  // 3. Legacy COMPLETED earning on a future booking is preserved (never downgraded)
  storedEarning = { _id: new mongoose.Types.ObjectId(), status: "COMPLETED" };
  bookingDoc = { ...bookingDoc, checkIn: { isCheckedIn: false } };
  const preserved = await processReferralCommission({ sourceType: "EVENT_CENTER_BOOKING", bookingId, notify: false });
  assert.equal(preserved.status, "COMPLETED");
});

test("reconcileReferrals runs fast vesting sweep for due PENDING earnings", async () => {
  const pendingBookingId = new mongoose.Types.ObjectId();
  const originalReady = mongoose.connection.collection;
  const checkpointsStub = {
    findOne: async () => null,
    updateOne: async () => ({}),
  };
  mongoose.connection.collection = () => checkpointsStub;

  let sweptQuery = null;
  let processedBookingId = null;
  mock.method(ReferralEarning, "find", (query) => {
    sweptQuery = query;
    return {
      select: () => ({
        sort: () => ({
          limit: () => ({
            lean: async () => [{ sourceType: "EVENT_CENTER_BOOKING", bookingId: pendingBookingId }],
          }),
        }),
      }),
    };
  });
  mock.method(EventCenterBooking, "findById", (id) => {
    processedBookingId = id;
    return { lean: async () => null };
  });
  mock.method(User, "find", () => ({ select: () => ({ limit: () => ({ lean: async () => [] }) }) }));
  mock.method(EventBooking, "find", () => ({
    select: () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) }),
  }));
  mock.method(EventCenterBooking, "find", () => ({
    select: () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) }),
  }));

  try {
    const result = await reconcileReferrals(10);
    assert.equal(result.failed, 0);
    assert.equal(sweptQuery.status, "PENDING");
    assert.ok(Array.isArray(sweptQuery.$or));
    assert.equal(String(processedBookingId), String(pendingBookingId));
  } finally {
    mongoose.connection.collection = originalReady;
  }
});

test("getReferralStats exposes clawbackDebt when overpaid after refund, and requestReferralPayout stores integer kobo amountMinor", async () => {
  const userId = new mongoose.Types.ObjectId().toString();

  // Downward rounding to nearest 100 kobo (₦1.00)
  assert.equal(roundDownToWholeUnitMinor(10099), 10000);
  assert.equal(roundDownToWholeUnitMinor(10000), 10000);
  assert.equal(roundDownToWholeUnitMinor(99), 0);
  assert.equal(calculateAffiliateRewardMinor(1999, 10), 100);
  assert.equal(calculateAffiliateReward(19.99, 10), 1);
  assert.equal(calculateAffiliateRewardMinor(125990, 10), 12500);
  assert.equal(calculateAffiliateReward(1259.9, 10), 125);
  assert.equal(calculateAffiliateRewardMinor(990, 10), 0);
  assert.equal(calculateAffiliateRewardMinor(750000, 10), 75000);

  mock.method(User, "findById", () => ({
    _id: userId,
    referralCode: "MNBCLAW1",
    referredBy: null,
    referralBankDetails: {
      bankName: "GTBank",
      bankCode: "058",
      accountName: "Amina Bello",
      accountNumber: "0123456789",
    },
    select: () => ({
      lean: async () => ({
        _id: userId,
        isActive: true,
        referralCode: "MNBCLAW1",
        referralBankDetails: {
          bankName: "GTBank",
          bankCode: "058",
          accountName: "Amina Bello",
          accountNumber: "0123456789",
        },
      }),
    }),
  }));
  mock.method(User, "findOneAndUpdate", () => ({ select: () => ({ lean: async () => ({ referralCode: "MNBCLAW1" }) }) }));
  mock.method(User, "find", () => ({ select: () => ({ sort: () => ({ lean: async () => [] }) }) }));
  mock.method(ReferralEarning, "aggregate", async (pipeline) => {
    const groupStage = pipeline.find((s) => s.$group);
    if (groupStage?.$group?._id === "$referredUser") return [];
    return [{ _id: null, totalEarned: 3000.25, ticketEarnings: 3000.25, venueEarnings: 0, pendingEarnings: 1000, totalTransactions: 1 }];
  });
  mock.method(ReferralEarning, "find", () => {
    const chain = { populate: () => chain, sort: () => ({ limit: () => ({ lean: async () => [] }) }) };
    return chain;
  });
  mock.method(ReferralPayout, "aggregate", async () => [{ _id: null, paidOut: 5000.5, requestedAmount: 0 }]);
  mock.method(ReferralPayout, "find", () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) }));

  const stats = await getReferralStats(userId);
  assert.equal(stats.stats.availableBalance, 0);
  assert.equal(stats.stats.unpaidBalance, 0);
  assert.equal(stats.stats.clawbackDebt, 2000.25);
  assert.equal(stats.stats.formattedClawbackDebt, "₦2,000.25");

  // Positive balance payout persists exact kobo amountMinor
  mock.restoreAll();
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
  mock.method(ReferralEarning, "aggregate", async () => [{ totalEarned: 1000.1 }]);
  mock.method(ReferralPayout, "aggregate", async () => [{ reserved: 0.05 }]);

  let createdDoc = null;
  mock.method(ReferralPayout, "create", async (doc) => {
    createdDoc = doc;
    return { _id: new mongoose.Types.ObjectId(), ...doc };
  });

  const created = await requestReferralPayout(userId, { amount: 1000.05 });
  assert.equal(created.amount, 1000.05);
  assert.equal(createdDoc.amountMinor, 100005);
});

test("referralAdjustment previewAdjustment rounds adjusted commissions DOWN to nearest 100 kobo", async () => {
  const adminId = new mongoose.Types.ObjectId();
  const earningId = new mongoose.Types.ObjectId();
  let createdAdj = null;

  mock.method(ReferralPolicy, "findOne", () => ({
    lean: async () => ({ key: "GLOBAL", scope: "GLOBAL" }),
  }));
  mock.method(ReferralEarning, "find", () => ({
    limit: () => ({
      lean: async () => [
        {
          _id: earningId,
          sourceType: "EVENT_TICKET",
          commissionPercentage: 5,
          commissionAmount: 10,
          platformFeeAmount: 1259.9, // 10% => 125.99 -> rounds DOWN to 125.00
          totalAmount: 8400,
          status: "PENDING",
        },
      ],
    }),
  }));
  mock.method(PlatformFees, "findOne", () => ({
    lean: async () => ({ eventCommission: 15, eventCenterCommission: 15 }),
  }));
  mock.method(ReferralAdjustment, "create", async (doc) => {
    createdAdj = { _id: new mongoose.Types.ObjectId(), ...doc };
    return createdAdj;
  });

  const summary = await previewAdjustment(
    {
      scopeKey: "GLOBAL",
      from: "2026-01-01T00:00:00.000Z",
      to: "2027-12-31T23:59:59.000Z",
      rate: 10,
      reason: "Test downward rounding",
    },
    adminId,
  );

  assert.equal(summary.revisedTotal, 125);
  assert.equal(createdAdj.entries[0].newAmount, 125);
});
