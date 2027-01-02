const mongoose = require("mongoose");
const FinanceSettings = require("../../models/management/financeSettings.schema");
const PaystackReconciliationRun = require("../../models/management/paystackReconciliationRun.schema");
const paymentService = require("../../services/payment");
const {
  PAYSTACK_CHECKOUT_CHANNELS,
  PAYSTACK_SPLIT_BEARERS,
  OFFICIAL_PAYSTACK_NGN_TARIFF,
  OFFICIAL_PAYSTACK_NGN_TRANSFER_FEES,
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

function maskKeyPrefix(key) {
  if (!key || typeof key !== "string") return null;
  const trimmed = key.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("sk_live_")) return "sk_live_••••";
  if (trimmed.startsWith("sk_test_")) return "sk_test_••••";
  if (trimmed.startsWith("pk_live_")) return "pk_live_••••";
  if (trimmed.startsWith("pk_test_")) return "pk_test_••••";
  return "Configured";
}

function buildConnectionStatus() {
  const secretKey =
    process.env.PAYMENT_SECRET_KEY || process.env.PAYSTACK_SECRET_KEY || "";
  const publicKey =
    process.env.PAYMENT_PUBLIC_KEY || process.env.PAYSTACK_PUBLIC_KEY || "";
  const webhookSecret =
    process.env.PAYSTACK_WEBHOOK_SECRET ||
    process.env.PAYMENT_WEBHOOK_SECRET ||
    "";

  const environmentMode = secretKey.startsWith("sk_live_")
    ? "LIVE"
    : secretKey.startsWith("sk_test_")
      ? "TEST"
      : secretKey.trim()
        ? "CUSTOM"
        : "UNCONFIGURED";

  const webhookSigningMode = webhookSecret.trim()
    ? "V1_PAYSTACK_SIGNATURE"
    : secretKey.trim()
      ? "LEGACY_HMAC_SHA512"
      : "UNCONFIGURED";

  return {
    provider: process.env.PAYMENT_PROVIDER || "paystack",
    environmentMode,
    secretKeyConfigured: Boolean(secretKey.trim()),
    secretKeyPrefix: maskKeyPrefix(secretKey),
    publicKeyConfigured: Boolean(publicKey.trim()),
    publicKeyPrefix: maskKeyPrefix(publicKey),
    webhookSigningMode,
    webhookPath: "/api/webhooks/payment",
  };
}

async function loadLatestReconciliation() {
  if (mongoose.connection.readyState !== 1) return null;
  try {
    const run = await PaystackReconciliationRun.findOne({ currency: "NGN" })
      .sort({ ranAt: -1 })
      .select("status ranAt clearingVarianceMinor coverageSurplusMinor variances")
      .lean();
    return run || null;
  } catch {
    return null;
  }
}

function serialisePaystackSettings(financeSettings, lastReconciliation = null) {
  const fin = normalizeFinanceSettings(financeSettings);
  return {
    ...fin.paystack,
    officialNgnTariff: OFFICIAL_PAYSTACK_NGN_TARIFF,
    officialTransferFees: OFFICIAL_PAYSTACK_NGN_TRANSFER_FEES,
    connection: buildConnectionStatus(),
    lastReconciliation,
  };
}

const getAdminPaystackSettings = async (_req, res) => {
  try {
    const [financeSettings, lastReconciliation] = await Promise.all([
      FinanceSettings.getSingleton(),
      loadLatestReconciliation(),
    ]);
    primeFinanceSettingsCache(financeSettings);
    return res.json({
      success: true,
      data: serialisePaystackSettings(financeSettings, lastReconciliation),
    });
  } catch (error) {
    console.error("[ADMIN GET PAYSTACK SETTINGS]", error);
    return res.status(500).json({
      success: false,
      message: "Server error fetching Paystack settings",
    });
  }
};

