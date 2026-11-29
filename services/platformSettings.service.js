const mongoose = require("mongoose");
const PlatformSettings = require("../models/management/platformSettings.schema");

const DEFAULT_PLATFORM_SETTINGS = Object.freeze({
  mapProvider: "leaflet",
  googleMapsApiKey: "",
  googleMapsMapId: "",
  platformName: "Munasaba",
  supportEmail: "support@munasabahub.com",
  safetyEmail: "safety@munasabahub.com",
  feedbackEmail: "feedback@munasabahub.com",
  supportPhone: "",
  supportWhatsappNumber: "",
  supportWhatsappEnabled: false,
  supportHoursText: "Mon–Sat: 8:00 AM – 8:00 PM (WAT) • Sun: 10:00 AM – 6:00 PM",
  maintenanceMode: false,
  registrationEnabled: true,
  defaultCurrency: "USD",
  maxUploadSizeMB: 10,
  sessionTimeoutMinutes: 15,
  requireEmailVerification: true,
  allowGoogleAuth: true,
  allowAppleAuth: true,
});

const CACHE_TTL_MS = 5000;
let cachedSettings = null;
let cachedAt = 0;

function invalidatePlatformSettingsCache() {
  cachedSettings = null;
  cachedAt = 0;
}

async function getPlatformSettings() {
  if (mongoose.connection.readyState !== 1) {
    return { ...DEFAULT_PLATFORM_SETTINGS };
  }

  const now = Date.now();
  if (cachedSettings && now - cachedAt < CACHE_TTL_MS) {
    return cachedSettings;
  }

  try {
    const doc = await PlatformSettings.findOne({ key: "platform_settings" }).lean();
    cachedSettings = {
      ...DEFAULT_PLATFORM_SETTINGS,
      ...(doc || {}),
    };
    cachedAt = now;
    return cachedSettings;
  } catch {
    return { ...DEFAULT_PLATFORM_SETTINGS };
  }
}

module.exports = {
  DEFAULT_PLATFORM_SETTINGS,
  getPlatformSettings,
  invalidatePlatformSettingsCache,
};
