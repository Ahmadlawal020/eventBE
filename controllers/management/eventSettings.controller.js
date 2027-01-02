const EventSettings = require("../../models/management/eventSettings.schema");
const {
  recordAdminAction,
} = require("../../services/management/adminAudit.service");
const {
  getEventSettings,
  publicEventSettings,
} = require("../../services/eventSettings.service");

const SECTION_FIELDS = {
  general: [
    "eventCreationEnabled",
    "defaultTimezone",
    "defaultCurrency",
  ],
  publishing: [
    "autoPublishVerifiedOrganisers",
    "requireIdentityVerification",
    "requirePayoutAccount",
    "requireCoverImage",
    "minimumImages",
    "minLeadTimeHours",
    "maxDurationDays",
  ],
  contentLimits: [
    "maxTitleLength",
    "maxShortDescriptionLength",
    "maxDescriptionLength",
    "minImages",
    "maxImages",
  ],
  ticketing: [
    "freeEventsEnabled",
    "paidEventsEnabled",
    "onSiteTicketsEnabled",
    "maxTicketTiers",
    "maxTicketsPerOrder",
    "salesCutoffMinutes",
    "reservationExpiryMinutes",
  ],
  pricing: [
    "feeCollectionMode",
    "minimumBasePrice",
    "minimumBasePrices",
  ],
  lifecycle: ["autoCompletePastEvents", "completionGraceHours"],
  escrow: ["releaseDelayHours"],
  guidance: [
    "defaultRefundPolicy",
    "defaultArrivalNotes",
    "defaultParkingInformation",
    "defaultCheckInInstructions",
  ],
};


const serialise = (settings) => {
  const value = settings.toObject();
  delete value._id;
  delete value.__v;
  delete value.key;
  if (value.general) delete value.general.draftsEnabled;
  if (value.ticketing) {
    value.ticketing.reservationExpiryMinutes = Number.isInteger(
      Number(value.ticketing.reservationExpiryMinutes),
    )
      ? Math.min(120, Math.max(10, Number(value.ticketing.reservationExpiryMinutes)))
      : 30;
  }
  value.escrow = {
    releaseDelayHours: Number.isFinite(Number(value.escrow?.releaseDelayHours))
      ? Number(value.escrow.releaseDelayHours)
      : 24,
  };
  return value;
};

const pick = (source, fields) =>
  Object.fromEntries(
    fields
      .filter((field) => source?.[field] !== undefined)
      .map((field) => [field, source[field]]),
  );

const getAdminEventSettings = async (_req, res) => {
  try {
    const settings = await getEventSettings();
    return res.json({ success: true, data: serialise(settings) });
  } catch (error) {
    console.error("[ADMIN GET EVENT SETTINGS]", error);
    return res.status(500).json({
      success: false,
      message: "Server error fetching event settings",
    });
  }
};

