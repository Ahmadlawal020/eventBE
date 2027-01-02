const FinanceSettings = require("../../models/management/financeSettings.schema");
const {
  OFFICIAL_PAYSTACK_NGN_REFUND_MIN_MINOR,
  normalizeFinanceSettings,
  primeFinanceSettingsCache,
} = require("../../services/financeSettings.service");
const {
  recordAdminAction,
} = require("../../services/management/adminAudit.service");

const parseIntegerInRange = (value, min, max, label) => {
  const num =
    typeof value === "boolean" ||
    value === null ||
    (typeof value === "string" && value.trim() === "")
      ? NaN
      : Number(value);
  if (!Number.isInteger(num) || num < min || num > max) {
    return {
      error: `${label} must be a whole number between ${min} and ${max}.`,
      value: null,
    };
  }
  return { error: null, value: num };
};

const serialiseRefundSettings = (financeSettings) => {
  const fin = normalizeFinanceSettings(financeSettings);

  return {
    event: {
      escrow: { ...fin.eventRefunds.escrow },
    },
    eventCenter: {
      escrow: { ...fin.eventCenterRefunds.escrow },
    },
    gatewayPosture: {
      officialNgnRefundMinMinor: OFFICIAL_PAYSTACK_NGN_REFUND_MIN_MINOR,
      paystackRefundsEnabled:
        fin.paystack.transfersAndWebhooks.paystackRefundsEnabled !== false,
      buyerConfirmationWindowDays: 7,
      legacyFallbackRefundDays: 7,
      noticeStaleAlertMinutes:
        fin.eventRefunds.operations.noticeStaleAlertMinutes,
      overdueBacklogAlertThreshold:
        fin.eventRefunds.operations.overdueBacklogAlertThreshold,
    },
  };
};

const getAdminRefundSettings = async (_req, res) => {
  try {
    const financeSettings = await FinanceSettings.getSingleton();
    primeFinanceSettingsCache(financeSettings);
    return res.json({
      success: true,
      data: serialiseRefundSettings(financeSettings),
    });
  } catch (error) {
    console.error("[ADMIN GET REFUND SETTINGS]", error);
    return res.status(500).json({
      success: false,
      message: "Server error fetching refund settings",
    });
  }
};

