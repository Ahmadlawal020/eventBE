const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const request = require("supertest");

const {
  normalizeMaintenanceConfig,
  validateMaintenanceConfigInput,
  evaluateMaintenanceRequest,
} = require("../services/maintenancePolicy.service");
const platformSettingsService = require("../services/platformSettings.service");

afterEach(() => mock.restoreAll());

test("validateMaintenanceConfigInput validates globalMode, scopes, message, and estimatedEndTime", () => {
  const valid = validateMaintenanceConfigInput({
    globalMode: "tickets_only",
    scopes: { ticketSales: true, newListings: true },
    message: "Database upgrade in progress.",
    estimatedEndTime: "2026-12-23T12:00:00.000Z",
  });
  assert.equal(valid.error, null);
  assert.equal(valid.value.globalMode, "tickets_only");
  assert.equal(valid.value.scopes.ticketSales, true);
  assert.equal(valid.value.scopes.venueBookings, false);
  assert.equal(valid.value.scopes.newListings, true);
  assert.equal(valid.value.estimatedEndTime, "2026-12-23T12:00:00.000Z");

  assert.match(
    validateMaintenanceConfigInput({ globalMode: "invalid" }).error,
    /globalMode/,
  );
  assert.match(
    validateMaintenanceConfigInput({ scopes: { unknownScope: true } }).error,
    /Unknown maintenance scope/,
  );
  assert.match(
    validateMaintenanceConfigInput({ scopes: { ticketSales: "yes" } }).error,
    /boolean/,
  );
  assert.match(
    validateMaintenanceConfigInput({ message: "a".repeat(241) }).error,
    /240/,
  );
  assert.match(
    validateMaintenanceConfigInput({ estimatedEndTime: "bad-date" }).error,
    /valid date/,
  );
});

test("legacy maintenanceMode: true normalizes to full globalMode", () => {
  const normalized = normalizeMaintenanceConfig({ maintenanceMode: true });
  assert.equal(normalized.globalMode, "full");
});

test("tickets_only maintenance allows existing tickets, QR check-in, merchant issued sales, and auth while blocking discovery and new bookings", () => {
  const settings = {
    maintenanceConfig: {
      globalMode: "tickets_only",
      scopes: {},
      message: "Tickets still work.",
      estimatedEndTime: null,
    },
  };

  // Allowed during ticket-safe maintenance
  const allowed = [
    ["GET", "/tickets/my-tickets"],
    ["GET", "/tickets/my-tickets/abc123"],
    ["GET", "/user-event-tickets/my-tickets"],
    ["GET", "/ticket-export/abc123"],
    ["GET", "/event-bookings/my-bookings"],
    ["GET", "/event-center-tickets/my-tickets"],
    ["GET", "/event-center-tickets/abc123"],
    ["POST", "/event-center-tickets/verify-ticket"],
    ["POST", "/event-center-tickets/validate"],
    ["GET", "/payments/verify/ref_1"],
    ["GET", "/merchant/sales"],
    ["GET", "/merchant/sales/events/b1"],
    ["POST", "/auth/login"],
    ["POST", "/merchant/auth/refresh"],
    ["GET", "/platform-config"],
    ["GET", "/health"],
  ];

  for (const [method, reqPath] of allowed) {
    const res = evaluateMaintenanceRequest({ method, reqPath, settings });
    assert.equal(res.blocked, false, `${method} ${reqPath} must be allowed during tickets_only`);
  }

  // Blocked during ticket-safe maintenance
  const blocked = [
    ["GET", "/events"],
    ["GET", "/discovery/home"],
    ["POST", "/event-bookings"],
    ["POST", "/event-center-tickets"],
    ["POST", "/events"],
    ["POST", "/merchant/sales/events"],
  ];

  for (const [method, reqPath] of blocked) {
    const res = evaluateMaintenanceRequest({ method, reqPath, settings });
    assert.equal(res.blocked, true, `${method} ${reqPath} must be blocked during tickets_only`);
    assert.equal(res.scope, "tickets_only");
    assert.equal(res.message, "Tickets still work.");
  }
});

