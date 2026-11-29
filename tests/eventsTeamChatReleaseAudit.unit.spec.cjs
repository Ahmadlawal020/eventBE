process.env.NODE_ENV = "test";
process.env.QR_SIGNING_SECRET =
  process.env.QR_SIGNING_SECRET || "test-only-qr-secret-for-unit-spec-32b";
process.env.ACCESS_TOKEN_SECRET =
  process.env.ACCESS_TOKEN_SECRET || "test-only-access-secret-for-unit-spec-32b";
process.env.REFRESH_TOKEN_SECRET =
  process.env.REFRESH_TOKEN_SECRET || "test-only-refresh-secret-for-unit-spec-32b";

const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const request = require("supertest");

const Event = require("../models/client/event.schema");
const User = require("../models/client/user.schema");
const UserEventTicket = require("../models/client/userEventTicket.schema");
const Conversation = require("../models/client/conversation.schema");
const IdentityVerification = require("../models/client/identityVerification.schema");
const TicketTransferRequest = require("../models/client/ticketTransferRequest.schema");
const EventSettings = require("../models/management/eventSettings.schema");
const EventCenter = require("../models/client/eventCenter.schema");
const EventCenterSettings = require("../models/management/eventCenterSettings.schema");
const AdminAuditLog = require("../models/management/adminAuditLog.schema");
const Notification = require("../models/client/notification.schema");

const userEventTicketController = require("../controllers/client/userEventTicket.controller");
const eventController = require("../controllers/client/event.controller");
const messageController = require("../controllers/client/message.controller");
const kycAdminController = require("../controllers/management/kyc.controller");
const transfersAdminController = require("../controllers/management/transfers.controller");

function createRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    set(key, val) {
      this.headers[key] = val;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

function chainQuery(value) {
  const q = {
    session: () => q,
    select: () => q,
    populate: () => q,
    sort: () => q,
    skip: () => q,
    limit: () => q,
    lean: async () => value,
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
  };
  return q;
}

test("validateTicket passes valid event ObjectId to recordEventActivity (SCAN_REJECTED) on duplicate scan", async (t) => {
  t.after(() => mock.restoreAll());
  const staffId = new mongoose.Types.ObjectId();
  const eventId = new mongoose.Types.ObjectId();

  let findCall = 0;
  mock.method(UserEventTicket, "findOne", () => {
    findCall += 1;
    if (findCall === 1) {
      return chainQuery({ _id: new mongoose.Types.ObjectId(), eventId });
    }
    return chainQuery({
      _id: new mongoose.Types.ObjectId(),
      eventId,
      status: "REDEEMED",
      redeemedAt: new Date("2026-11-27T10:00:00Z"),
      ticketName: "VIP Pass",
    });
  });
  mock.method(Event, "findById", () =>
    chainQuery({ _id: eventId, createdBy: staffId, status: "LISTED" }),
  );
  mock.method(require("../services/eventEntry.service"), "checkInEventTicket", async () => null);

  let recordedActivity = null;
  mock.method(require("../services/recordAudit.service"), "recordEventActivity", async (payload) => {
    recordedActivity = payload;
  });

  const req = { user: { id: String(staffId) }, body: { ticketNumber: "MNB-DUP-1001" } };
  const res = createRes();
  await userEventTicketController.validateTicket(req, res);

  assert.equal(res.statusCode, 409);
  assert.ok(recordedActivity);
  assert.equal(String(recordedActivity.event), String(eventId));
  assert.equal(recordedActivity.action, "SCAN_REJECTED");
  assert.equal(recordedActivity.reason, "DUPLICATE_ENTRY");
});

test("createEvent logs EVENT_CREATED and getEvents excludes moderation UNLISTED/CANCELLED events", async (t) => {
  t.after(() => mock.restoreAll());
  const ownerId = new mongoose.Types.ObjectId();
  mock.method(mongoose.connection, "transaction", (fn) => fn({}));
  mock.method(EventSettings, "findOneAndUpdate", () =>
    chainQuery(new EventSettings()),
  );
  mock.method(require("../services/management/geography.service"), "settingsFor", async () => ({
    values: {
      defaultTimezone: "Africa/Lagos",
      defaultCurrency: "NGN",
      onSiteTicketsEnabled: true,
      maxTicketsPerOrder: 10,
    },
  }));
  mock.method(require("../services/eventMedia.service"), "attachMedia", async () => {});
  mock.method(Event.prototype, "save", async function () {
    return this;
  });

  const activities = [];
  mock.method(require("../services/recordAudit.service"), "recordEventActivity", async (payload) => {
    activities.push(payload);
  });

  const req = {
    user: { id: String(ownerId) },
    body: {
      isDraft: true,
      title: "Lagos Tech Summit",
      eventType: "Conference",
      schedule: {
        from: "2027-03-10T09:00:00.000Z",
        to: "2027-03-10T17:00:00.000Z",
      },
    },
  };
  const res = createRes();
  await eventController.createEvent(req, res);
  assert.equal(res.statusCode, 201);
  assert.equal(activities.length, 1);
  assert.equal(activities[0].action, "EVENT_CREATED");

  let findFilter = null;
  let countFilter = null;
  mock.method(Event, "find", (filter) => {
    findFilter = filter;
    return chainQuery([]);
  });
  mock.method(Event, "countDocuments", async (filter) => {
    countFilter = filter;
    return 0;
  });

  const listRes = createRes();
  await eventController.getEvents({ query: {} }, listRes);
  assert.equal(listRes.statusCode, 200);
  assert.deepEqual(findFilter["moderation.status"], { $nin: ["UNLISTED", "CANCELLED"] });
  assert.deepEqual(countFilter["moderation.status"], { $nin: ["UNLISTED", "CANCELLED"] });
});

test("sendMessage rejects blank messages (400) and blocks non-participant IDOR into existing conversations (403)", async (t) => {
  t.after(() => mock.restoreAll());
  const attackerId = new mongoose.Types.ObjectId();
  const guestId = new mongoose.Types.ObjectId();
  const hostId = new mongoose.Types.ObjectId();
  const convId = new mongoose.Types.ObjectId();
  const eventId = new mongoose.Types.ObjectId();

  // 1. Blank content -> 400
  const blankRes = createRes();
  await messageController.sendMessage(
    { user: { id: String(attackerId) }, body: { content: "   ", conversationId: String(convId) } },
    blankRes,
  );
  assert.equal(blankRes.statusCode, 400);

  // 2. Non-participant non-representative posting to conversationId -> 403
  mock.method(Conversation, "findById", async () => ({
    _id: convId,
    participants: [guestId, hostId],
    contextType: "Event",
    contextId: eventId,
  }));
  mock.method(Event, "findById", async () => ({
    _id: eventId,
    createdBy: hostId,
  }));
  const StaffInvitation = require("../models/client/staffInvitation.schema");
  const CoOrganiserInvitation = require("../models/client/coOrganiserInvitation.schema");
  mock.method(StaffInvitation, "findOne", async () => null);
  mock.method(CoOrganiserInvitation, "findOne", async () => null);

  const idorRes = createRes();
  await messageController.sendMessage(
    {
      user: { id: String(attackerId) },
      body: { content: "Unauthorized snooping", conversationId: String(convId) },
    },
    idorRes,
  );
  assert.equal(idorRes.statusCode, 403);
  assert.match(idorRes.body?.message || "", /not authorized/i);
});

test("reviewKyc rejects cancelled/superseded requests (409) and syncs listings on rejection", async (t) => {
  t.after(() => mock.restoreAll());
  const kycId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const staffId = new mongoose.Types.ObjectId();

  // 1. Cancelled verification cannot be reviewed -> 409
  mock.method(IdentityVerification, "findById", async () => ({
    _id: kycId,
    userId,
    status: "cancelled",
  }));
  const cancelledRes = createRes();
  await kycAdminController.reviewKyc(
    { params: { id: String(kycId) }, body: { status: "VERIFIED" }, user: { id: String(staffId) } },
    cancelledRes,
    (err) => {
      throw err;
    },
  );
  assert.equal(cancelledRes.statusCode, 409);

  // 2. Rejected KYC syncs listings down to ACTION_REQUIRED
  IdentityVerification.findById.mock.mockImplementation(async () => ({
    _id: kycId,
    userId,
    status: "pending",
    submittedIdentity: { firstName: "Amina", surname: "Bello" },
    async save() {
      return this;
    },
  }));
  mock.method(User, "findByIdAndUpdate", async () => ({}));
  mock.method(User, "findById", () =>
    chainQuery({
      _id: userId,
      firstName: "Amina",
      surname: "Bello",
      email: "amina@example.com",
      isIdentityVerified: false,
    }),
  );
  let syncedOnRejection = false;
  mock.method(Event, "find", () => {
    syncedOnRejection = true;
    return chainQuery([]);
  });
  mock.method(EventCenter, "find", () => chainQuery([]));
  mock.method(EventSettings, "getSingleton", async () => ({
    publishing: { autoPublishVerifiedOrganisers: false },
  }));
  mock.method(EventCenterSettings, "getSingleton", async () => ({
    publishing: { autoPublishVerifiedOwners: false },
  }));
  mock.method(AdminAuditLog, "create", async () => ({}));
  mock.method(Notification, "create", async () => ({
    _id: new mongoose.Types.ObjectId(),
    save: async function () {
      return this;
    },
  }));

  const rejectRes = createRes();
  await kycAdminController.reviewKyc(
    {
      params: { id: String(kycId) },
      body: { status: "REJECTED", rejectionReason: "Expired ID card" },
      user: { id: String(staffId) },
      managementStaff: { _id: staffId, firstName: "Ops", surname: "Admin", email: "ops@munasaba.com", roles: ["admin"] },
    },
    rejectRes,
    (err) => {
      throw err;
    },
  );
  assert.equal(rejectRes.statusCode, 200);
  assert.equal(syncedOnRejection, true);
});

test("admin cancelTransfer notifies both sender and recipient of TICKET_TRANSFER_CANCELLED", async (t) => {
  t.after(() => mock.restoreAll());
  const transferId = new mongoose.Types.ObjectId();
  const senderId = new mongoose.Types.ObjectId();
  const recipientId = new mongoose.Types.ObjectId();
  const ticketId = new mongoose.Types.ObjectId();

  const doc = {
    _id: transferId,
    sender: senderId,
    recipient: recipientId,
    ticketId,
    ticketCategory: "USER_EVENT",
    status: "PENDING",
    async save() {
      return this;
    },
    toObject() {
      return { ...this };
    },
  };
  mock.method(TicketTransferRequest, "findById", async () => doc);
  mock.method(UserEventTicket, "findById", () =>
    chainQuery({ _id: ticketId, ticketNumber: "MNB-101" }),
  );
  mock.method(require("../services/management/adminAudit.service"), "recordAdminAction", async () => {});

  const sentNotices = [];
  mock.method(require("../services/notification"), "dispatchNotification", async (payload) => {
    sentNotices.push(payload);
  });

  const req = {
    params: { id: String(transferId) },
    body: { reason: "Dispute resolution" },
    user: { id: String(new mongoose.Types.ObjectId()) },
  };
  const res = createRes();
  await transfersAdminController.cancelTransfer(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(sentNotices.length, 2);
  assert.ok(sentNotices.some((n) => String(n.recipient) === String(senderId)));
  assert.ok(sentNotices.some((n) => String(n.recipient) === String(recipientId)));
  assert.ok(sentNotices.every((n) => n.type === "TICKET_TRANSFER_CANCELLED"));
});

test("app JSON body limit allows 8mb receipts on admin settlement routes while enforcing 100kb on general routes", async () => {
  const app = require("../app");
  const largePayload = { receiptImage: "x".repeat(250 * 1024) };

  const receiptRes = await request(app)
    .post("/api/admin/referrals/payouts/507f1f77bcf86cd799439011/settle")
    .send(largePayload);
  // Must pass body parser (reach auth middleware -> 401/403), NOT 413 Payload Too Large
  assert.notEqual(receiptRes.status, 413);
  assert.ok([401, 403].includes(receiptRes.status));

  const generalRes = await request(app)
    .post("/api/auth/check-user")
    .send(largePayload);
  assert.equal(generalRes.status, 413);
});

test("financeDashboard.controller contains no mojibake Naira symbol and formats weeklyTrends cleanly", async (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const controllerPath = require.resolve("../controllers/client/financeDashboard.controller");
  t.after(() => {
    delete require.cache[controllerPath];
    mock.restoreAll();
  });
  const controllerSource = fs.readFileSync(controllerPath, "utf8");
  assert.equal(controllerSource.includes("\u00E2\u201A\u00A6"), false);

  const organiserId = new mongoose.Types.ObjectId();
  mock.method(
    require("../services/organiserFinanceContext.service"),
    "loadOrganiserFinanceContext",
    async () => ({
      user: { _id: organiserId, bankDetails: null, vendorAccountCode: null },
      userEvents: [],
      ownedVenues: [],
      eventMap: new Map(),
      venueNameById: new Map(),
      directBookings: [],
      eventMoneyData: {
        breakdown: [],
        period: () => [{ currency: "NGN", netReceipts: 5000 }],
      },
      venueMoneyData: {
        breakdown: [],
        currencies: [],
        bookings: [],
        allOperations: [],
        period: () => [{ currency: "NGN", netReceipts: 145000 }],
      },
      payoutRecords: [],
      expenses: [],
      populatedVenueBookings: [],
      populatedEventBookings: [],
      populatedVenueRefunds: [],
      populatedEventRefunds: [],
    }),
  );

  delete require.cache[controllerPath];
  const financeDashboardController = require("../controllers/client/financeDashboard.controller");

  const res = createRes();
  await financeDashboardController.getFinanceStats(
    { user: { id: String(organiserId) } },
    res,
  );
  assert.equal(res.statusCode, 200);
  const trends = res.body?.data?.weeklyTrends || [];
  assert.equal(trends.length, 7);
  for (const item of trends) {
    assert.ok(String(item.value).startsWith("\u20A6"));
    assert.equal(String(item.value).includes("\u00E2\u201A\u00A6"), false);
  }
  assert.equal(trends[0].value, "\u20A6150k");
});
