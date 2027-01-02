process.env.NODE_ENV = "test";

const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const request = require("supertest");

const {
  DEFAULT_EMAIL_DOMAIN,
  normalizeEmailDomain,
  getPlatformEmailDefaults,
} = require("../config/platformEmails");
const { checkReleaseConfiguration } = require("../services/releaseConfiguration.service");
const mongoose = require("mongoose");
const emailService = require("../services/email.service");
const platformSettingsService = require("../services/platformSettings.service");
const PlatformSettings = require("../models/management/platformSettings.schema");
const settingsController = require("../controllers/management/settings.controller");

afterEach(() => mock.restoreAll());

test("getPlatformEmailDefaults derives all platform emails from PLATFORM_EMAIL_DOMAIN", () => {
  const defaults = getPlatformEmailDefaults({ PLATFORM_EMAIL_DOMAIN: "newbrand.com" });
  assert.deepEqual(defaults, {
    domain: "newbrand.com",
    supportEmail: "support@newbrand.com",
    safetyEmail: "safety@newbrand.com",
    feedbackEmail: "feedback@newbrand.com",
    legalEmail: "legal@newbrand.com",
    privacyEmail: "privacy@newbrand.com",
    replyToEmail: "support@newbrand.com",
  });
});

test("normalizeEmailDomain cleans protocols, leading @, paths, and rejects invalid domains", () => {
  assert.equal(normalizeEmailDomain("https://MyBrand.COM/help"), "mybrand.com");
  assert.equal(normalizeEmailDomain("@mybrand.com"), "mybrand.com");
  assert.equal(normalizeEmailDomain("not a domain"), DEFAULT_EMAIL_DOMAIN);
  assert.equal(normalizeEmailDomain(""), DEFAULT_EMAIL_DOMAIN);
});

test("getPlatformEmailDefaults respects valid per-email overrides and ignores invalid ones", () => {
  const defaults = getPlatformEmailDefaults({
    PLATFORM_EMAIL_DOMAIN: "munasabahub.com",
    SUPPORT_EMAIL: "  Help@MunasabaHub.com ",
    LEGAL_EMAIL: "not-an-email",
    PRIVACY_EMAIL: "dpo@munasabahub.com",
    EMAIL_REPLY_TO: "care@munasabahub.com",
  });
  assert.equal(defaults.supportEmail, "help@munasabahub.com");
  assert.equal(defaults.legalEmail, "legal@munasabahub.com");
  assert.equal(defaults.privacyEmail, "dpo@munasabahub.com");
  assert.equal(defaults.safetyEmail, "safety@munasabahub.com");
  assert.equal(defaults.feedbackEmail, "feedback@munasabahub.com");
  assert.equal(defaults.replyToEmail, "care@munasabahub.com");
});

test("GET /api/platform-config returns legalEmail and privacyEmail from settings or env defaults", async () => {
  const prevDomain = process.env.PLATFORM_EMAIL_DOMAIN;
  const prevLegal = process.env.LEGAL_EMAIL;
  const prevPrivacy = process.env.PRIVACY_EMAIL;
  process.env.PLATFORM_EMAIL_DOMAIN = "rebrand.io";
  delete process.env.LEGAL_EMAIL;
  delete process.env.PRIVACY_EMAIL;

  try {
    mock.method(platformSettingsService, "getPlatformSettings", async () => ({
      platformName: "Munasaba",
      supportEmail: "help@rebrand.io",
      safetyEmail: "",
      feedbackEmail: "ideas@rebrand.io",
      legalEmail: "",
      privacyEmail: "dpo@rebrand.io",
      supportPhone: "",
      supportWhatsappNumber: "",
      supportWhatsappEnabled: false,
      registrationEnabled: true,
      requireEmailVerification: true,
      allowGoogleAuth: true,
      allowAppleAuth: true,
    }));

    const app = express();
    app.use("/api/platform-config", require("../routes/client/platformConfig.route"));

    const res = await request(app).get("/api/platform-config");
    assert.equal(res.status, 200);
    assert.equal(res.body.data.supportEmail, "help@rebrand.io");
    assert.equal(res.body.data.replyToEmail, "help@rebrand.io");
    assert.equal(res.body.data.safetyEmail, "safety@rebrand.io");
    assert.equal(res.body.data.feedbackEmail, "ideas@rebrand.io");
    assert.equal(res.body.data.legalEmail, "legal@rebrand.io");
    assert.equal(res.body.data.privacyEmail, "dpo@rebrand.io");
  } finally {
    if (prevDomain === undefined) delete process.env.PLATFORM_EMAIL_DOMAIN;
    else process.env.PLATFORM_EMAIL_DOMAIN = prevDomain;
    if (prevLegal === undefined) delete process.env.LEGAL_EMAIL;
    else process.env.LEGAL_EMAIL = prevLegal;
    if (prevPrivacy === undefined) delete process.env.PRIVACY_EMAIL;
    else process.env.PRIVACY_EMAIL = prevPrivacy;
  }
});

