process.env.NODE_ENV = "test";
process.env.QR_SIGNING_SECRET = "test-only-secret";

const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const express = require("express");
const request = require("supertest");

const { evaluateBankAccountNameMatch } = require("../utils/bankAccountNameMatch");
const User = require("../models/client/user.schema");
const IdentityVerification = require("../models/client/identityVerification.schema");
const Event = require("../models/client/event.schema");
const EventCenter = require("../models/client/eventCenter.schema");
const EventCenterSettings = require("../models/management/eventCenterSettings.schema");
const PlatformFees = require("../models/management/platformFees.schema");
const AdminAuditLog = require("../models/management/adminAuditLog.schema");
const Notification = require("../models/client/notification.schema");
const emailService = require("../services/email.service");
const PaystackAdapter = require("../services/payment/adapters/paystack.adapter");
const {
  verifyAccount,
  setupSubaccount,
} = require("../controllers/client/financeDashboard.controller");
const {
  updateUserLegalIdentity,
} = require("../controllers/management/users.controller");
const { reviewKyc } = require("../controllers/management/kyc.controller");
const { updateUser } = require("../controllers/client/userProfile.controller");

afterEach(() => mock.restoreAll());

function buildApp(userId = "507f1f77bcf86cd799439011") {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: userId, roles: ["super_admin"] };
    next();
  });
  app.post("/api/finance-dashboard/verify-account", verifyAccount);
  app.post("/api/finance-dashboard/setup-subaccount", setupSubaccount);
  app.patch("/api/admin/users/:id/legal-identity", updateUserLegalIdentity);
  app.put("/api/admin/kyc/:id/review", reviewKyc);
  app.patch("/api/user-info/:id", updateUser);
  app.use((err, _req, res, _next) => {
    res.status(500).json({ message: err.message });
  });
  return app;
}

test("evaluateBankAccountNameMatch handles reversed bank order, honorifics, hyphens/apostrophes, and blocks mismatches", () => {
  assert.equal(
    evaluateBankAccountNameMatch({
      accountName: "BELLO AMINA ZAINAB",
      firstName: "Amina",
      surname: "Bello",
    }).matches,
    true,
  );
  assert.equal(
    evaluateBankAccountNameMatch({
      accountName: "MRS. AMINA O. BELLO",
      firstName: "Amina",
      surname: "Bello",
    }).matches,
    true,
  );
  assert.equal(
    evaluateBankAccountNameMatch({
      accountName: "OCONNOR MARY JANE",
      firstName: "Mary-Jane",
      surname: "O'Connor",
    }).matches,
    true,
  );
  // Same surname only (sibling/spouse) must NOT match
  assert.equal(
    evaluateBankAccountNameMatch({
      accountName: "CHUKWUEMEKA BELLO",
      firstName: "Amina",
      surname: "Bello",
    }).matches,
    false,
  );
  // Unrelated holder must NOT match
  assert.equal(
    evaluateBankAccountNameMatch({
      accountName: "JOHN OKORO",
      firstName: "Amina",
      surname: "Bello",
    }).matches,
    false,
  );
});

