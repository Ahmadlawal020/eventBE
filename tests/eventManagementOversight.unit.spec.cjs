const { test } = require("node:test");
const assert = require("node:assert/strict");
const Event = require("../models/client/event.schema");
const TicketTransferRequest = require("../models/client/ticketTransferRequest.schema");

test("listingModeration allows CANCELLED and COMPLETED on moderator-unlisted events while blocking LISTED", async () => {
  const unlistedDoc = new Event({
    title: "Moderated Event",
    status: "UNLISTED",
    moderation: { status: "UNLISTED", reason: "Policy review" },
  });

  // Publishing while moderation-blocked must still fail pre-validate hook
  unlistedDoc.status = "LISTED";
  await assert.rejects(
    () => unlistedDoc.validate(),
    /A moderator must restore this listing before it can be published\./,
    "LISTED must be blocked while moderation.status is UNLISTED",
  );

  // Organiser cancellation must be allowed so buyer refunds can be created
  unlistedDoc.status = "CANCELLED";
  await unlistedDoc.validate();

  // Completion worker transition must be allowed on moderator-unlisted events
  unlistedDoc.status = "COMPLETED";
  await unlistedDoc.validate();
});

test("TicketTransferRequest schema retains respondedAt", () => {
  const now = new Date();
  const doc = new TicketTransferRequest({
    sender: "507f1f77bcf86cd799439011",
    recipient: "507f1f77bcf86cd799439012",
    ticketId: "507f1f77bcf86cd799439013",
    ticketCategory: "USER_EVENT",
    status: "CANCELLED",
    respondedAt: now,
  });
  assert.equal(doc.respondedAt.getTime(), now.getTime());
});

test("management routes register event oversight endpoints (gate, alerts, refund receipt, settings role guard)", () => {
  const ticketsRouter = require("../routes/management/tickets.route");
  const ticketPaths = ticketsRouter.stack.filter((l) => l.route).map((l) => `${Object.keys(l.route.methods)[0].toUpperCase()} ${l.route.path}`);
  assert.ok(ticketPaths.includes("GET /gate-overview"));
  assert.ok(!ticketPaths.includes("POST /manual-checkin"), "Management must not expose manual ticket check-in");

  const refundsRouter = require("../routes/management/refunds.route");
  const refundPaths = refundsRouter.stack.filter((l) => l.route).map((l) => `${Object.keys(l.route.methods)[0].toUpperCase()} ${l.route.path}`);
  assert.ok(refundPaths.includes("GET /:id/receipt"));

  const paymentsRouter = require("../routes/management/payments.route");
  const paymentPaths = paymentsRouter.stack.filter((l) => l.route).map((l) => `${Object.keys(l.route.methods)[0].toUpperCase()} ${l.route.path}`);
  assert.ok(paymentPaths.includes("GET /alerts"));
  assert.ok(paymentPaths.includes("POST /alerts/canary"));

  const eventSettingsRouter = require("../routes/management/eventSettings.route");
  const putLayer = eventSettingsRouter.stack.find((l) => l.route?.path === "/" && l.route.methods.put);
  assert.ok(putLayer && putLayer.route.stack.length >= 3, "PUT /api/admin/event-settings must have verifyAdmin + superadmin guard + handler");
});

test("ticketVoidReviews controller rejects invalid status filters with consistent error shape", async () => {
  const controller = require("../controllers/management/ticketVoidReviews.controller");
  let statusCode = 200;
  let body = null;
  const req = {
    user: { id: "507f1f77bcf86cd799439011", roles: ["superadmin"] },
    managementStaff: { roles: ["superadmin"] },
    query: { status: "INVALID_STATUS" },
  };
  const res = {
    status(code) { statusCode = code; return this; },
    json(payload) { body = payload; return this; },
  };
  await controller.list(req, res);
  assert.equal(statusCode, 400);
  assert.equal(body?.success, false);
});