const updateAdminPaystackSettings = async (req, res) => {
  try {
    const body = req.body || {};
    const financeSettings = await FinanceSettings.getSingleton();
    const currentFinance = normalizeFinanceSettings(financeSettings);
    const previousValue = { ...currentFinance.paystack };

    const next = {
      checkout: {
        ...currentFinance.paystack.checkout,
        enabledChannels: [...currentFinance.paystack.checkout.enabledChannels],
        supportedCurrencies: ["NGN"],
      },
      processingFees: {
        passGatewayFeeToBuyer:
          currentFinance.paystack.processingFees.passGatewayFeeToBuyer,
        ...OFFICIAL_PAYSTACK_NGN_TARIFF,
      },
      transfersAndWebhooks: {
        ...currentFinance.paystack.transfersAndWebhooks,
        apiTimeoutSeconds: 30,
        webhookReplayWindowSeconds: 300,
      },
    };

    let changed = false;

    if (body.checkout && typeof body.checkout === "object") {
      if (body.checkout.onlineCheckoutEnabled !== undefined) {
        if (typeof body.checkout.onlineCheckoutEnabled !== "boolean") {
          return res.status(400).json({
            success: false,
            message: "onlineCheckoutEnabled must be a boolean.",
          });
        }
        next.checkout.onlineCheckoutEnabled =
          body.checkout.onlineCheckoutEnabled;
        changed = true;
      }

      if (body.checkout.restrictChannels !== undefined) {
        if (typeof body.checkout.restrictChannels !== "boolean") {
          return res.status(400).json({
            success: false,
            message: "restrictChannels must be a boolean.",
          });
        }
        next.checkout.restrictChannels = body.checkout.restrictChannels;
        changed = true;
      }

      if (body.checkout.enabledChannels !== undefined) {
        if (!Array.isArray(body.checkout.enabledChannels)) {
          return res.status(400).json({
            success: false,
            message: "enabledChannels must be an array.",
          });
        }
        const normalizedChannels = [
          ...new Set(
            body.checkout.enabledChannels.map((c) =>
              String(c || "").trim().toLowerCase(),
            ),
          ),
        ];
        if (
          normalizedChannels.some(
            (c) => !PAYSTACK_CHECKOUT_CHANNELS.includes(c),
          )
        ) {
          return res.status(400).json({
            success: false,
            message: `enabledChannels may only contain NGN channels: ${PAYSTACK_CHECKOUT_CHANNELS.join(", ")}.`,
          });
        }
        next.checkout.enabledChannels = normalizedChannels;
        changed = true;
      }

      if (
        next.checkout.restrictChannels &&
        next.checkout.enabledChannels.length === 0
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Select at least one Paystack channel when channel restriction is enabled.",
        });
      }

      if (body.checkout.supportedCurrencies !== undefined) {
        if (!Array.isArray(body.checkout.supportedCurrencies)) {
          return res.status(400).json({
            success: false,
            message: "supportedCurrencies must be an array.",
          });
        }
        const normalizedCurrencies = [
          ...new Set(
            body.checkout.supportedCurrencies.map((c) =>
              String(c || "").trim().toUpperCase(),
            ),
          ),
        ];
        if (
          normalizedCurrencies.length !== 1 ||
          normalizedCurrencies[0] !== "NGN"
        ) {
          return res.status(400).json({
            success: false,
            message: "Only NGN is supported on the active Paystack rail.",
          });
        }
      }
    }

    if (body.processingFees && typeof body.processingFees === "object") {
      for (const lockedField of [
        "ngnPercent",
        "ngnFlatFeeMinor",
        "ngnFlatThresholdMinor",
        "ngnCapMinor",
      ]) {
        if (body.processingFees[lockedField] !== undefined) {
          return res.status(400).json({
            success: false,
            message:
              "Official Paystack NGN processing fee tariff is fixed by Paystack and cannot be edited.",
          });
        }
      }

      if (body.processingFees.passGatewayFeeToBuyer !== undefined) {
        if (typeof body.processingFees.passGatewayFeeToBuyer !== "boolean") {
          return res.status(400).json({
            success: false,
            message: "passGatewayFeeToBuyer must be a boolean.",
          });
        }
        next.processingFees.passGatewayFeeToBuyer =
          body.processingFees.passGatewayFeeToBuyer;
        changed = true;
      }
    }

    if (
      body.transfersAndWebhooks &&
      typeof body.transfersAndWebhooks === "object"
    ) {
      if (
        body.transfersAndWebhooks.apiTimeoutSeconds !== undefined ||
        body.transfersAndWebhooks.webhookReplayWindowSeconds !== undefined
      ) {
        return res.status(400).json({
          success: false,
          message:
            "API timeout and webhook replay window are managed as fixed server posture.",
        });
      }

      if (body.transfersAndWebhooks.splitFeeBearer !== undefined) {
        const bearer = String(
          body.transfersAndWebhooks.splitFeeBearer || "",
        ).trim();
        if (!PAYSTACK_SPLIT_BEARERS.includes(bearer)) {
          return res.status(400).json({
            success: false,
            message: `splitFeeBearer must be one of: ${PAYSTACK_SPLIT_BEARERS.join(", ")}.`,
          });
        }
        next.transfersAndWebhooks.splitFeeBearer = bearer;
        changed = true;
      }

      if (body.transfersAndWebhooks.paystackTransfersEnabled !== undefined) {
        if (
          typeof body.transfersAndWebhooks.paystackTransfersEnabled !==
          "boolean"
        ) {
          return res.status(400).json({
            success: false,
            message: "paystackTransfersEnabled must be a boolean.",
          });
        }
        next.transfersAndWebhooks.paystackTransfersEnabled =
          body.transfersAndWebhooks.paystackTransfersEnabled;
        changed = true;
      }

      if (body.transfersAndWebhooks.paystackRefundsEnabled !== undefined) {
        if (
          typeof body.transfersAndWebhooks.paystackRefundsEnabled !== "boolean"
        ) {
          return res.status(400).json({
            success: false,
            message: "paystackRefundsEnabled must be a boolean.",
          });
        }
        next.transfersAndWebhooks.paystackRefundsEnabled =
          body.transfersAndWebhooks.paystackRefundsEnabled;
        changed = true;
      }

      if (body.transfersAndWebhooks.maxSingleTransferMinor !== undefined) {
        const parsed = parseIntegerInRange(
          body.transfersAndWebhooks.maxSingleTransferMinor,
          0,
          10000000000,
          "Single Paystack transfer ceiling (kobo)",
        );
        if (parsed.error) {
          return res.status(400).json({ success: false, message: parsed.error });
        }
        next.transfersAndWebhooks.maxSingleTransferMinor = parsed.value;
        changed = true;
      }

      if (body.transfersAndWebhooks.minimumBalanceReserveMinor !== undefined) {
        const parsed = parseIntegerInRange(
          body.transfersAndWebhooks.minimumBalanceReserveMinor,
          0,
          1000000000,
          "Minimum Paystack balance reserve (kobo)",
        );
        if (parsed.error) {
          return res.status(400).json({ success: false, message: parsed.error });
        }
        next.transfersAndWebhooks.minimumBalanceReserveMinor = parsed.value;
        changed = true;
      }
    }

    if (!changed) {
      return res.status(400).json({
        success: false,
        message: "No valid Paystack settings were provided.",
      });
    }

    financeSettings.set("paystack", next);
    await financeSettings.save();
    primeFinanceSettingsCache(financeSettings);

    const newValue = normalizeFinanceSettings(financeSettings).paystack;
    await recordAdminAction({
      req,
      action: "PAYSTACK_SETTINGS_UPDATED",
      targetType: "System",
      targetId: financeSettings._id,
      previousValue,
      newValue,
    });

    const lastReconciliation = await loadLatestReconciliation();
    return res.json({
      success: true,
      message: "Paystack settings updated",
      data: serialisePaystackSettings(financeSettings, lastReconciliation),
    });
  } catch (error) {
    console.error("[ADMIN UPDATE PAYSTACK SETTINGS]", error);
    if (error.name === "ValidationError") {
      return res.status(400).json({
        success: false,
        message: Object.values(error.errors)[0]?.message || "Invalid settings",
      });
    }
    return res.status(500).json({
      success: false,
      message: "Server error updating Paystack settings",
    });
  }
};