test("setupSubaccount re-resolves bank account on the server, ignores spoofed req.body.accountName, and allows mismatched holder names", async () => {
  const userId = "507f1f77bcf86cd799439011";
  const gatewayProto = PaystackAdapter.prototype;

  const makeUser = () => ({
    _id: new mongoose.Types.ObjectId(userId),
    firstName: "Amina",
    surname: "Bello",
    fullName: "Amina Bello",
    isIdentityVerified: true,
    vendorAccountCode: null,
    bankDetails: null,
    saveCalls: 0,
    async save() {
      this.saveCalls += 1;
      return this;
    },
  });

  // 1. Mismatched bank account holder is allowed, while ignoring spoofed req.body.accountName
  const user1 = makeUser();
  mock.method(User, "findById", () => {
    const p = Promise.resolve(user1);
    p.select = () => ({ lean: async () => user1 });
    return p;
  });
  let resolveCalls = 0;
  mock.method(gatewayProto, "resolveBankAccount", async () => {
    resolveCalls += 1;
    return {
      account_number: "0123456789",
      account_name: "JOHN OKORO",
    };
  });
  mock.method(PlatformFees, "findOne", () => ({
    lean: async () => ({ eventCenterCommission: 10 }),
  }));
  let vendorCreated = false;
  mock.method(gatewayProto, "createVendorAccount", async () => {
    vendorCreated = true;
    return { vendorCode: "ACCT_123" };
  });
  mock.method(Event, "find", () => ({ lean: async () => [] }));
  mock.method(EventCenter, "find", () => ({ lean: async () => [] }));
  mock.method(EventCenterSettings, "getSingleton", async () => ({
    publishing: { autoPublishVerifiedOwners: false },
  }));

  const app = buildApp(userId);
  const verifyMismatch = await request(app)
    .post("/api/finance-dashboard/verify-account")
    .send({ accountNumber: "0123456789", bankCode: "058" });
  assert.equal(verifyMismatch.status, 200);
  assert.equal(verifyMismatch.body.data.nameMatchesProfile, false);
  assert.equal(verifyMismatch.body.data.profileLegalName, "Amina Bello");

  const allowedMismatch = await request(app)
    .post("/api/finance-dashboard/setup-subaccount")
    .send({
      accountNumber: "0123456789",
      bankCode: "058",
      bankName: "GTBank",
      accountName: "Amina Bello", // spoofed client field must be ignored
    });
  assert.equal(allowedMismatch.status, 200);
  assert.equal(resolveCalls, 1);
  assert.equal(allowedMismatch.body.nameMatchesProfile, false);
  assert.equal(vendorCreated, true);
  assert.equal(user1.saveCalls, 1);
  assert.equal(user1.vendorAccountCode, "ACCT_123");
  assert.equal(user1.bankDetails.accountName, "JOHN OKORO");

  // 2. Matching bank account holder succeeds and stores server-resolved account_name
  mock.restoreAll();
  const user2 = makeUser();
  mock.method(User, "findById", async () => user2);
  mock.method(gatewayProto, "resolveBankAccount", async () => ({
    account_number: "0123456789",
    account_name: "BELLO AMINA ZAINAB",
  }));
  mock.method(PlatformFees, "findOne", () => ({
    lean: async () => ({ eventCenterCommission: 10 }),
  }));
  mock.method(gatewayProto, "createVendorAccount", async () => ({
    vendorCode: "ACCT_VERIFIED_1",
  }));
  mock.method(Event, "find", () => ({ lean: async () => [] }));
  mock.method(EventCenter, "find", () => ({ lean: async () => [] }));
  mock.method(EventCenterSettings, "getSingleton", async () => ({
    publishing: { autoPublishVerifiedOwners: false },
  }));

  const ok = await request(app)
    .post("/api/finance-dashboard/setup-subaccount")
    .send({
      accountNumber: "0123456789",
      bankCode: "058",
      bankName: "GTBank",
      accountName: "Spoofed Name",
    });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.nameMatchesProfile, true);
  assert.equal(user2.saveCalls, 1);
  assert.equal(user2.vendorAccountCode, "ACCT_VERIFIED_1");
  assert.equal(user2.bankDetails.accountName, "BELLO AMINA ZAINAB");
});

test("verifyAccount surfaces 429 rate-limit message while organiser setupSubaccount falls back to createVendorAccount", async () => {
  const userId = "507f1f77bcf86cd799439099";
  const userDoc = {
    _id: new mongoose.Types.ObjectId(userId),
    firstName: "Amina",
    surname: "Bello",
    fullName: "Amina Bello",
    roles: ["organiser"],
    isIdentityVerified: true,
    vendorAccountCode: null,
    bankDetails: null,
    saveCalls: 0,
    async save() {
      this.saveCalls += 1;
      return this;
    },
  };

  mock.method(User, "findById", () => {
    const p = Promise.resolve(userDoc);
    p.select = () => ({ lean: async () => userDoc });
    return p;
  });

  const rateLimitErr = Object.assign(new Error("Too Many Requests"), {
    response: { status: 429, data: { message: "Daily limit exceeded" } },
  });
  mock.method(PaystackAdapter.prototype, "resolveBankAccount", async () => {
    throw rateLimitErr;
  });
  mock.method(PlatformFees, "findOne", () => ({
    lean: async () => ({ eventCenterCommission: 10 }),
  }));
  mock.method(PaystackAdapter.prototype, "createVendorAccount", async () => ({
    vendorCode: "ACCT_FALLBACK_429",
    accountName: "ACME EVENTS LTD",
  }));
  mock.method(Event, "find", () => ({ lean: async () => [] }));
  mock.method(EventCenter, "find", () => ({ lean: async () => [] }));
  mock.method(EventCenterSettings, "getSingleton", async () => ({
    publishing: { autoPublishVerifiedOwners: false },
  }));

  const app = buildApp(userId);
  const verifyRes = await request(app)
    .post("/api/finance-dashboard/verify-account")
    .send({ accountNumber: "9999999999", bankCode: "058" });
  assert.equal(verifyRes.status, 429);
  assert.equal(verifyRes.body.message, "Daily limit exceeded");

  const setupRes = await request(app)
    .post("/api/finance-dashboard/setup-subaccount")
    .send({
      accountNumber: "9999999999",
      bankCode: "058",
      bankName: "GTBank",
    });
  assert.equal(setupRes.status, 200);
  assert.equal(setupRes.body.success, true);
  assert.equal(userDoc.vendorAccountCode, "ACCT_FALLBACK_429");
  assert.equal(userDoc.bankDetails.accountName, "ACME EVENTS LTD");
  assert.equal(userDoc.saveCalls, 1);
});