const updateAdminEventSettings = async (req, res) => {
  try {
    const settings = await getEventSettings();
    const previousValue = serialise(settings);
    let changed = false;

    if (req.body.ticketing?.reservationExpiryMinutes !== undefined) {
      const rawExpiry = req.body.ticketing.reservationExpiryMinutes;
      const parsedExpiry =
        typeof rawExpiry === "boolean" ||
        rawExpiry === null ||
        (typeof rawExpiry === "string" && rawExpiry.trim() === "")
          ? NaN
          : Number(rawExpiry);
      if (
        !Number.isInteger(parsedExpiry) ||
        parsedExpiry < 10 ||
        parsedExpiry > 120
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Checkout reservation expiry must be a whole number between 10 and 120 minutes.",
        });
      }
      req.body.ticketing.reservationExpiryMinutes = parsedExpiry;
    }

    if (req.body.escrow?.releaseDelayHours !== undefined) {
      const rawDelay = req.body.escrow.releaseDelayHours;
      const parsedDelay =
        typeof rawDelay === "boolean" ||
        rawDelay === null ||
        (typeof rawDelay === "string" && rawDelay.trim() === "")
          ? NaN
          : Number(rawDelay);
      if (!Number.isFinite(parsedDelay) || parsedDelay < 0 || parsedDelay > 336) {
        return res.status(400).json({
          success: false,
          message: "Escrow release delay must be between 0 and 336 hours.",
        });
      }
      req.body.escrow.releaseDelayHours = parsedDelay;
    }

    for (const [section, fields] of Object.entries(SECTION_FIELDS)) {
      if (!req.body[section]) continue;
      const current = previousValue[section] || {};
      const picked = pick(req.body[section], fields);
      if (!Object.keys(picked).length) continue;
      if (section === "pricing" && req.body.pricing?.minimumBasePrices) {
        picked.minimumBasePrices = {
          ...(current.minimumBasePrices || {}),
          ...req.body.pricing.minimumBasePrices,
        };
      }
      settings.set(section, { ...current, ...picked });
      changed = true;
    }

    if (!changed) {
      return res.status(400).json({
        success: false,
        message: "No valid event settings were provided",
      });
    }

    if (req.body.contentLimits?.minImages !== undefined && req.body.publishing?.minimumImages === undefined) {
      settings.publishing.minimumImages = settings.contentLimits.minImages;
    } else if (req.body.publishing?.minimumImages !== undefined && req.body.contentLimits?.minImages === undefined) {
      settings.contentLimits.minImages = settings.publishing.minimumImages;
    }

    try { new Intl.DateTimeFormat("en", { timeZone: settings.general.defaultTimezone }).format(); }
    catch { return res.status(400).json({ message: "Choose a valid IANA timezone." }); }
    if (!["NGN", "USD", "EUR", "GBP", "AED", "SAR", "GHS", "KES", "ZAR"].includes(settings.general.defaultCurrency)) return res.status(400).json({ message: "Choose a supported default currency." });
    const effectiveMinImages = Math.max(settings.contentLimits.minImages ?? 0, settings.publishing.minimumImages ?? 0, settings.publishing.requireCoverImage ? 1 : 0);
    if (effectiveMinImages > settings.contentLimits.maxImages) {
      return res.status(400).json({
        success: false,
        message: "Minimum event images cannot exceed maximum event images",
      });
    }

    await settings.save();
    const newValue = serialise(settings);
    const escrowDelayChanged =
      previousValue.escrow?.releaseDelayHours !==
      newValue.escrow?.releaseDelayHours;

    let escrowSync = null;
    if (escrowDelayChanged) {
      try {
        const payoutService = require("../../services/eventPayout.service");
        if (typeof payoutService?.syncHoldingEventPayouts === "function") {
          escrowSync = await payoutService.syncHoldingEventPayouts();
        }
      } catch (syncError) {
        console.error("[ADMIN EVENT SETTINGS ESCROW SYNC]", syncError);
      }
    }

    await recordAdminAction({
      req,
      action: "EVENT_SETTINGS_UPDATED",
      targetType: "System",
      targetId: settings._id,
      previousValue,
      newValue,
    });

    return res.json({
      success: true,
      message: "Event settings updated",
      data: newValue,
      ...(escrowSync ? { escrowSync } : {}),
    });
  } catch (error) {
    console.error("[ADMIN UPDATE EVENT SETTINGS]", error);
    if (error.name === "ValidationError") {
      return res.status(400).json({
        success: false,
        message: Object.values(error.errors)[0]?.message || "Invalid settings",
      });
    }
    return res.status(500).json({
      success: false,
      message: "Server error updating event settings",
    });
  }
};

const getPublicEventSettings = async (_req, res) => {
  try {
    const settings = await require("../../services/eventSettings.service").getEffectiveEventSettings();
    return res.json({ success: true, data: publicEventSettings(settings) });
  } catch (error) {
    console.error("[GET EVENT SETTINGS]", error);
    return res.status(500).json({
      success: false,
      message: "Server error fetching event configuration",
    });
  }
};

module.exports = {
  getAdminEventSettings,
  getPublicEventSettings,
  updateAdminEventSettings,
};
