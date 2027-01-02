const mongoose = require("mongoose");
const PlatformSettings = require("../models/management/platformSettings.schema");
const { getPlatformEmailDefaults, pickEmail } = require("../config/platformEmails");
const { DEFAULT_MOBILE_APP_POLICIES } = require("./appVersionPolicy.service");
const { DEFAULT_MAINTENANCE_CONFIG } = require("./maintenancePolicy.service");

const INITIAL_EMAIL_DEFAULTS = getPlatformEmailDefaults();

const DEFAULT_PLATFORM_SETTINGS = Object.freeze({
  mapProvider: "leaflet",
  googleMapsApiKey: "",
  googleMapsMapId: "",
  platformName: "Munasaba",
  supportEmail: INITIAL_EMAIL_DEFAULTS.supportEmail,
  replyToEmail: INITIAL_EMAIL_DEFAULTS.replyToEmail,
  safetyEmail: INITIAL_EMAIL_DEFAULTS.safetyEmail,
  feedbackEmail: INITIAL_EMAIL_DEFAULTS.feedbackEmail,
  legalEmail: INITIAL_EMAIL_DEFAULTS.legalEmail,
  privacyEmail: INITIAL_EMAIL_DEFAULTS.privacyEmail,
  supportPhone: "",
  supportWhatsappNumber: "",
  supportWhatsappEnabled: false,
  supportHoursText: "Mon–Sat: 8:00 AM – 8:00 PM (WAT) • Sun: 10:00 AM – 6:00 PM",
  maintenanceMode: false,
  maintenanceConfig: DEFAULT_MAINTENANCE_CONFIG,
  registrationEnabled: true,
  defaultCurrency: "USD",
  maxUploadSizeMB: 10,
  sessionTimeoutMinutes: 120,
  requireEmailVerification: true,
  allowGoogleAuth: true,
  allowAppleAuth: true,
  mobileAppPolicies: DEFAULT_MOBILE_APP_POLICIES,
});

function getDefaultPlatformSettings() {
  const emailDefaults = getPlatformEmailDefaults(process.env);
  return {
    ...DEFAULT_PLATFORM_SETTINGS,
    supportEmail: emailDefaults.supportEmail,
    replyToEmail: emailDefaults.replyToEmail,
    safetyEmail: emailDefaults.safetyEmail,
    feedbackEmail: emailDefaults.feedbackEmail,
    legalEmail: emailDefaults.legalEmail,
    privacyEmail: emailDefaults.privacyEmail,
  };
}

function mergeWithEmailDefaults(doc) {
  const defaults = getDefaultPlatformSettings();
  const merged = {
    ...defaults,
    ...(doc || {}),
  };
  for (const key of ["supportEmail", "safetyEmail", "feedbackEmail", "legalEmail", "privacyEmail"]) {
    if (!merged[key] || typeof merged[key] !== "string" || !merged[key].trim()) {
      merged[key] = defaults[key];
    }
  }
  if (!merged.replyToEmail || typeof merged.replyToEmail !== "string" || !merged.replyToEmail.trim()) {
    merged.replyToEmail = pickEmail(process.env.EMAIL_REPLY_TO, merged.supportEmail);
  }
  return merged;
}

const CACHE_TTL_MS = 5000;
let cachedSettings = null;
let cachedAt = 0;

function invalidatePlatformSettingsCache() {
  cachedSettings = null;
  cachedAt = 0;
}

async function getPlatformSettings() {
  if (mongoose.connection.readyState !== 1) {
    return getDefaultPlatformSettings();
  }

  const now = Date.now();
  if (cachedSettings && now - cachedAt < CACHE_TTL_MS) {
    return cachedSettings;
  }

  try {
    const doc = await PlatformSettings.findOne({ key: "platform_settings" }).lean();
    cachedSettings = mergeWithEmailDefaults(doc);
    cachedAt = now;
    return cachedSettings;
  } catch {
    return getDefaultPlatformSettings();
  }
}

module.exports = {
  DEFAULT_PLATFORM_SETTINGS,
  getDefaultPlatformSettings,
  getPlatformSettings,
  invalidatePlatformSettingsCache,
};