test("admin updateUserLegalIdentity preserves linked payout subaccount, logs audit diff, and dispatches notification", async () => {
  const userId = "507f1f77bcf86cd799439011";
  const userDoc = {
    _id: new mongoose.Types.ObjectId(userId),
    email: "amina@example.com",
    firstName: "Amina",
    surname: "Bello",
    dob: new Date("1995-06-15T00:00:00.000Z"),
    isIdentityVerified: true,
    vendorAccountCode: "ACCT_OLD_BELLO",
    paystackSubaccountCode: "ACCT_OLD_BELLO",
    bankDetails: {
      accountName: "BELLO AMINA",
      accountNumber: "0123456789",
      bankName: "GTBank",
      bankCode: "058",
    },
    pushTokens: [],
    notificationPreferences: { channels: { email: false, push: false } },
    saveCalls: 0,
    async save() {
      this.saveCalls += 1;
      return this;
    },
  };

  mock.method(User, "findById", () => {
    const p = Promise.resolve(userDoc);
    p.select = () => ({ lean: async () => userDoc });
    return p;
  });
  let deactivatedCode = null;
  mock.method(PaystackAdapter.prototype, "deactivateVendorAccount", async (code) => {
    deactivatedCode = code;
  });
  let supersededFilter = null;
  mock.method(IdentityVerification, "updateMany", async (filter) => {
    supersededFilter = filter;
    return { modifiedCount: 1 };
  });
  mock.method(Event, "find", () => ({ lean: async () => [] }));
  mock.method(EventCenter, "find", () => ({ lean: async () => [] }));
  mock.method(EventCenterSettings, "getSingleton", async () => ({
    publishing: { autoPublishVerifiedOwners: false },
  }));
  let auditPayload = null;
  mock.method(AdminAuditLog, "create", async (payload) => {
    auditPayload = payload;
    return payload;
  });
  let createdNotification = null;
  mock.method(Notification, "create", async (payload) => {
    createdNotification = payload;
    return { _id: new mongoose.Types.ObjectId(), ...payload, async save() { return this; } };
  });
  mock.method(emailService, "sendEmail", async () => ({ id: "email_1" }));

  const app = buildApp(userId);

  // Missing reason -> 400
  const missingReason = await request(app)
    .patch(`/api/admin/users/${userId}/legal-identity`)
    .send({ firstName: "Zainab", surname: "Yusuf", reason: "ok" });
  assert.equal(missingReason.status, 400);
  assert.equal(userDoc.saveCalls, 0);

  // Valid correction to a name that no longer matches BELLO AMINA keeps linked payout account intact
  const updated = await request(app)
    .patch(`/api/admin/users/${userId}/legal-identity`)
    .send({
      firstName: "Zainab",
      surname: "Yusuf",
      reason: "Verified official name-change order on support ticket #402",
      requireReverification: true,
    });

  assert.equal(updated.status, 200);
  assert.equal(updated.body.data.payoutUnlinked, false);
  assert.equal(deactivatedCode, null);
  assert.equal(userDoc.firstName, "Zainab");
  assert.equal(userDoc.surname, "Yusuf");
  assert.equal(userDoc.vendorAccountCode, "ACCT_OLD_BELLO");
  assert.equal(userDoc.bankDetails.accountName, "BELLO AMINA");
  assert.equal(userDoc.isIdentityVerified, false);
  assert.deepEqual(supersededFilter, {
    userId: userDoc._id,
    status: { $in: ["pending", "approved"] },
  });
  assert.equal(auditPayload.action, "USER_LEGAL_IDENTITY_UPDATED");
  assert.equal(auditPayload.metadata.payoutUnlinked, false);
  assert.equal(createdNotification.type, "LEGAL_IDENTITY_UPDATED");
  assert.equal(createdNotification.referenceType, "User");
  assert.equal(createdNotification.data.payoutUnlinked, false);
});