test("GET /api/platform-config returns explicit replyToEmail from settings", async () => {
  mock.method(platformSettingsService, "getPlatformSettings", async () => ({
    platformName: "Munasaba",
    supportEmail: "help@munasabahub.com",
    replyToEmail: "replies@munasabahub.com",
    safetyEmail: "safety@munasabahub.com",
    feedbackEmail: "feedback@munasabahub.com",
    legalEmail: "legal@munasabahub.com",
    privacyEmail: "privacy@munasabahub.com",
    supportPhone: "",
    supportWhatsappNumber: "",
    supportWhatsappEnabled: false,
    registrationEnabled: true,
    requireEmailVerification: true,
    allowGoogleAuth: true,
    allowAppleAuth: true,
  }));

  const app = express();
  app.use("/api/platform-config", require("../routes/client/platformConfig.route"));

  const res = await request(app).get("/api/platform-config");
  assert.equal(res.status, 200);
  assert.equal(res.body.data.replyToEmail, "replies@munasabahub.com");
});

test("GET /api/admin/settings returns replyToEmail with fallback to supportEmail", async () => {
  const prevReplyTo = process.env.EMAIL_REPLY_TO;
  delete process.env.EMAIL_REPLY_TO;
  try {
    mock.method(PlatformSettings, "findOneAndUpdate", async () => ({
      mapProvider: "leaflet",
      platformName: "Munasaba",
      supportEmail: "help@munasabahub.com",
      replyToEmail: "",
      safetyEmail: "safety@munasabahub.com",
      feedbackEmail: "feedback@munasabahub.com",
      legalEmail: "legal@munasabahub.com",
      privacyEmail: "privacy@munasabahub.com",
      supportPhone: "",
      supportWhatsappNumber: "",
      supportWhatsappEnabled: false,
      maintenanceMode: false,
      registrationEnabled: true,
      defaultCurrency: "USD",
      maxUploadSizeMB: 10,
      sessionTimeoutMinutes: 120,
      requireEmailVerification: true,
      allowGoogleAuth: true,
      allowAppleAuth: true,
    }));

    const app = express();
    app.get("/api/admin/settings", settingsController.getSettings);

    const res = await request(app).get("/api/admin/settings");
    assert.equal(res.status, 200);
    assert.equal(res.body.data.supportEmail, "help@munasabahub.com");
    assert.equal(res.body.data.replyToEmail, "help@munasabahub.com");
  } finally {
    if (prevReplyTo === undefined) delete process.env.EMAIL_REPLY_TO;
    else process.env.EMAIL_REPLY_TO = prevReplyTo;
  }
});

test("platformSettingsService.getPlatformSettings merges replyToEmail and falls back to supportEmail when blank", async () => {
  const prevReplyTo = process.env.EMAIL_REPLY_TO;
  const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, "readyState");
  delete process.env.EMAIL_REPLY_TO;
  Object.defineProperty(mongoose.connection, "readyState", { value: 1, configurable: true });
  platformSettingsService.invalidatePlatformSettingsCache();

  try {
    let dbDoc = {
      supportEmail: "desk@munasabahub.com",
      replyToEmail: "care@munasabahub.com",
    };
    mock.method(PlatformSettings, "findOne", () => ({
      lean: async () => dbDoc,
    }));

    const explicit = await platformSettingsService.getPlatformSettings();
    assert.equal(explicit.supportEmail, "desk@munasabahub.com");
    assert.equal(explicit.replyToEmail, "care@munasabahub.com");

    platformSettingsService.invalidatePlatformSettingsCache();
    dbDoc = {
      supportEmail: "desk@munasabahub.com",
      replyToEmail: "",
    };
    const fallback = await platformSettingsService.getPlatformSettings();
    assert.equal(fallback.supportEmail, "desk@munasabahub.com");
    assert.equal(fallback.replyToEmail, "desk@munasabahub.com");
  } finally {
    platformSettingsService.invalidatePlatformSettingsCache();
    if (origReadyState) {
      Object.defineProperty(mongoose.connection, "readyState", origReadyState);
    } else {
      delete mongoose.connection.readyState;
    }
    if (prevReplyTo === undefined) delete process.env.EMAIL_REPLY_TO;
    else process.env.EMAIL_REPLY_TO = prevReplyTo;
  }
});

