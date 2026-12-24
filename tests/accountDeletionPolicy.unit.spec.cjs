process.env.NODE_ENV = "test";
process.env.QR_SIGNING_SECRET = "test-only-secret";

const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const request = require("supertest");

const User = require("../models/client/user.schema");
const Event = require("../models/client/event.schema");
const EventCenter = require("../models/client/eventCenter.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const UserEventTicket = require("../models/client/userEventTicket.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const EventRefund = require("../models/client/eventRefund.schema");
const EventCenterRefund = require("../models/client/eventCenterRefund.schema");
const VenuePayout = require("../models/client/venuePayout.schema");
const EventPayout = require("../models/client/eventPayout.schema");
const TicketTransferRequest = require("../models/client/ticketTransferRequest.schema");
const IdentityVerification = require("../models/client/identityVerification.schema");
const ReferralEarning = require("../models/client/referralEarning.schema");
const ReferralPayout = require("../models/client/referralPayout.schema");
const emailService = require("../services/email.service");
const {
  evaluateUserAccountClosure,
  evaluateMerchantAccountClosure,
} = require("../services/accountClosure.service");

afterEach(() => mock.restoreAll());

function mockZeroDefaults() {
  mock.method(Event, "countDocuments", async () => 0);
  mock.method(Event, "find", () => ({ distinct: async () => [] }));
  mock.method(Event, "deleteMany", async () => ({ deletedCount: 0 }));
  mock.method(EventCenter, "countDocuments", async () => 0);
  mock.method(EventCenter, "updateMany", async () => ({ modifiedCount: 0 }));
  mock.method(EventBooking, "countDocuments", async () => 0);
  mock.method(UserEventTicket, "countDocuments", async () => 0);
  mock.method(EventCenterBooking, "countDocuments", async () => 0);
  mock.method(EventRefund, "countDocuments", async () => 0);
  mock.method(EventCenterRefund, "countDocuments", async () => 0);
  mock.method(VenuePayout, "countDocuments", async () => 0);
  mock.method(EventPayout, "countDocuments", async () => 0);
  mock.method(TicketTransferRequest, "countDocuments", async () => 0);
  mock.method(TicketTransferRequest, "updateMany", async () => ({ modifiedCount: 0 }));
  mock.method(IdentityVerification, "updateMany", async () => ({ modifiedCount: 0 }));
  mock.method(ReferralEarning, "aggregate", async () => []);
  mock.method(ReferralPayout, "aggregate", async () => []);
}

function mockUser(overrides = {}) {
  return {
    _id: "user-1",
    email: "buyer@example.com",
    firstName: "Amina",
    surname: "Bello",
    profilePicture: { url: null, publicId: null },
    sessionVersion: 1,
    merchantProfile: { status: "ACTIVE" },
    save: async function () {
      this._saved = true;
      return this;
    },
    ...overrides,
  };
}

test("regular client with upcoming tickets and open buyer refund gets warnings (NOT blocked) and optional ticket email", async () => {
  mockZeroDefaults();

  mock.method(UserEventTicket, "countDocuments", async (filter) =>
    filter.owner === "user-1" ? 2 : 0,
  );
  mock.method(EventRefund, "countDocuments", async (filter) =>
    filter.buyer === "user-1" ? 1 : 0,
  );
  mock.method(TicketTransferRequest, "countDocuments", async () => 1);

  const user = mockUser();
  const evaluation = await evaluateUserAccountClosure(user);
  assert.equal(evaluation.canDelete, true);
  assert.deepEqual(evaluation.blockers, []);
  assert.equal(evaluation.summary.upcomingEventTickets, 2);
  assert.equal(evaluation.summary.openBuyerRefunds, 1);
  assert.equal(evaluation.summary.pendingTransfers, 1);
  assert.equal(evaluation.warnings.length, 3);

  // Test DELETE endpoint with sendTicketsToEmail: true
  const emailsSent = [];
  mock.method(emailService, "sendEmail", async (payload) => {
    emailsSent.push(payload);
    return { id: "mail-1" };
  });
  mock.method(UserEventTicket, "find", () => ({
    populate: () => ({
      lean: async () => [
        {
          ticketName: "VIP",
          ticketNumber: "MNB-100",
          qrPayload: "MNB-100-SIG",
          eventId: { title: "Abuja Music Fest", location: { city: "Abuja" } },
          validSchedule: { from: new Date("2027-01-10T18:00:00Z") },
        },
      ],
    }),
  }));
  mock.method(EventCenterBooking, "find", () => ({
    select: () => ({ lean: async () => [] }),
  }));
  mock.method(User, "findById", () => ({ exec: async () => user }));

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: "user-1" };
    next();
  });
  app.delete(
    "/api/user-info/:id",
    require("../controllers/client/userProfile.controller").deleteUserAccount,
  );

  const res = await request(app)
    .delete("/api/user-info/user-1")
    .send({ sendTicketsToEmail: true });

  assert.equal(res.status, 200);
  assert.equal(res.body.closed, true);
  assert.equal(res.body.emailedTicketCount, 1);
  assert.equal(user.isActive, false);
  assert.match(user.email, /^deleted\+user-1@closed\.munasaba\.local$/);
});