test("reviewKyc dispatches KYC_APPROVED / KYC_REJECTED notification and phone edit triggers listing sync", async () => {
  const userId = "507f1f77bcf86cd799439011";
  const kycId = "507f1f77bcf86cd799439022";
  const verificationDoc = {
    _id: new mongoose.Types.ObjectId(kycId),
    userId: new mongoose.Types.ObjectId(userId),
    status: "pending",
    submittedIdentity: { firstName: "Amina", surname: "Bello", dob: null },
    async save() {
      return this;
    },
  };

  mock.method(IdentityVerification, "findById", async () => verificationDoc);
  mock.method(User, "findByIdAndUpdate", async () => ({}));
  mock.method(User, "findById", () => ({
    select: () => ({
      lean: async () => ({
        _id: userId,
        firstName: "Amina",
        surname: "Bello",
        email: "amina@example.com",
        pushTokens: [],
        notificationPreferences: { channels: { email: false, push: false } },
      }),
    }),
  }));
  mock.method(Event, "find", () => ({ lean: async () => [] }));
  mock.method(EventCenter, "find", () => ({ lean: async () => [] }));
  mock.method(EventCenterSettings, "getSingleton", async () => ({
    publishing: { autoPublishVerifiedOwners: false },
  }));
  mock.method(AdminAuditLog, "create", async () => ({}));

  const notifications = [];
  mock.method(Notification, "create", async (payload) => {
    const doc = new Notification(payload);
    assert.equal(doc.validateSync(), undefined);
    notifications.push(payload);
    return { _id: new mongoose.Types.ObjectId(), ...payload, async save() { return this; } };
  });

  const app = buildApp(userId);
  const reviewRes = await request(app)
    .put(`/api/admin/kyc/${kycId}/review`)
    .send({ status: "REJECTED", rejectionReason: "ID photo is blurry" });

  assert.equal(reviewRes.status, 200);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].type, "KYC_REJECTED");
  assert.equal(notifications[0].referenceType, "IdentityVerification");
  assert.equal(notifications[0].data.screen, "IdentityVerification");

  // Verify phone change resets isPhoneVerified and triggers listing sync
  mock.restoreAll();
  let eventSyncQueried = false;
  let venueSyncQueried = false;
  const profileUser = {
    _id: new mongoose.Types.ObjectId(userId),
    email: "amina@example.com",
    firstName: "Amina",
    surname: "Bello",
    phoneNumber: "+2348011111111",
    isPhoneVerified: true,
    phoneVerifiedAt: new Date(),
    isIdentityVerified: true,
    roles: ["organiser"],
    async save() {
      return this;
    },
  };
  mock.method(User, "findById", () => {
    const p = Promise.resolve(profileUser);
    p.exec = async () => profileUser;
    return p;
  });
  mock.method(Event, "find", () => ({
    lean: async () => {
      eventSyncQueried = true;
      return [];
    },
  }));
  mock.method(EventCenter, "find", () => ({
    lean: async () => {
      venueSyncQueried = true;
      return [];
    },
  }));
  mock.method(EventCenterSettings, "getSingleton", async () => ({
    publishing: { autoPublishVerifiedOwners: false },
  }));

  const patchRes = await request(app)
    .patch(`/api/user-info/${userId}`)
    .send({ phoneNumber: "+2348022222222" });

  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.body.user.isPhoneVerified, false);
  assert.equal(eventSyncQueried, true);
  assert.equal(venueSyncQueried, true);
});