test("emailService resolves replyTo from PlatformSettings and honors overrides and null", async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevApiKey = process.env.RESEND_API_KEY;
  const prevEmailFrom = process.env.EMAIL_FROM;
  process.env.RESEND_API_KEY = "re_test_fixture";
  process.env.EMAIL_FROM = "Munasaba <notifications@munasabahub.com>";

  let activeSettings = {
    supportEmail: "desk@munasabahub.com",
    replyToEmail: "replies@munasabahub.com",
  };
  mock.method(platformSettingsService, "getPlatformSettings", async () => activeSettings);

  try {
    assert.equal(await emailService.resolveReplyToEmail(), "replies@munasabahub.com");
    assert.equal(await emailService.resolveReplyToEmail("  Custom@MunasabaHub.com "), "custom@munasabahub.com");
    assert.equal(await emailService.resolveReplyToEmail(null), undefined);

    activeSettings = { supportEmail: "desk@munasabahub.com", replyToEmail: "" };
    assert.equal(await emailService.resolveReplyToEmail(), "desk@munasabahub.com");

    activeSettings = { supportEmail: "desk@munasabahub.com", replyToEmail: "live-reply@munasabahub.com" };
    const sentPayloads = [];
    const client = emailService.getResendClient();
    mock.method(client.emails, "send", async (payload) => {
      sentPayloads.push(payload);
      return { data: { id: "email-sent-1" }, error: null };
    });

    process.env.NODE_ENV = "production";
    await emailService.sendEmail({ to: "guest@example.com", subject: "Default reply", html: "<p>Hi</p>" });
    await emailService.sendEmail({
      to: "guest@example.com",
      subject: "Explicit reply",
      html: "<p>Hi</p>",
      replyTo: "override@munasabahub.com",
    });
    await emailService.sendEmail({
      to: "guest@example.com",
      subject: "No reply",
      html: "<p>Hi</p>",
      replyTo: null,
    });

    assert.equal(sentPayloads.length, 3);
    assert.equal(sentPayloads[0].replyTo, "live-reply@munasabahub.com");
    assert.equal(sentPayloads[1].replyTo, "override@munasabahub.com");
    assert.equal("replyTo" in sentPayloads[2], false);
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    if (prevApiKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = prevApiKey;
    if (prevEmailFrom === undefined) delete process.env.EMAIL_FROM;
    else process.env.EMAIL_FROM = prevEmailFrom;
  }
});

