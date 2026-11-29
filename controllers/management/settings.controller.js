const PlatformSettings = require("../../models/management/platformSettings.schema");
const { validateMapSettings, publicMapConfig } = require("../../services/mapSettings.service");
const { recordAdminAction } = require("../../services/management/adminAudit.service");
const { invalidatePlatformSettingsCache } = require("../../services/platformSettings.service");

const serializeSettings = (settings) => ({
  ...publicMapConfig(settings),
  googleMapsApiKey: settings.googleMapsApiKey || "",
  googleMapsMapId: settings.googleMapsMapId || "",
  platformName: settings.platformName,
  supportEmail: settings.supportEmail,
  safetyEmail: settings.safetyEmail || "safety@munasabahub.com",
  feedbackEmail: settings.feedbackEmail || "feedback@munasabahub.com",
  supportPhone: settings.supportPhone,
  supportWhatsappNumber: settings.supportWhatsappNumber || "",
  supportWhatsappEnabled: Boolean(settings.supportWhatsappEnabled),
  supportHoursText:
    settings.supportHoursText ||
    "Mon–Sat: 8:00 AM – 8:00 PM (WAT) • Sun: 10:00 AM – 6:00 PM",
  maintenanceMode: settings.maintenanceMode,
  registrationEnabled: settings.registrationEnabled,
  defaultCurrency: settings.defaultCurrency,
  maxUploadSizeMB: settings.maxUploadSizeMB,
  sessionTimeoutMinutes: settings.sessionTimeoutMinutes,
  requireEmailVerification: settings.requireEmailVerification,
  allowGoogleAuth: settings.allowGoogleAuth,
  allowAppleAuth: settings.allowAppleAuth !== false,
});

// GET /api/admin/settings
const getSettings = async (req, res) => {
  try {
    const settings = await PlatformSettings.findOneAndUpdate(
      { key: "platform_settings" },
      { $setOnInsert: { key: "platform_settings" } },
      { upsert: true, new: true }
    );

    return res.json({
      success: true,
      data: serializeSettings(settings),
    });
  } catch (error) {
    console.error("Error fetching platform settings:", error);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

// PUT /api/admin/settings
const updateSettings = async (req, res) => {
  try {
    const allowedFields = [
      "mapProvider",
      "googleMapsApiKey",
      "googleMapsMapId",
      "platformName",
      "supportEmail",
      "safetyEmail",
      "feedbackEmail",
      "supportPhone",
      "supportWhatsappNumber",
      "supportWhatsappEnabled",
      "supportHoursText",
      "maintenanceMode",
      "registrationEnabled",
      "defaultCurrency",
      "maxUploadSizeMB",
      "sessionTimeoutMinutes",
      "requireEmailVerification",
      "allowGoogleAuth",
      "allowAppleAuth",
    ];

    const update = {};
    for (const field of allowedFields) {
      if (req.body[field] !== undefined) {
        update[field] = req.body[field];
      }
    }

    if (Object.keys(update).length === 0) {
      return res.status(400).json({
        success: false,
        message: "No valid fields to update",
      });
    }

    if (update.supportWhatsappNumber !== undefined) {
      const cleaned = String(update.supportWhatsappNumber || "").replace(/[^\d+]/g, "");
      if (cleaned && !/^\+?[1-9]\d{7,14}$/.test(cleaned)) {
        return res.status(400).json({
          success: false,
          message: "WhatsApp support number must be a valid international phone number (e.g. +2348012345678).",
        });
      }
      update.supportWhatsappNumber = cleaned;
    }

    const previousSettings = await PlatformSettings.findOne({ key: "platform_settings" });
    const mapError = validateMapSettings(update, previousSettings);
    if (mapError) return res.status(400).json({ success: false, message: mapError });
    const previousValue = previousSettings ? { ...previousSettings.toObject() } : null;
    delete previousValue?.googleMapsApiKey;
    delete previousValue?._id;
    delete previousValue?.key;
    delete previousValue?.__v;
    delete previousValue?.createdAt;
    delete previousValue?.updatedAt;

    const settings = await PlatformSettings.findOneAndUpdate(
      { key: "platform_settings" },
      { $set: update },
      { upsert: true, new: true, runValidators: true }
    );
    invalidatePlatformSettingsCache();

    const auditUpdate = { ...update };
    if ("googleMapsApiKey" in auditUpdate) auditUpdate.googleMapsApiKey = update.googleMapsApiKey ? "[configured]" : "[cleared]";
    await recordAdminAction({
      req,
      action: "PLATFORM_SETTINGS_UPDATED",
      targetType: "System",
      targetId: settings._id,
      previousValue,
      newValue: auditUpdate,
    });

    return res.json({
      success: true,
      data: serializeSettings(settings),
    });
  } catch (error) {
    if (error.name === "ValidationError") return res.status(400).json({ success: false, message: error.message });
    console.error("Error updating platform settings:", error);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

module.exports = { getSettings, updateSettings };
