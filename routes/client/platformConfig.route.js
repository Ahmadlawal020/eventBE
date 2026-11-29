const express = require("express");
const router = express.Router();
const platformSettingsService = require("../../services/platformSettings.service");

// GET /api/platform-config — public client configuration (support channels, auth flags, limits)
router.get("/", async (_req, res) => {
  try {
    const settings = await platformSettingsService.getPlatformSettings();
    const whatsappDigits = String(settings.supportWhatsappNumber || "").replace(/\D/g, "");
    return res.json({
      success: true,
      data: {
        platformName: settings.platformName || "Munasaba",
        supportEmail: settings.supportEmail || "support@munasabahub.com",
        safetyEmail: settings.safetyEmail || settings.supportEmail || "safety@munasabahub.com",
        feedbackEmail: settings.feedbackEmail || settings.supportEmail || "feedback@munasabahub.com",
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
      },
    });
  } catch (error) {
    console.error("[PLATFORM CONFIG ERROR]", error);
    return res.status(500).json({ success: false, message: "Could not load platform configuration." });
  }
});

module.exports = router;
