const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const request = require("supertest");

const {
  DEFAULT_PLAY_STORE_URLS,
  compareSemver,
  normalizeMobileAppPolicies,
  validateMobileAppPoliciesInput,
  evaluateClientVersion,
} = require("../services/appVersionPolicy.service");
const platformSettingsService = require("../services/platformSettings.service");

afterEach(() => mock.restoreAll());

function mockRes() {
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

function loadFreshAppVersionGate(settings) {
  const serviceModulePath = require.resolve("../services/platformSettings.service");
  const gateModulePath = require.resolve("../middleware/appVersionGate");
  const originalCache = require.cache[serviceModulePath];

  require.cache[serviceModulePath] = {
    id: serviceModulePath,
    filename: serviceModulePath,
    loaded: true,
    exports: {
      ...platformSettingsService,
      getPlatformSettings: async () => settings,
    },
  };
  delete require.cache[gateModulePath];
  const gate = require("../middleware/appVersionGate");

  return {
    gate,
    restore() {
      require.cache[serviceModulePath] = originalCache;
      delete require.cache[gateModulePath];
    },
  };
}

test("compareSemver compares major, minor, and patch numerically and strips prerelease tags", () => {
  assert.equal(compareSemver("1.0.0", "1.0.0"), 0);
  assert.equal(compareSemver("1.10.0", "1.2.9"), 1);
  assert.equal(compareSemver("1.2.0", "1.2.1"), -1);
  assert.equal(compareSemver("2.0.0-beta.1", "1.9.9"), 1);
  assert.equal(compareSemver("v1.3.4+42", "1.3.4"), 0);
  assert.equal(compareSemver("invalid", "1.0.0"), 0);
});

test("validateMobileAppPoliciesInput validates semver, ordering, deadlines, and store URLs", () => {
  const valid = validateMobileAppPoliciesInput({
    munasaba: {
      ios: {
        latestVersion: "1.4.0",
        minimumVersion: "1.2.0",
        deprecationDeadline: "2027-01-15T12:00:00.000Z",
        storeUrl: "itms-apps://apps.apple.com/app/id123456789",
      },
      android: {
        latestVersion: "1.4.0",
        minimumVersion: "1.3.0",
        deprecationDeadline: null,
        storeUrl: "",
      },
      releaseNotes: "Security and booking improvements.",
    },
  });
  assert.equal(valid.error, null);
  assert.equal(valid.value.munasaba.ios.minimumVersion, "1.2.0");
  assert.equal(valid.value.munasaba.android.deprecationDeadline, null);

  const badSemver = validateMobileAppPoliciesInput({
    munasaba: { ios: { latestVersion: "1.2", minimumVersion: "1.0.0" } },
  });
  assert.match(badSemver.error, /X\.Y\.Z/);

  const badOrder = validateMobileAppPoliciesInput({
    merchant: { android: { latestVersion: "1.1.0", minimumVersion: "1.2.0" } },
  });
  assert.match(badOrder.error, /greater than or equal to minimum version/);

  const badUrl = validateMobileAppPoliciesInput({
    munasaba: { ios: { storeUrl: "javascript:alert(1)" } },
  });
  assert.match(badUrl.error, /Store URL/);

  const badDate = validateMobileAppPoliciesInput({
    munasaba: { android: { deprecationDeadline: "not-a-date" } },
  });
  assert.match(badDate.error, /valid date/);
});

test("evaluateClientVersion resolves all 4 lifecycle states independently for iOS and Android", () => {
  const nowMs = Date.parse("2026-12-23T10:00:00.000Z");
  const settings = {
    mobileAppPolicies: {
      munasaba: {
        ios: {
          latestVersion: "1.4.0",
          minimumVersion: "1.2.0",
          deprecationDeadline: "2026-12-28T10:00:00.000Z",
          storeUrl: "https://apps.apple.com/app/id999999",
        },
        android: {
          latestVersion: "1.5.0",
          minimumVersion: "1.3.0",
          deprecationDeadline: "2026-12-22T10:00:00.000Z",
          storeUrl: "",
        },
        releaseNotes: "Please update for ticket QR fixes.",
      },
      merchant: {
        ios: {
          latestVersion: "1.1.0",
          minimumVersion: "1.1.0",
          deprecationDeadline: null,
          storeUrl: "",
        },
        android: {
          latestVersion: "1.0.0",
          minimumVersion: "1.0.0",
          deprecationDeadline: null,
          storeUrl: "",
        },
        releaseNotes: "",
      },
    },
  };

  assert.equal(
    evaluateClientVersion({
      appId: "munasaba",
      platform: "ios",
      clientVersion: "1.4.0",
      settings,
      nowMs,
    }).status,
    "up_to_date",
  );

  assert.equal(
    evaluateClientVersion({
      appId: "munasaba",
      platform: "ios",
      clientVersion: "1.2.0",
      settings,
      nowMs,
    }).status,
    "optional_update",
  );

  const expiring = evaluateClientVersion({
    appId: "munasaba",
    platform: "ios",
    clientVersion: "1.1.0",
    settings,
    nowMs,
  });
  assert.equal(expiring.status, "expiring_soon");
  assert.equal(expiring.blocked, false);
  assert.equal(expiring.storeUrl, "https://apps.apple.com/app/id999999");

  const expiredAndroid = evaluateClientVersion({
    appId: "munasaba",
    platform: "android",
    clientVersion: "1.2.9",
    settings,
    nowMs,
  });
  assert.equal(expiredAndroid.status, "expired");
  assert.equal(expiredAndroid.blocked, true);
  assert.equal(expiredAndroid.storeUrl, DEFAULT_PLAY_STORE_URLS.munasaba);

  const immediateLock = evaluateClientVersion({
    appId: "merchant",
    platform: "ios",
    clientVersion: "1.0.0",
    settings,
    nowMs,
  });
  assert.equal(immediateLock.status, "expired");
  assert.equal(immediateLock.blocked, true);

  assert.equal(
    evaluateClientVersion({
      appId: "munasaba",
      platform: "web",
      clientVersion: "0.1.0",
      settings,
      nowMs,
    }).status,
    "up_to_date",
  );
});

test("appVersionGate allows grace-period traffic and exempt paths, and blocks expired mobile clients with HTTP 426", async (t) => {
  const future = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
  const past = new Date(Date.now() - 60 * 1000).toISOString();

  const { gate, restore } = loadFreshAppVersionGate({
    mobileAppPolicies: {
      munasaba: {
        ios: { latestVersion: "2.0.0", minimumVersion: "2.0.0", deprecationDeadline: future, storeUrl: "" },
        android: { latestVersion: "2.0.0", minimumVersion: "2.0.0", deprecationDeadline: past, storeUrl: "" },
        releaseNotes: "Required update",
      },
      merchant: {
        ios: { latestVersion: "1.0.0", minimumVersion: "1.0.0", deprecationDeadline: null, storeUrl: "" },
        android: { latestVersion: "1.2.0", minimumVersion: "1.2.0", deprecationDeadline: null, storeUrl: "" },
        releaseNotes: "",
      },
    },
  });
  t.after(restore);

  // Grace period (iOS) passes through
  let iosNext = false;
  await gate(
    { path: "/events", headers: { "x-app-id": "munasaba", "x-app-platform": "ios", "x-app-version": "1.0.0" } },
    mockRes(),
    () => {
      iosNext = true;
    },
  );
  assert.equal(iosNext, true);

  // Expired (Android) is blocked with 426
  const androidRes = mockRes();
  let androidNext = false;
  await gate(
    { path: "/events", headers: { "x-app-id": "munasaba", "x-app-platform": "android", "x-app-version": "1.9.9" } },
    androidRes,
    () => {
      androidNext = true;
    },
  );
  assert.equal(androidNext, false);
  assert.equal(androidRes.statusCode, 426);
  assert.equal(androidRes.body?.code, "APP_UPDATE_REQUIRED");
  assert.equal(androidRes.body?.data?.storeUrl, DEFAULT_PLAY_STORE_URLS.munasaba);

  // Merchant path without x-app-id infers merchant app
  const merchantRes = mockRes();
  let merchantNext = false;
  await gate(
    { path: "/merchant/sales", headers: { "x-app-platform": "android", "x-app-version": "1.0.0" } },
    merchantRes,
    () => {
      merchantNext = true;
    },
  );
  assert.equal(merchantNext, false);
  assert.equal(merchantRes.statusCode, 426);
  assert.equal(merchantRes.body?.data?.appId, "merchant");

  // Exempt endpoints remain accessible even with expired version headers
  for (const exemptPath of ["/platform-config", "/health", "/admin/settings", "/webhooks/payment", "/maps/config"]) {
    let passed = false;
    await gate(
      { path: exemptPath, headers: { "x-app-id": "munasaba", "x-app-platform": "android", "x-app-version": "1.0.0" } },
      mockRes(),
      () => {
        passed = true;
      },
    );
    assert.equal(passed, true, `${exemptPath} must remain exempt`);
  }

  // Headerless / web requests pass through
  let webNext = false;
  await gate({ path: "/events", headers: {} }, mockRes(), () => {
    webNext = true;
  });
  assert.equal(webNext, true);
});

test("GET /api/platform-config exposes serverTime and normalized mobileAppPolicies with Android store fallbacks", async () => {
  mock.method(platformSettingsService, "getPlatformSettings", async () => ({
    ...platformSettingsService.DEFAULT_PLATFORM_SETTINGS,
    mobileAppPolicies: normalizeMobileAppPolicies({
      munasaba: {
        ios: { latestVersion: "1.2.0", minimumVersion: "1.1.0" },
      },
    }),
  }));

  const app = express();
  app.use("/api/platform-config", require("../routes/client/platformConfig.route"));

  const res = await request(app).get("/api/platform-config");
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.ok(!Number.isNaN(Date.parse(res.body.data.serverTime)));
  assert.equal(res.body.data.mobileAppPolicies.munasaba.ios.latestVersion, "1.2.0");
  assert.equal(res.body.data.mobileAppPolicies.munasaba.android.storeUrl, DEFAULT_PLAY_STORE_URLS.munasaba);
  assert.equal(res.body.data.mobileAppPolicies.merchant.android.storeUrl, DEFAULT_PLAY_STORE_URLS.merchant);
});