test("organiser with unlisted event holding upcoming buyer tickets is strictly blocked", async () => {
  mockZeroDefaults();
  mock.method(Event, "find", () => ({ distinct: async () => ["evt-unlisted"] }));
  mock.method(UserEventTicket, "countDocuments", async (filter) =>
    filter.eventId ? 3 : 0,
  );

  const evaluation = await evaluateUserAccountClosure(mockUser());
  assert.equal(evaluation.canDelete, false);
  assert.ok(evaluation.blockers.some((b) => /buyer tickets/i.test(b)));
});

test("organiser with unsettled EventPayout or open organiser refund is strictly blocked", async () => {
  mockZeroDefaults();
  mock.method(EventPayout, "countDocuments", async () => 1);
  mock.method(EventCenterRefund, "countDocuments", async (filter) =>
    filter.organiser ? 1 : 0,
  );

  const evaluation = await evaluateUserAccountClosure(mockUser());
  assert.equal(evaluation.canDelete, false);
  assert.ok(evaluation.blockers.some((b) => /payouts/i.test(b)));
  assert.ok(evaluation.blockers.some((b) => /refunds owed/i.test(b)));
});

test("merchant closure allows clean account and blocks account with pending merchant sales", async () => {
  mockZeroDefaults();
  const cleanUser = mockUser();
  const cleanEval = await evaluateMerchantAccountClosure(cleanUser);
  assert.equal(cleanEval.canDelete, true);

  mock.method(EventBooking, "countDocuments", async (filter) =>
    filter.issuedBy ? 1 : 0,
  );
  const blockedEval = await evaluateMerchantAccountClosure(mockUser());
  assert.equal(blockedEval.canDelete, false);
  assert.ok(blockedEval.blockers.some((b) => /merchant ticket sales/i.test(b)));
});

test("client with unpaid referral balance and open payout request gets non-blocking warnings", async () => {
  mockZeroDefaults();
  mock.method(ReferralEarning, "aggregate", async () => [{ _id: null, total: 12500 }]);
  mock.method(ReferralPayout, "aggregate", async () => [
    { _id: null, paid: 2500, openCount: 1 },
  ]);

  const user = mockUser({ _id: "507f1f77bcf86cd799439011" });
  const evaluation = await evaluateUserAccountClosure(user);
  assert.equal(evaluation.canDelete, true);
  assert.deepEqual(evaluation.blockers, []);
  assert.equal(evaluation.summary.unpaidReferralBalance, 10000);
  assert.equal(evaluation.summary.openReferralPayoutRequests, 1);
  assert.ok(evaluation.warnings.some((w) => /pending referral payout request/i.test(w)));
  assert.ok(evaluation.warnings.some((w) => /unpaid referral earnings/i.test(w)));
});
