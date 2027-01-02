const express = require("express");
const router = express.Router();
const { getPlatformEmailDefaults, pickEmail } = require("../../config/platformEmails");
const platformSettingsService = require("../../services/platformSettings.service");
const { normalizeMobileAppPolicies } = require("../../services/appVersionPolicy.service");
const { normalizeMaintenanceConfig } = require("../../services/maintenancePolicy.service");

// GET /api/platform-config — public client configuration (support channels, auth flags, limits, app version policies)
router.get("/", async (_req, res) => {
  try {
    const settings = await platformSettingsService.getPlatformSettings();
    const emailDefaults = getPlatformEmailDefaults();
    const supportEmail = settings.supportEmail || emailDefaults.supportEmail;
    const whatsappDigits = String(settings.supportWhatsappNumber || "").replace(/\D/g, "");
    return res.json({
      success: true,
      data: {
        platformName: settings.platformName || "Munasaba",
        supportEmail,
        replyToEmail: settings.replyToEmail || pickEmail(process.env.EMAIL_REPLY_TO, supportEmail),
        safetyEmail: settings.safetyEmail || emailDefaults.safetyEmail,
        feedbackEmail: settings.feedbackEmail || emailDefaults.feedbackEmail,
        legalEmail: settings.legalEmail || emailDefaults.legalEmail,
        privacyEmail: settings.privacyEmail || emailDefaults.privacyEmail,
        supportPhone: settings.supportPhone || "",
        supportWhatsappNumber: settings.supportWhatsappNumber || "",
        supportWhatsappEnabled: Boolean(settings.supportWhatsappEnabled && whatsappDigits.length >= 8),
        supportHoursText:
          settings.supportHoursText ||
          "Mon–Sat: 8:00 AM – 8:00 PM (WAT) • Sun: 10:00 AM – 6:00 PM",
        registrationEnabled: settings.registrationEnabled !== false,
        requireEmailVerification: settings.requireEmailVerification !== false,
        allowGoogleAuth: settings.allowGoogleAuth !== false,
        allowAppleAuth: settings.allowAppleAuth !== false,
        defaultCurrency: settings.defaultCurrency || "USD",
        maxUploadSizeMB: settings.maxUploadSizeMB || 10,
        serverTime: new Date().toISOString(),
        maintenance: normalizeMaintenanceConfig(settings),
        mobileAppPolicies: normalizeMobileAppPolicies(settings.mobileAppPolicies, {
          includeDefaultStoreFallbacks: true,
        }),
      },
    });
  } catch (error) {
    console.error("[PLATFORM CONFIG ERROR]", error);
    return res.status(500).json({ success: false, message: "Could not load platform configuration." });
  }
});

module.exports = router;
