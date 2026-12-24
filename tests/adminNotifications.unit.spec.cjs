process.env.NODE_ENV = "test";
process.env.QR_SIGNING_SECRET = "test-only-secret";

const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const Event = require("../models/client/event.schema");
const EventCenter = require("../models/client/eventCenter.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const ListingReport = require("../models/client/listingReport.schema");
const IdentityVerification = require("../models/client/identityVerification.schema");
const VenuePayout = require("../models/client/venuePayout.schema");
const EventPayout = require("../models/client/eventPayout.schema");
const EventRefund = require("../models/client/eventRefund.schema");
const EventCenterRefund = require("../models/client/eventCenterRefund.schema");
const TicketVoidReview = require("../models/client/ticketVoidReview.schema");
const OperationalAlert = require("../models/client/operationalAlert.schema");
const Conversation = require("../models/client/conversation.schema");
const geo = require("../services/management/geography.service");

const { getAdminNotifications } = require("../controllers/management/dashboard.controller");

afterEach(() => mock.restoreAll());

function createRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

function mockAllZeroCounts(captures = {}) {
  const keys = [
    "Event",
    "EventCenter",
    "ListingReport",
    "IdentityVerification",
    "VenuePayout",
    "EventPayout",
    "EventBooking",
    "EventCenterBooking",
    "EventRefund",
    "EventCenterRefund",
    "TicketVoidReview",
    "OperationalAlert",
    "Conversation",
  ];
  for (const k of keys) captures[k] = [];
  const record = (name, fn) => async (filter) => {
    captures[name].push(filter);
    return fn ? fn(filter) : 0;
  };
  mock.method(Event, "countDocuments", record("Event"));
  mock.method(EventCenter, "countDocuments", record("EventCenter"));
  mock.method(ListingReport, "countDocuments", record("ListingReport"));
  mock.method(IdentityVerification, "countDocuments", record("IdentityVerification"));
  mock.method(VenuePayout, "countDocuments", record("VenuePayout"));
  mock.method(EventPayout, "countDocuments", record("EventPayout"));
  mock.method(EventBooking, "countDocuments", record("EventBooking"));
  mock.method(EventCenterBooking, "countDocuments", record("EventCenterBooking"));
  mock.method(EventRefund, "countDocuments", record("EventRefund"));
  mock.method(EventCenterRefund, "countDocuments", record("EventCenterRefund"));
  mock.method(TicketVoidReview, "countDocuments", record("TicketVoidReview"));
  mock.method(OperationalAlert, "countDocuments", record("OperationalAlert"));
  mock.method(Conversation, "countDocuments", record("Conversation"));
}

test("getAdminNotifications fixes OperationalAlert, Support, Moderation, Munasaba Verified, Payouts, and Exceptions queries", async () => {
  const captures = {};
  mock.method(geo, "isGlobal", () => true);
  mockAllZeroCounts(captures);

  mock.method(Event, "countDocuments", async (filter) => {
    captures.Event.push(filter);
    const str = JSON.stringify(filter);
    if (str.includes("munasabaVerification")) return 2;
    return 3;
  });
  mock.method(EventCenter, "countDocuments", async (filter) => {
    captures.EventCenter.push(filter);
    const str = JSON.stringify(filter);
    if (str.includes("munasabaVerification")) return 1;
    return 1;
  });
  mock.method(ListingReport, "countDocuments", async (filter) => {
    captures.ListingReport.push(filter);
    return filter.severity === "CRITICAL" ? 1 : 2;
  });
  mock.method(OperationalAlert, "countDocuments", async (filter) => {
    captures.OperationalAlert.push(filter);
    return 4;
  });
  mock.method(VenuePayout, "countDocuments", async (filter) => {
    captures.VenuePayout.push(filter);
    return 1;
  });
  mock.method(EventPayout, "countDocuments", async (filter) => {
    captures.EventPayout.push(filter);
    return 2;
  });
  mock.method(EventBooking, "countDocuments", async (filter) => {
    captures.EventBooking.push(filter);
    return 1;
  });
  mock.method(EventCenterBooking, "countDocuments", async (filter) => {
    captures.EventCenterBooking.push(filter);
    if (filter.paymentResolutionRequired) return 2;
    if (filter["rescheduleRequest.status"]) return 3;
    return 0;
  });
  mock.method(Conversation, "countDocuments", async (filter) => {
    captures.Conversation.push(filter);
    return 5;
  });
  mock.method(IdentityVerification, "countDocuments", async (filter) => {
    captures.IdentityVerification.push(filter);
    return 6;
  });

  const res = createRes();
  await getAdminNotifications(
    {
      query: {},
      headers: {},
      managementStaff: { roles: ["super_admin"], dataRestrictions: [] },
    },
    res,
  );

  assert.equal(res.statusCode, 200);
  const { notifications, summary, generatedAt } = res.body.data;
  assert.ok(generatedAt);

  // OperationalAlert uses deliveredAt: null and excludes canary
  assert.deepEqual(captures.OperationalAlert[0], {
    deliveredAt: null,
    canary: { $ne: true },
  });

  // Support conversations only count unanswered tickets
  assert.deepEqual(captures.Conversation[0], {
    contextType: "Support",
    isReplied: false,
  });

  // Moderation uses moderation.status PENDING + archivedAt: null (never PENDING_REVIEW)
  const modEventQuery = captures.Event.find(
    (f) => !JSON.stringify(f).includes("munasabaVerification"),
  );
  assert.ok(modEventQuery);
  assert.equal(modEventQuery.archivedAt, null);
  assert.ok(!JSON.stringify(modEventQuery).includes("PENDING_REVIEW"));
  assert.ok(JSON.stringify(modEventQuery).includes('"moderation.status":"PENDING"'));

  // Sorted critical -> warning -> info, descending count within same severity
  const ranks = { critical: 0, warning: 1, info: 2 };
  for (let i = 1; i < notifications.length; i++) {
    const prev = notifications[i - 1];
    const curr = notifications[i];
    const prevRank = ranks[prev.severity];
    const currRank = ranks[curr.severity];
    assert.ok(
      prevRank < currRank || (prevRank === currRank && prev.count >= curr.count),
      `Expected ${prev.id} before ${curr.id}`,
    );
  }

  const byId = Object.fromEntries(notifications.map((n) => [n.id, n]));
  assert.equal(byId["operational-alerts"].count, 4);
  assert.equal(byId["payment-exceptions"].count, 3);
  assert.equal(byId["failed-payouts"].count, 3);
  assert.equal(byId["listing-reports"].severity, "critical");
  assert.equal(byId["moderation-queue"].count, 4);
  assert.equal(byId["munasaba-verification"].count, 3);
  assert.equal(byId["support-threads"].count, 5);
  assert.equal(byId["pending-kyc"].count, 6);
  assert.equal(byId["pending-reschedules"].count, 3);

  assert.equal(summary.totalQueues, notifications.length);
  assert.equal(summary.totalItems, 33);
  assert.equal(summary.critical, 4);
  assert.equal(summary.warning, 2);
  assert.equal(summary.info, 3);
});

test("getAdminNotifications enforces dataRestrictions and allows compliance_auditor oversight", async () => {
  const captures = {};
  mock.method(geo, "isGlobal", () => true);
  mockAllZeroCounts(captures);

  mock.method(OperationalAlert, "countDocuments", async (f) => {
    captures.OperationalAlert.push(f);
    return 2;
  });
  mock.method(IdentityVerification, "countDocuments", async (f) => {
    captures.IdentityVerification.push(f);
    return 4;
  });
  mock.method(EventCenterBooking, "countDocuments", async (f) => {
    captures.EventCenterBooking.push(f);
    return f["rescheduleRequest.status"] ? 1 : 0;
  });

  // Restricted super_admin: finance & KYC suppressed
  const restrictedRes = createRes();
  await getAdminNotifications(
    {
      query: {},
      headers: {},
      managementStaff: {
        roles: ["super_admin"],
        dataRestrictions: ["financial_data", "identity_documents"],
      },
    },
    restrictedRes,
  );
  assert.equal(restrictedRes.statusCode, 200);
  const restrictedIds = restrictedRes.body.data.notifications.map((n) => n.id);
  assert.ok(!restrictedIds.includes("operational-alerts"));
  assert.ok(!restrictedIds.includes("pending-kyc"));
  assert.deepEqual(restrictedIds, ["pending-reschedules"]);

  // Compliance auditor: sees finance, KYC, and operational alerts
  const auditorRes = createRes();
  await getAdminNotifications(
    {
      query: {},
      headers: {},
      managementStaff: { roles: ["compliance_auditor"], dataRestrictions: [] },
    },
    auditorRes,
  );
  assert.equal(auditorRes.statusCode, 200);
  const auditorIds = auditorRes.body.data.notifications.map((n) => n.id);
  assert.ok(auditorIds.includes("operational-alerts"));
  assert.ok(auditorIds.includes("pending-kyc"));
  assert.ok(auditorIds.includes("pending-reschedules"));
});

test("getAdminNotifications honors x-working-location geo filter for global and scoped admins", async () => {
  const locationId = new mongoose.Types.ObjectId();
  const capturedLocations = [];
  const captures = {};
  mock.method(geo, "isGlobal", () => true);
  mock.method(geo, "recordFilter", async (_staff, loc) => {
    capturedLocations.push(loc);
    return { "location.city": "Lagos" };
  });
  mockAllZeroCounts(captures);

  const res = createRes();
  await getAdminNotifications(
    {
      query: {},
      headers: { "x-working-location": String(locationId) },
      managementStaff: { roles: ["super_admin"], dataRestrictions: [] },
    },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.deepEqual(capturedLocations, [String(locationId)]);
  assert.ok(
    captures.Event.every((f) => JSON.stringify(f).includes('"location.city":"Lagos"')),
  );
  assert.ok(
    captures.ListingReport.every((f) =>
      JSON.stringify(f).includes('"location.city":"Lagos"'),
    ),
  );
});
