const PlatformSettings = require("../../models/management/platformSettings.schema");
const { getPlatformEmailDefaults, isValidEmailAddress, pickEmail } = require("../../config/platformEmails");
const { validateMapSettings, publicMapConfig } = require("../../services/mapSettings.service");
const { recordAdminAction } = require("../../services/management/adminAudit.service");
const { invalidatePlatformSettingsCache } = require("../../services/platformSettings.service");
const {
  normalizeMobileAppPolicies,
  validateMobileAppPoliciesInput,
} = require("../../services/appVersionPolicy.service");
const {
  normalizeMaintenanceConfig,
  validateMaintenanceConfigInput,
} = require("../../services/maintenancePolicy.service");

const serializeSettings = (settings) => {
  const emailDefaults = getPlatformEmailDefaults();
  const supportEmail = settings.supportEmail || emailDefaults.supportEmail;
  return {
    ...publicMapConfig(settings),
    googleMapsApiKey: settings.googleMapsApiKey || "",
    googleMapsMapId: settings.googleMapsMapId || "",
    platformName: settings.platformName,
    supportEmail,
    replyToEmail: settings.replyToEmail || pickEmail(process.env.EMAIL_REPLY_TO, supportEmail),
    safetyEmail: settings.safetyEmail || emailDefaults.safetyEmail,
    feedbackEmail: settings.feedbackEmail || emailDefaults.feedbackEmail,
    legalEmail: settings.legalEmail || emailDefaults.legalEmail,
    privacyEmail: settings.privacyEmail || emailDefaults.privacyEmail,
    supportPhone: settings.supportPhone,
    supportWhatsappNumber: settings.supportWhatsappNumber || "",
    supportWhatsappEnabled: Boolean(settings.supportWhatsappEnabled),
    supportHoursText:
      settings.supportHoursText ||
      "Mon–Sat: 8:00 AM – 8:00 PM (WAT) • Sun: 10:00 AM – 6:00 PM",
    maintenanceMode: settings.maintenanceMode,
    maintenanceConfig: normalizeMaintenanceConfig(settings),
    registrationEnabled: settings.registrationEnabled,
    defaultCurrency: settings.defaultCurrency,
    maxUploadSizeMB: settings.maxUploadSizeMB,
    sessionTimeoutMinutes: settings.sessionTimeoutMinutes,
    requireEmailVerification: settings.requireEmailVerification,
    allowGoogleAuth: settings.allowGoogleAuth,
    allowAppleAuth: settings.allowAppleAuth !== false,
    mobileAppPolicies: normalizeMobileAppPolicies(settings.mobileAppPolicies, {
      includeDefaultStoreFallbacks: false,
    }),
  };
};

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
      "replyToEmail",
      "safetyEmail",
      "feedbackEmail",
      "legalEmail",
      "privacyEmail",
      "supportPhone",
      "supportWhatsappNumber",
      "supportWhatsappEnabled",
      "supportHoursText",
      "maintenanceMode",
      "maintenanceConfig",
      "registrationEnabled",
      "defaultCurrency",
      "maxUploadSizeMB",
      "sessionTimeoutMinutes",
      "requireEmailVerification",
      "allowGoogleAuth",
      "allowAppleAuth",
      "mobileAppPolicies",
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

    const emailFieldLabels = {
      supportEmail: "Support email",
      replyToEmail: "Reply-To email",
      safetyEmail: "Trust & Safety email",
      feedbackEmail: "Product feedback email",
      legalEmail: "Legal email",
      privacyEmail: "Privacy email",
    };
    for (const [field, label] of Object.entries(emailFieldLabels)) {
      if (update[field] !== undefined) {
        const cleanedEmail = String(update[field] || "").trim().toLowerCase();
        if (field === "supportEmail" && !cleanedEmail) {
          return res.status(400).json({
            success: false,
            message: "Support email is required.",
          });
        }
        if (cleanedEmail && !isValidEmailAddress(cleanedEmail)) {
          return res.status(400).json({
            success: false,
            message: `${label} must be a valid email address.`,
          });
        }
        update[field] = cleanedEmail;
      }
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
    if (update.mobileAppPolicies !== undefined) {
      const { error: policyError, value: normalizedPolicies } = validateMobileAppPoliciesInput(
        update.mobileAppPolicies,
        previousSettings?.mobileAppPolicies,
      );
      if (policyError) return res.status(400).json({ success: false, message: policyError });
      update.mobileAppPolicies = normalizedPolicies;
    }
    if (update.maintenanceConfig !== undefined) {
      const { error: maintError, value: normalizedMaint } = validateMaintenanceConfigInput(
        update.maintenanceConfig,
        previousSettings,
      );
      if (maintError) return res.status(400).json({ success: false, message: maintError });
      update.maintenanceConfig = normalizedMaint;
      update.maintenanceMode = normalizedMaint.globalMode !== "none";
    } else if (update.maintenanceMode !== undefined) {
      const currentMaint = normalizeMaintenanceConfig(previousSettings);
      update.maintenanceConfig = {
        ...currentMaint,
        globalMode: update.maintenanceMode ? "full" : "none",
      };
    }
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