const testAdminPaystackConnection = async (_req, res) => {
  const start = Date.now();
  let reserveMinor = 0;
  try {
    const financeSettings = await FinanceSettings.getSingleton();
    primeFinanceSettingsCache(financeSettings);
    const fin = normalizeFinanceSettings(financeSettings);
    reserveMinor =
      fin.paystack.transfersAndWebhooks.minimumBalanceReserveMinor || 0;

    const rawBalances = await paymentService
      .getPaymentGateway("paystack")
      .getBalance();
    const latencyMs = Date.now() - start;
    const balances = (Array.isArray(rawBalances) ? rawBalances : []).map(
      (item) => ({
        currency: String(item?.currency || "NGN").toUpperCase(),
        balanceMinor: Math.round(Number(item?.balance || 0)),
      }),
    );
    const ngnRow = balances.find((b) => b.currency === "NGN");
    const belowReserveFloor =
      reserveMinor > 0 && ngnRow ? ngnRow.balanceMinor <= reserveMinor : false;

    return res.json({
      success: true,
      data: {
        connected: true,
        latencyMs,
        checkedAt: new Date().toISOString(),
        balances,
        reserveMinor,
        belowReserveFloor,
      },
    });
  } catch (error) {
    const latencyMs = Date.now() - start;
    const providerMessage =
      typeof error?.response?.data?.message === "string"
        ? error.response.data.message.trim()
        : "";
    return res.json({
      success: true,
      data: {
        connected: false,
        latencyMs,
        checkedAt: new Date().toISOString(),
        errorMessage:
          providerMessage ||
          error?.message ||
          "Could not connect to Paystack API.",
        balances: [],
        reserveMinor,
        belowReserveFloor: false,
      },
    });
  }
};

module.exports = {
  maskKeyPrefix,
  buildConnectionStatus,
  serialisePaystackSettings,
  getAdminPaystackSettings,
  updateAdminPaystackSettings,
  testAdminPaystackConnection,
};
