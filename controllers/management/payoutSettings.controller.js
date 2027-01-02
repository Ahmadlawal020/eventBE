const EventSettings = require("../../models/management/eventSettings.schema");
const EventCenterSettings = require("../../models/management/eventCenterSettings.schema");
const FinanceSettings = require("../../models/management/financeSettings.schema");
const {
  REFUND_DEBT_POLICIES,
  normalizeFinanceSettings,
  primeFinanceSettingsCache,
  getEnvAutoSettlementOverride,
} = require("../../services/financeSettings.service");
const {
  recordAdminAction,
} = require("../../services/management/adminAudit.service");

const parseNumberInRange = (value, min, max, label) => {
  const num =
    typeof value === "boolean" ||
    value === null ||
    (typeof value === "string" && value.trim() === "")
      ? NaN
      : Number(value);
  if (!Number.isFinite(num) || num < min || num > max) {
    return {
      error: `${label} must be between ${min} and ${max}.`,
      value: null,
    };
  }
  return { error: null, value: num };
};

const serialisePayoutSettings = (
  eventSettings,
  venueSettings,
  financeSettings,
) => {
  const fin = normalizeFinanceSettings(financeSettings);
  const evt = eventSettings?.toObject
    ? eventSettings.toObject()
    : eventSettings || {};
  const ven = venueSettings?.toObject
    ? venueSettings.toObject()
    : venueSettings || {};
  const envAutoSettlementOverride = getEnvAutoSettlementOverride();

  return {
    shared: {
      minimumBalanceReserveMinor:
        fin.paystack.transfersAndWebhooks.minimumBalanceReserveMinor || 0,
    },
    event: {
      escrow: {
        releaseDelayHours: Number.isFinite(Number(evt.escrow?.releaseDelayHours))
          ? Number(evt.escrow.releaseDelayHours)
          : 24,
      },
      onboarding: {
        requirePayoutAccount:
          typeof evt.publishing?.requirePayoutAccount === "boolean"
            ? evt.publishing.requirePayoutAccount
            : true,
      },
      treasury: {
        ...fin.eventPayouts,
        envAutoSettlementOverride,
      },
    },
    eventCenter: {
      escrow: {
        releaseAfterCheckInHours: Number.isFinite(
          Number(ven.escrow?.releaseAfterCheckInHours),
        )
          ? Number(ven.escrow.releaseAfterCheckInHours)
          : 12,
        noShowFallbackHours: Number.isFinite(
          Number(ven.escrow?.noShowFallbackHours),
        )
          ? Number(ven.escrow.noShowFallbackHours)
          : 24,
      },
      onboarding: {
        requirePayoutAccount:
          typeof ven.publishing?.requirePayoutAccount === "boolean"
            ? ven.publishing.requirePayoutAccount
            : true,
      },
      treasury: {
        ...fin.eventCenterPayouts,
        envAutoSettlementOverride,
      },
    },
  };
};

function validateAndMergeTreasury(input, current, labelPrefix) {
  const next = { ...current };
  let changed = false;

  if (input.refundDebtPolicy !== undefined) {
    if (!REFUND_DEBT_POLICIES.includes(input.refundDebtPolicy)) {
      return {
        error: `${labelPrefix} refund debt policy must be REQUIRE_OVERRIDE, BLOCK, or ALLOW.`,
        value: null,
        changed: false,
      };
    }
    next.refundDebtPolicy = input.refundDebtPolicy;
    changed = true;
  }
  if (input.requireManualSettlementReceipt !== undefined) {
    if (typeof input.requireManualSettlementReceipt !== "boolean") {
      return {
        error: `${labelPrefix} requireManualSettlementReceipt must be a boolean.`,
        value: null,
        changed: false,
      };
    }
    next.requireManualSettlementReceipt = input.requireManualSettlementReceipt;
    changed = true;
  }
  if (input.autoProviderSettlementsEnabled !== undefined) {
    if (typeof input.autoProviderSettlementsEnabled !== "boolean") {
      return {
        error: `${labelPrefix} autoProviderSettlementsEnabled must be a boolean.`,
        value: null,
        changed: false,
      };
    }
    next.autoProviderSettlementsEnabled = input.autoProviderSettlementsEnabled;
    changed = true;
  }

  return { error: null, value: next, changed };
}