test("PUT /api/admin/settings validates legalEmail and privacyEmail and saves valid values", async () => {
  const adminAuditService = require("../services/management/adminAudit.service");
  mock.method(adminAuditService, "recordAdminAction", async () => ({}));
  mock.method(PlatformSettings, "findOne", async () => ({
    toObject: () => ({ mapProvider: "leaflet", supportEmail: "support@munasabahub.com" }),
  }));
  let capturedUpdate = null;
  mock.method(PlatformSettings, "findOneAndUpdate", async (_filter, update) => {
    capturedUpdate = update.$set;
    return {
      _id: "507f1f77bcf86cd799439011",
      mapProvider: "leaflet",
      platformName: "Munasaba",
      supportEmail: "support@munasabahub.com",
      ...update.$set,
    };
  });

  const app = express();
  app.use(express.json());
  app.put("/api/admin/settings", settingsController.updateSettings);

  const badRes = await request(app)
    .put("/api/admin/settings")
    .send({ legalEmail: "not-valid" });
  assert.equal(badRes.status, 400);
  assert.match(badRes.body.message, /Legal email/i);

  const emptySupportRes = await request(app)
    .put("/api/admin/settings")
    .send({ supportEmail: "   " });
  assert.equal(emptySupportRes.status, 400);
  assert.match(emptySupportRes.body.message, /Support email is required/i);

  const prevReplyTo = process.env.EMAIL_REPLY_TO;
  delete process.env.EMAIL_REPLY_TO;

  try {
    const okRes = await request(app)
      .put("/api/admin/settings")
      .send({
        replyToEmail: "  Reply@MunasabaHub.com ",
        legalEmail: "  Legal@MunasabaHub.com ",
        privacyEmail: "  Privacy@MunasabaHub.com ",
      });
    assert.equal(okRes.status, 200);
    assert.equal(capturedUpdate.replyToEmail, "reply@munasabahub.com");
    assert.equal(capturedUpdate.legalEmail, "legal@munasabahub.com");
    assert.equal(capturedUpdate.privacyEmail, "privacy@munasabahub.com");
    assert.equal(okRes.body.data.replyToEmail, "reply@munasabahub.com");
    assert.equal(okRes.body.data.legalEmail, "legal@munasabahub.com");
    assert.equal(okRes.body.data.privacyEmail, "privacy@munasabahub.com");

    const badReplyToRes = await request(app)
      .put("/api/admin/settings")
      .send({ replyToEmail: "not-a-reply-email" });
    assert.equal(badReplyToRes.status, 400);
    assert.match(badReplyToRes.body.message, /Reply-To email/i);

    const clearReplyToRes = await request(app)
      .put("/api/admin/settings")
      .send({ replyToEmail: "   " });
    assert.equal(clearReplyToRes.status, 200);
    assert.equal(capturedUpdate.replyToEmail, "");
    assert.equal(clearReplyToRes.body.data.replyToEmail, "support@munasabahub.com");
  } finally {
    if (prevReplyTo === undefined) delete process.env.EMAIL_REPLY_TO;
    else process.env.EMAIL_REPLY_TO = prevReplyTo;
  }
});

test("checkReleaseConfiguration validates optional contact email env vars when provided", () => {
  const base = {
    server: {
      NODE_ENV: "production",
      PAYMENT_SECRET_KEY: "sk_live_fixture",
      PAYMENT_PUBLIC_KEY: "pk_live_fixture",
      ACCESS_TOKEN_SECRET: "a".repeat(64),
      REFRESH_TOKEN_SECRET: "b".repeat(64),
      QR_SIGNING_SECRET: "c".repeat(64),
      DATABASE_URI: "mongodb://configured",
      CLOUDINARY_CLOUD_NAME: "configured",
      CLOUDINARY_API_KEY: "configured",
      CLOUDINARY_API_SECRET: "configured",
      RESEND_API_KEY: "configured",
      EMAIL_FROM: "Munasaba <notifications@munasabahub.com>",
      APPLE_BUNDLE_ID: "com.ahmadlawal020.munasaba",
      CORS_ALLOWED_ORIGINS: "https://admin.munasabahub.com",
      EVENT_ALERT_WEBHOOK_URL: "https://alerts.munasabahub.com/events",
    },
    mobile: { EXPO_PUBLIC_API_URL: "https://api.munasabahub.com/api" },
    admin: { VITE_API_URL: "https://api.munasabahub.com/api" },
  };

  assert.deepEqual(checkReleaseConfiguration(base), []);

  const validOverrides = {
    ...base,
    server: {
      ...base.server,
      SUPPORT_EMAIL: "support@munasabahub.com",
      SAFETY_EMAIL: "safety@munasabahub.com",
      FEEDBACK_EMAIL: "feedback@munasabahub.com",
      LEGAL_EMAIL: "legal@munasabahub.com",
      PRIVACY_EMAIL: "privacy@munasabahub.com",
      EMAIL_REPLY_TO: "support@munasabahub.com",
    },
  };
  assert.deepEqual(checkReleaseConfiguration(validOverrides), []);

  const invalidOverrides = {
    ...base,
    server: {
      ...base.server,
      LEGAL_EMAIL: "bad-email",
      PRIVACY_EMAIL: "privacy@example.com",
    },
  };
  const errors = checkReleaseConfiguration(invalidOverrides);
  assert.equal(errors.length, 2);
  assert.ok(errors.some((e) => e.includes("LEGAL_EMAIL")));
  assert.ok(errors.some((e) => e.includes("PRIVACY_EMAIL")));
});