const updateAdminRefundSettings = async (req, res) => {
  try {
    const body = req.body || {};
    const financeSettings = await FinanceSettings.getSingleton();
    const previousValue = serialiseRefundSettings(financeSettings);
    const currentFinance = normalizeFinanceSettings(financeSettings);

    let eventFinanceChanged = false;
    let venueFinanceChanged = false;

    for (const [domainKey, domainBody] of [
      ["event", body.event],
      ["eventCenter", body.eventCenter],
    ]) {
      if (!domainBody || typeof domainBody !== "object") continue;
      if (domainBody.gatewayMinimumMinorByCurrency !== undefined) {
        return res.status(400).json({
          success: false,
          message:
            "Paystack minimum refund floor (₦100) is fixed by Paystack and cannot be edited.",
        });
      }
      if (domainBody.operations !== undefined) {
        return res.status(400).json({
          success: false,
          message:
            "Refund worker alert thresholds are managed as fixed operational posture.",
        });
      }
      if (
        domainBody.deadlines !== undefined ||
        domainBody.guidance !== undefined
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Direct refund deadlines and refund policy copy are set by each organiser in their listing settings, not in platform Refund Settings.",
        });
      }
      if (domainKey === "event" && domainBody.escrow) {
        const nextEvent = {
          escrow: { ...currentFinance.eventRefunds.escrow },
          deadlines: { ...currentFinance.eventRefunds.deadlines },
          gatewayMinimumMinorByCurrency: {
            ...currentFinance.eventRefunds.gatewayMinimumMinorByCurrency,
          },
          operations: { ...currentFinance.eventRefunds.operations },
        };

        if (domainBody.escrow.autoApproveCancelledBatches !== undefined) {
          if (
            typeof domainBody.escrow.autoApproveCancelledBatches !== "boolean"
          ) {
            return res.status(400).json({
              success: false,
              message: "Event autoApproveCancelledBatches must be a boolean.",
            });
          }
          nextEvent.escrow.autoApproveCancelledBatches =
            domainBody.escrow.autoApproveCancelledBatches;
          eventFinanceChanged = true;
        }
        if (domainBody.escrow.maxAutoApproveRefundMinor !== undefined) {
          const parsed = parseIntegerInRange(
            domainBody.escrow.maxAutoApproveRefundMinor,
            0,
            10000000000,
            "Event auto-approve safety cap (kobo)",
          );
          if (parsed.error) {
            return res
              .status(400)
              .json({ success: false, message: parsed.error });
          }
          nextEvent.escrow.maxAutoApproveRefundMinor = parsed.value;
          eventFinanceChanged = true;
        }

        if (eventFinanceChanged) {
          financeSettings.set("eventRefunds", nextEvent);
        }
      }

      if (domainKey === "eventCenter" && domainBody.escrow) {
        const nextVenue = {
          escrow: { ...currentFinance.eventCenterRefunds.escrow },
          deadlines: { ...currentFinance.eventCenterRefunds.deadlines },
          gatewayMinimumMinorByCurrency: {
            ...currentFinance.eventCenterRefunds.gatewayMinimumMinorByCurrency,
          },
          operations: { ...currentFinance.eventCenterRefunds.operations },
          guidance: { ...currentFinance.eventCenterRefunds.guidance },
        };

        for (const [key, label] of [
          ["autoApproveEscrowRefunds", "Venue autoApproveEscrowRefunds"],
          [
            "allowFeeWaiverToMeetGatewayMinimum",
            "Venue allowFeeWaiverToMeetGatewayMinimum",
          ],
        ]) {
          if (domainBody.escrow[key] !== undefined) {
            if (typeof domainBody.escrow[key] !== "boolean") {
              return res.status(400).json({
                success: false,
                message: `${label} must be a boolean.`,
              });
            }
            nextVenue.escrow[key] = domainBody.escrow[key];
            venueFinanceChanged = true;
          }
        }
        if (domainBody.escrow.maxAutoApproveRefundMinor !== undefined) {
          const parsed = parseIntegerInRange(
            domainBody.escrow.maxAutoApproveRefundMinor,
            0,
            10000000000,
            "Venue auto-approve safety cap (kobo)",
          );
          if (parsed.error) {
            return res
              .status(400)
              .json({ success: false, message: parsed.error });
          }
          nextVenue.escrow.maxAutoApproveRefundMinor = parsed.value;
          venueFinanceChanged = true;
        }

        if (venueFinanceChanged) {
          financeSettings.set("eventCenterRefunds", nextVenue);
        }
      }
    }

    if (!eventFinanceChanged && !venueFinanceChanged) {
      return res.status(400).json({
        success: false,
        message: "No valid refund settings were provided.",
      });
    }

    await financeSettings.save();
    primeFinanceSettingsCache(financeSettings);

    const domainsUpdated = [];
    if (eventFinanceChanged) domainsUpdated.push("event");
    if (venueFinanceChanged) domainsUpdated.push("eventCenter");

    const newValue = serialiseRefundSettings(financeSettings);
    await recordAdminAction({
      req,
      action: "REFUND_SETTINGS_UPDATED",
      targetType: "System",
      targetId: financeSettings._id,
      previousValue,
      newValue,
      metadata: { domainsUpdated },
    });

    return res.json({
      success: true,
      message: "Refund settings updated",
      data: newValue,
      domainsUpdated,
    });
  } catch (error) {
    console.error("[ADMIN UPDATE REFUND SETTINGS]", error);
    if (error.name === "ValidationError") {
      return res.status(400).json({
        success: false,
        message: Object.values(error.errors)[0]?.message || "Invalid settings",
      });
    }
    return res.status(500).json({
      success: false,
      message: "Server error updating refund settings",
    });
  }
};

module.exports = {
  getAdminRefundSettings,
  updateAdminRefundSettings,
  serialiseRefundSettings,
};