const getAdminPayoutSettings = async (_req, res) => {
  try {
    const [eventSettings, venueSettings, financeSettings] = await Promise.all([
      EventSettings.getSingleton(),
      EventCenterSettings.getSingleton(),
      FinanceSettings.getSingleton(),
    ]);
    primeFinanceSettingsCache(financeSettings);
    return res.json({
      success: true,
      data: serialisePayoutSettings(
        eventSettings,
        venueSettings,
        financeSettings,
      ),
    });
  } catch (error) {
    console.error("[ADMIN GET PAYOUT SETTINGS]", error);
    return res.status(500).json({
      success: false,
      message: "Server error fetching payout settings",
    });
  }
};

const updateAdminPayoutSettings = async (req, res) => {
  try {
    const body = req.body || {};
    const [eventSettings, venueSettings, financeSettings] = await Promise.all([
      EventSettings.getSingleton(),
      EventCenterSettings.getSingleton(),
      FinanceSettings.getSingleton(),
    ]);
    const previousValue = serialisePayoutSettings(
      eventSettings,
      venueSettings,
      financeSettings,
    );
    const currentFinance = normalizeFinanceSettings(financeSettings);

    let eventChanged = false;
    let venueChanged = false;
    let eventFinanceChanged = false;
    let venueFinanceChanged = false;
    let sharedFinanceChanged = false;

    if (
      body.shared &&
      typeof body.shared === "object" &&
      body.shared.minimumBalanceReserveMinor !== undefined
    ) {
      const rawReserve = body.shared.minimumBalanceReserveMinor;
      const parsedReserve =
        typeof rawReserve === "boolean" ||
        rawReserve === null ||
        (typeof rawReserve === "string" && rawReserve.trim() === "")
          ? NaN
          : Number(rawReserve);
      if (
        !Number.isInteger(parsedReserve) ||
        parsedReserve < 0 ||
        parsedReserve > 1000000000
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Minimum Paystack balance reserve must be a whole number between 0 and 1000000000 kobo.",
        });
      }
      financeSettings.set("paystack", {
        ...currentFinance.paystack,
        transfersAndWebhooks: {
          ...currentFinance.paystack.transfersAndWebhooks,
          minimumBalanceReserveMinor: parsedReserve,
        },
      });
      sharedFinanceChanged = true;
    }

    if (body.event && typeof body.event === "object") {
      if (body.event.escrow?.releaseDelayHours !== undefined) {
        const parsed = parseNumberInRange(
          body.event.escrow.releaseDelayHours,
          0,
          336,
          "Event escrow release delay",
        );
        if (parsed.error) {
          return res.status(400).json({ success: false, message: parsed.error });
        }
        eventSettings.set("escrow", {
          ...(eventSettings.escrow?.toObject?.() || eventSettings.escrow || {}),
          releaseDelayHours: parsed.value,
        });
        eventChanged = true;
      }

      if (body.event.onboarding?.requirePayoutAccount !== undefined) {
        if (typeof body.event.onboarding.requirePayoutAccount !== "boolean") {
          return res.status(400).json({
            success: false,
            message: "Event requirePayoutAccount must be a boolean.",
          });
        }
        eventSettings.set("publishing", {
          ...(eventSettings.publishing?.toObject?.() ||
            eventSettings.publishing ||
            {}),
          requirePayoutAccount: body.event.onboarding.requirePayoutAccount,
        });
        eventChanged = true;
      }

      if (body.event.treasury && typeof body.event.treasury === "object") {
        const merged = validateAndMergeTreasury(
          body.event.treasury,
          currentFinance.eventPayouts,
          "Event",
        );
        if (merged.error) {
          return res.status(400).json({ success: false, message: merged.error });
        }
        if (merged.changed) {
          financeSettings.set("eventPayouts", merged.value);
          eventFinanceChanged = true;
        }
      }
    }

    if (body.eventCenter && typeof body.eventCenter === "object") {
      if (
        body.eventCenter.escrow &&
        typeof body.eventCenter.escrow === "object"
      ) {
        const nextVenueEscrow = {
          ...(venueSettings.escrow?.toObject?.() || venueSettings.escrow || {}),
        };
        let escrowDirty = false;
        if (body.eventCenter.escrow.releaseAfterCheckInHours !== undefined) {
          const parsed = parseNumberInRange(
            body.eventCenter.escrow.releaseAfterCheckInHours,
            0,
            168,
            "Venue post-check-in release delay",
          );
          if (parsed.error) {
            return res
              .status(400)
              .json({ success: false, message: parsed.error });
          }
          nextVenueEscrow.releaseAfterCheckInHours = parsed.value;
          escrowDirty = true;
        }
        if (body.eventCenter.escrow.noShowFallbackHours !== undefined) {
          const parsed = parseNumberInRange(
            body.eventCenter.escrow.noShowFallbackHours,
            0,
            336,
            "Venue no-show fallback release delay",
          );
          if (parsed.error) {
            return res
              .status(400)
              .json({ success: false, message: parsed.error });
          }
          nextVenueEscrow.noShowFallbackHours = parsed.value;
          escrowDirty = true;
        }
        if (escrowDirty) {
          venueSettings.set("escrow", nextVenueEscrow);
          venueChanged = true;
        }
      }

      if (body.eventCenter.onboarding?.requirePayoutAccount !== undefined) {
        if (
          typeof body.eventCenter.onboarding.requirePayoutAccount !== "boolean"
        ) {
          return res.status(400).json({
            success: false,
            message: "Venue requirePayoutAccount must be a boolean.",
          });
        }
        venueSettings.set("publishing", {
          ...(venueSettings.publishing?.toObject?.() ||
            venueSettings.publishing ||
            {}),
          requirePayoutAccount:
            body.eventCenter.onboarding.requirePayoutAccount,
        });
        venueChanged = true;
      }

      if (
        body.eventCenter.treasury &&
        typeof body.eventCenter.treasury === "object"
      ) {
        const merged = validateAndMergeTreasury(
          body.eventCenter.treasury,
          currentFinance.eventCenterPayouts,
          "Venue",
        );
        if (merged.error) {
          return res.status(400).json({ success: false, message: merged.error });
        }
        if (merged.changed) {
          financeSettings.set("eventCenterPayouts", merged.value);
          venueFinanceChanged = true;
        }
      }
    }

    const financeChanged =
      eventFinanceChanged || venueFinanceChanged || sharedFinanceChanged;
    if (!eventChanged && !venueChanged && !financeChanged) {
      return res.status(400).json({
        success: false,
        message: "No valid payout settings were provided.",
      });
    }

    await Promise.all([
      eventChanged ? eventSettings.save() : null,
      venueChanged ? venueSettings.save() : null,
      financeChanged ? financeSettings.save() : null,
    ]);
    primeFinanceSettingsCache(financeSettings);

    const newValue = serialisePayoutSettings(
      eventSettings,
      venueSettings,
      financeSettings,
    );

    const domainsUpdated = [];
    if (eventChanged || eventFinanceChanged) domainsUpdated.push("event");
    if (venueChanged || venueFinanceChanged) domainsUpdated.push("eventCenter");
    if (sharedFinanceChanged) domainsUpdated.push("shared");

    let eventEscrowSync = null;
    if (
      previousValue.event.escrow.releaseDelayHours !==
      newValue.event.escrow.releaseDelayHours
    ) {
      try {
        const eventPayoutService = require("../../services/eventPayout.service");
        if (typeof eventPayoutService?.syncHoldingEventPayouts === "function") {
          eventEscrowSync = await eventPayoutService.syncHoldingEventPayouts();
        }
      } catch (syncError) {
        console.error("[ADMIN PAYOUT SETTINGS EVENT SYNC]", syncError);
      }
    }

    let venueEscrowSync = null;
    if (
      previousValue.eventCenter.escrow.releaseAfterCheckInHours !==
        newValue.eventCenter.escrow.releaseAfterCheckInHours ||
      previousValue.eventCenter.escrow.noShowFallbackHours !==
        newValue.eventCenter.escrow.noShowFallbackHours
    ) {
      try {
        const venuePayoutService = require("../../services/venuePayout.service");
        if (typeof venuePayoutService?.syncHoldingVenuePayouts === "function") {
          venueEscrowSync = await venuePayoutService.syncHoldingVenuePayouts();
        }
      } catch (syncError) {
        console.error("[ADMIN PAYOUT SETTINGS VENUE SYNC]", syncError);
      }
    }

    await recordAdminAction({
      req,
      action: "PAYOUT_SETTINGS_UPDATED",
      targetType: "System",
      targetId: financeSettings._id,
      previousValue,
      newValue,
      metadata: { domainsUpdated },
    });

    return res.json({
      success: true,
      message: "Payout settings updated",
      data: newValue,
      domainsUpdated,
      ...(eventEscrowSync ? { eventEscrowSync } : {}),
      ...(venueEscrowSync ? { venueEscrowSync } : {}),
    });
  } catch (error) {
    console.error("[ADMIN UPDATE PAYOUT SETTINGS]", error);
    if (error.name === "ValidationError") {
      return res.status(400).json({
        success: false,
        message: Object.values(error.errors)[0]?.message || "Invalid settings",
      });
    }
    return res.status(500).json({
      success: false,
      message: "Server error updating payout settings",
    });
  }
};

module.exports = {
  getAdminPayoutSettings,
  updateAdminPayoutSettings,
  serialisePayoutSettings,
};