test("scoped maintenance pauses only targeted actions without locking the rest of the app", () => {
  const settings = {
    maintenanceConfig: {
      globalMode: "none",
      scopes: {
        ticketSales: true,
        venueBookings: true,
        newListings: true,
        ticketTransfers: true,
      },
    },
  };

  // ticketSales
  assert.equal(
    evaluateMaintenanceRequest({ method: "POST", reqPath: "/event-bookings", settings }).scope,
    "ticketSales",
  );
  assert.equal(
    evaluateMaintenanceRequest({ method: "POST", reqPath: "/merchant/sales/events/quote", settings }).scope,
    "ticketSales",
  );
  assert.equal(
    evaluateMaintenanceRequest({ method: "GET", reqPath: "/tickets/my-tickets", settings }).blocked,
    false,
  );

  // venueBookings (does NOT block door check-in)
  assert.equal(
    evaluateMaintenanceRequest({ method: "POST", reqPath: "/event-center-tickets", settings }).scope,
    "venueBookings",
  );
  assert.equal(
    evaluateMaintenanceRequest({ method: "POST", reqPath: "/event-centers/v1/manual-bookings", settings }).scope,
    "venueBookings",
  );
  assert.equal(
    evaluateMaintenanceRequest({ method: "POST", reqPath: "/event-center-tickets/verify-ticket", settings }).blocked,
    false,
  );

  // newListings (blocks create & publish, allows draft edit)
  assert.equal(
    evaluateMaintenanceRequest({ method: "POST", reqPath: "/events", settings }).scope,
    "newListings",
  );
  assert.equal(
    evaluateMaintenanceRequest({
      method: "PATCH",
      reqPath: "/events/e1",
      body: { status: "PUBLISHED" },
      settings,
    }).scope,
    "newListings",
  );
  assert.equal(
    evaluateMaintenanceRequest({
      method: "PATCH",
      reqPath: "/events/e1",
      body: { isPublished: true },
      settings,
    }).scope,
    "newListings",
  );
  assert.equal(
    evaluateMaintenanceRequest({
      method: "PATCH",
      reqPath: "/events/e1",
      body: { title: "Updated Draft Title" },
      settings,
    }).blocked,
    false,
  );

  // ticketTransfers
  assert.equal(
    evaluateMaintenanceRequest({ method: "POST", reqPath: "/ticket-transfer/initiate", settings }).scope,
    "ticketTransfers",
  );
  assert.equal(
    evaluateMaintenanceRequest({ method: "POST", reqPath: "/event-refunds/request", settings }).scope,
    "ticketTransfers",
  );
  assert.equal(
    evaluateMaintenanceRequest({ method: "GET", reqPath: "/events", settings }).blocked,
    false,
  );
});

test("GET /api/platform-config exposes normalized maintenance configuration", async () => {
  mock.method(platformSettingsService, "getPlatformSettings", async () => ({
    ...platformSettingsService.DEFAULT_PLATFORM_SETTINGS,
    maintenanceConfig: {
      globalMode: "none",
      scopes: { ticketSales: true, venueBookings: false, newListings: false, ticketTransfers: false },
      message: "Checkout paused briefly.",
      estimatedEndTime: "2026-12-23T14:00:00.000Z",
    },
  }));

  const app = express();
  app.use("/api/platform-config", require("../routes/client/platformConfig.route"));

  const res = await request(app).get("/api/platform-config");
  assert.equal(res.status, 200);
  assert.equal(res.body.data.maintenance.globalMode, "none");
  assert.equal(res.body.data.maintenance.scopes.ticketSales, true);
  assert.equal(res.body.data.maintenance.message, "Checkout paused briefly.");
  assert.equal(res.body.data.maintenance.estimatedEndTime, "2026-12-23T14:00:00.000Z");
});
