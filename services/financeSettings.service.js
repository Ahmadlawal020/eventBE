const mongoose = require("mongoose");
const FinanceSettings = require("../models/management/financeSettings.schema");

const REFUND_CURRENCIES = ["NGN", "GHS", "KES", "ZAR", "USD", "XOF"];
const REFUND_DEBT_POLICIES = ["REQUIRE_OVERRIDE", "BLOCK", "ALLOW"];

const PAYSTACK_CHECKOUT_CHANNELS = [
  "card",
  "bank",
  "bank_transfer",
  "ussd",
  "qr",
];
const PAYSTACK_CHECKOUT_CURRENCIES = ["NGN"];
const PAYSTACK_SPLIT_BEARERS = ["subaccount", "account"];

const OFFICIAL_PAYSTACK_NGN_TARIFF = Object.freeze({
  ngnPercent: 1.5,
  ngnFlatFeeMinor: 10000,
  ngnFlatThresholdMinor: 250000,
  ngnCapMinor: 200000,
});

const OFFICIAL_PAYSTACK_NGN_TRANSFER_FEES = Object.freeze([
  { maxMajor: 5000, feeMajor: 10 },
  { maxMajor: 50000, feeMajor: 25 },
  { maxMajor: null, feeMajor: 50 },
]);

const DEFAULT_PAYSTACK_SETTINGS = {
  checkout: {
    onlineCheckoutEnabled: true,
    restrictChannels: false,
    enabledChannels: ["card", "bank", "bank_transfer", "ussd"],
    supportedCurrencies: ["NGN"],
    reservationExpiryMinutes: 30,
  },
  processingFees: {
    passGatewayFeeToBuyer: true,
    ...OFFICIAL_PAYSTACK_NGN_TARIFF,
  },
  transfersAndWebhooks: {
    splitFeeBearer: "subaccount",
    paystackTransfersEnabled: true,
    paystackRefundsEnabled: true,
    maxSingleTransferMinor: 0,
    minimumBalanceReserveMinor: 0,
    apiTimeoutSeconds: 30,
    webhookReplayWindowSeconds: 300,
  },
};

const OFFICIAL_PAYSTACK_NGN_REFUND_MIN_MINOR = 10000;

const DEFAULT_GATEWAY_MINIMUMS = {
  NGN: OFFICIAL_PAYSTACK_NGN_REFUND_MIN_MINOR,
  GHS: 100,
  KES: 100,
  ZAR: 100,
  USD: 100,
  XOF: 10000,
};

const DEFAULT_PAYOUT_POLICY = {
  refundDebtPolicy: "REQUIRE_OVERRIDE",
  requireManualSettlementReceipt: true,
  autoProviderSettlementsEnabled: false,
};

const DEFAULT_REFUND_OPERATIONS = {
  noticeStaleAlertMinutes: 15,
  overdueBacklogAlertThreshold: 500,
};

const DEFAULT_FINANCE_SETTINGS = {
  paystack: DEFAULT_PAYSTACK_SETTINGS,
  eventPayouts: { ...DEFAULT_PAYOUT_POLICY },
  eventCenterPayouts: { ...DEFAULT_PAYOUT_POLICY },
  eventRefunds: {
    escrow: {
      autoApproveCancelledBatches: false,
      maxAutoApproveRefundMinor: 0,
    },
    deadlines: {
      defaultCancellationRefundDays: 7,
      buyerConfirmationWindowDays: 7,
    },
    gatewayMinimumMinorByCurrency: { ...DEFAULT_GATEWAY_MINIMUMS },
    operations: { ...DEFAULT_REFUND_OPERATIONS },
  },
  eventCenterRefunds: {
    escrow: {
      autoApproveEscrowRefunds: false,
      maxAutoApproveRefundMinor: 0,
      allowFeeWaiverToMeetGatewayMinimum: true,
    },
    deadlines: {
      defaultCancellationRefundDays: 7,
      buyerConfirmationWindowDays: 7,
    },
    gatewayMinimumMinorByCurrency: { ...DEFAULT_GATEWAY_MINIMUMS },
    operations: { ...DEFAULT_REFUND_OPERATIONS },
    guidance: {
      defaultRefundInstructions: "",
    },
  },
};

const CACHE_TTL_MS = 30_000;
let cachedSettings = null;
let cacheExpiresAt = 0;
let hasPrimedCache = false;

function readEnvSupportedCurrencies() {
  return ["NGN"];
}

function normalizePaystackSettings(rawPaystack) {
  const src = rawPaystack || {};
  const checkoutSrc = src.checkout || {};
  const feesSrc = src.processingFees || {};
  const twSrc = src.transfersAndWebhooks || {};

  const rawChannels = Array.isArray(checkoutSrc.enabledChannels)
    ? checkoutSrc.enabledChannels
        .map((c) => String(c || "").trim().toLowerCase())
        .filter((c) => PAYSTACK_CHECKOUT_CHANNELS.includes(c))
    : null;
  const enabledChannels =
    rawChannels && rawChannels.length
      ? [...new Set(rawChannels)]
      : [...DEFAULT_PAYSTACK_SETTINGS.checkout.enabledChannels];

  return {
    checkout: {
      onlineCheckoutEnabled:
        typeof checkoutSrc.onlineCheckoutEnabled === "boolean"
          ? checkoutSrc.onlineCheckoutEnabled
          : DEFAULT_PAYSTACK_SETTINGS.checkout.onlineCheckoutEnabled,
      restrictChannels:
        typeof checkoutSrc.restrictChannels === "boolean"
          ? checkoutSrc.restrictChannels
          : DEFAULT_PAYSTACK_SETTINGS.checkout.restrictChannels,
      enabledChannels,
      supportedCurrencies: ["NGN"],
      reservationExpiryMinutes: clampInt(
        checkoutSrc.reservationExpiryMinutes,
        10,
        120,
        DEFAULT_PAYSTACK_SETTINGS.checkout.reservationExpiryMinutes,
      ),
    },
    processingFees: {
      passGatewayFeeToBuyer:
        typeof feesSrc.passGatewayFeeToBuyer === "boolean"
          ? feesSrc.passGatewayFeeToBuyer
          : DEFAULT_PAYSTACK_SETTINGS.processingFees.passGatewayFeeToBuyer,
      // Official Paystack NGN tariff is fixed by Paystack and cannot be edited.
      ...OFFICIAL_PAYSTACK_NGN_TARIFF,
    },
    transfersAndWebhooks: {
      splitFeeBearer: PAYSTACK_SPLIT_BEARERS.includes(twSrc.splitFeeBearer)
        ? twSrc.splitFeeBearer
        : DEFAULT_PAYSTACK_SETTINGS.transfersAndWebhooks.splitFeeBearer,
      paystackTransfersEnabled:
        typeof twSrc.paystackTransfersEnabled === "boolean"
          ? twSrc.paystackTransfersEnabled
          : DEFAULT_PAYSTACK_SETTINGS.transfersAndWebhooks
              .paystackTransfersEnabled,
      paystackRefundsEnabled:
        typeof twSrc.paystackRefundsEnabled === "boolean"
          ? twSrc.paystackRefundsEnabled
          : DEFAULT_PAYSTACK_SETTINGS.transfersAndWebhooks
              .paystackRefundsEnabled,
      maxSingleTransferMinor: clampInt(
        twSrc.maxSingleTransferMinor,
        0,
        10000000000,
        DEFAULT_PAYSTACK_SETTINGS.transfersAndWebhooks.maxSingleTransferMinor,
      ),
      minimumBalanceReserveMinor: clampInt(
        twSrc.minimumBalanceReserveMinor,
        0,
        1000000000,
        DEFAULT_PAYSTACK_SETTINGS.transfersAndWebhooks
          .minimumBalanceReserveMinor,
      ),
      // Engineering posture defaults remain read-only.
      apiTimeoutSeconds:
        DEFAULT_PAYSTACK_SETTINGS.transfersAndWebhooks.apiTimeoutSeconds,
      webhookReplayWindowSeconds:
        DEFAULT_PAYSTACK_SETTINGS.transfersAndWebhooks
          .webhookReplayWindowSeconds,
    },
  };
}

function cloneDefaults() {
  return {
    paystack: normalizePaystackSettings(undefined),
    eventPayouts: { ...DEFAULT_FINANCE_SETTINGS.eventPayouts },
    eventCenterPayouts: { ...DEFAULT_FINANCE_SETTINGS.eventCenterPayouts },
    eventRefunds: {
      escrow: { ...DEFAULT_FINANCE_SETTINGS.eventRefunds.escrow },
      deadlines: { ...DEFAULT_FINANCE_SETTINGS.eventRefunds.deadlines },
      gatewayMinimumMinorByCurrency: {
        ...DEFAULT_FINANCE_SETTINGS.eventRefunds.gatewayMinimumMinorByCurrency,
      },
      operations: { ...DEFAULT_FINANCE_SETTINGS.eventRefunds.operations },
    },
    eventCenterRefunds: {
      escrow: { ...DEFAULT_FINANCE_SETTINGS.eventCenterRefunds.escrow },
      deadlines: { ...DEFAULT_FINANCE_SETTINGS.eventCenterRefunds.deadlines },
      gatewayMinimumMinorByCurrency: {
        ...DEFAULT_FINANCE_SETTINGS.eventCenterRefunds
          .gatewayMinimumMinorByCurrency,
      },
      operations: { ...DEFAULT_FINANCE_SETTINGS.eventCenterRefunds.operations },
      guidance: { ...DEFAULT_FINANCE_SETTINGS.eventCenterRefunds.guidance },
    },
  };
}

function normalizePayoutPolicy(primary, legacy) {
  const src = primary || {};
  const fallback = legacy || {};
  const policyCandidate =
    src.refundDebtPolicy !== undefined
      ? src.refundDebtPolicy
      : fallback.refundDebtPolicy;
  const requireReceipt =
    src.requireManualSettlementReceipt !== undefined
      ? src.requireManualSettlementReceipt
      : fallback.requireManualSettlementReceipt;
  const autoSettlement =
    src.autoProviderSettlementsEnabled !== undefined
      ? src.autoProviderSettlementsEnabled
      : fallback.autoProviderSettlementsEnabled;

  return {
    refundDebtPolicy: REFUND_DEBT_POLICIES.includes(policyCandidate)
      ? policyCandidate
      : DEFAULT_PAYOUT_POLICY.refundDebtPolicy,
    requireManualSettlementReceipt:
      typeof requireReceipt === "boolean"
        ? requireReceipt
        : DEFAULT_PAYOUT_POLICY.requireManualSettlementReceipt,
    autoProviderSettlementsEnabled:
      typeof autoSettlement === "boolean"
        ? autoSettlement
        : DEFAULT_PAYOUT_POLICY.autoProviderSettlementsEnabled,
  };
}

function normalizeGatewayMinimums() {
  // Paystack enforces its own minimum refund floors (₦100 for NGN); never override from DB drift.
  return { ...DEFAULT_GATEWAY_MINIMUMS };
}

function normalizeOperations() {
  // Worker alert thresholds are fixed operational posture.
  return { ...DEFAULT_REFUND_OPERATIONS };
}

function clampInt(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function normalizeFinanceSettings(raw) {
  const src = raw?.toObject ? raw.toObject() : raw || {};
  const legacyPayouts = src.payouts || {};
  const legacyRefunds = src.refunds || {};
  const evtSrc = src.eventRefunds || {};
  const venSrc = src.eventCenterRefunds || {};

  const evtAutoApprove =
    evtSrc.escrow?.autoApproveCancelledBatches !== undefined
      ? evtSrc.escrow.autoApproveCancelledBatches
      : legacyRefunds.autoApproveCancelledEventBatches;
  const venAutoApprove =
    venSrc.escrow?.autoApproveEscrowRefunds !== undefined
      ? venSrc.escrow.autoApproveEscrowRefunds
      : legacyRefunds.autoApproveVenueEscrowRefunds;
  const venAllowWaiver =
    venSrc.escrow?.allowFeeWaiverToMeetGatewayMinimum !== undefined
      ? venSrc.escrow.allowFeeWaiverToMeetGatewayMinimum
      : legacyRefunds.allowFeeWaiverToMeetGatewayMinimum;

  return {
    paystack: normalizePaystackSettings(src.paystack),
    eventPayouts: normalizePayoutPolicy(src.eventPayouts, legacyPayouts),
    eventCenterPayouts: normalizePayoutPolicy(
      src.eventCenterPayouts,
      legacyPayouts,
    ),
    eventRefunds: {
      escrow: {
        autoApproveCancelledBatches:
          typeof evtAutoApprove === "boolean" ? evtAutoApprove : false,
        maxAutoApproveRefundMinor: clampInt(
          evtSrc.escrow?.maxAutoApproveRefundMinor,
          0,
          10000000000,
          0,
        ),
      },
      // Direct refund deadlines are set per listing by the organiser; these stay fixed fallback defaults.
      deadlines: {
        defaultCancellationRefundDays: 7,
        buyerConfirmationWindowDays: 7,
      },
      gatewayMinimumMinorByCurrency: normalizeGatewayMinimums(),
      operations: normalizeOperations(),
    },
    eventCenterRefunds: {
      escrow: {
        autoApproveEscrowRefunds:
          typeof venAutoApprove === "boolean" ? venAutoApprove : false,
        maxAutoApproveRefundMinor: clampInt(
          venSrc.escrow?.maxAutoApproveRefundMinor,
          0,
          10000000000,
          0,
        ),
        allowFeeWaiverToMeetGatewayMinimum:
          typeof venAllowWaiver === "boolean" ? venAllowWaiver : true,
      },
      // Direct refund deadlines & instructions are set per listing by the host; these stay fixed fallback defaults.
      deadlines: {
        defaultCancellationRefundDays: 7,
        buyerConfirmationWindowDays: 7,
      },
      gatewayMinimumMinorByCurrency: normalizeGatewayMinimums(),
      operations: normalizeOperations(),
      guidance: {
        defaultRefundInstructions: "",
      },
    },
  };
}

function primeFinanceSettingsCache(doc) {
  const normalized = normalizeFinanceSettings(doc);
  cachedSettings = normalized;
  hasPrimedCache = true;
  cacheExpiresAt = Date.now() + CACHE_TTL_MS;
  return normalized;
}

function invalidateFinanceSettingsCache() {
  cachedSettings = null;
  hasPrimedCache = false;
  cacheExpiresAt = 0;
}

async function readFinanceSettings() {
  const isMocked = Boolean(FinanceSettings.getSingleton?.mock);
  if (mongoose.connection.readyState !== 1 && !isMocked) {
    return cachedSettings
      ? normalizeFinanceSettings(cachedSettings)
      : cloneDefaults();
  }
  if (cachedSettings && Date.now() < cacheExpiresAt) {
    return normalizeFinanceSettings(cachedSettings);
  }
  try {
    const doc = await FinanceSettings.getSingleton();
    return primeFinanceSettingsCache(doc);
  } catch {
    return cachedSettings
      ? normalizeFinanceSettings(cachedSettings)
      : cloneDefaults();
  }
}

function getCachedRefundPolicy(domain = "eventCenter") {
  if (domain === "event") {
    const source =
      cachedSettings?.eventRefunds || DEFAULT_FINANCE_SETTINGS.eventRefunds;
    return {
      gatewayMinimumMinorByCurrency: {
        ...DEFAULT_GATEWAY_MINIMUMS,
        ...(source.gatewayMinimumMinorByCurrency || {}),
      },
      allowFeeWaiverToMeetGatewayMinimum: false,
    };
  }
  const source =
    cachedSettings?.eventCenterRefunds ||
    DEFAULT_FINANCE_SETTINGS.eventCenterRefunds;
  return {
    gatewayMinimumMinorByCurrency: {
      ...DEFAULT_GATEWAY_MINIMUMS,
      ...(source.gatewayMinimumMinorByCurrency || {}),
    },
    allowFeeWaiverToMeetGatewayMinimum:
      typeof source.escrow?.allowFeeWaiverToMeetGatewayMinimum === "boolean"
        ? source.escrow.allowFeeWaiverToMeetGatewayMinimum
        : DEFAULT_FINANCE_SETTINGS.eventCenterRefunds.escrow
            .allowFeeWaiverToMeetGatewayMinimum,
  };
}

function getEnvAutoSettlementOverride() {
  if (process.env.ENABLE_AUTO_PROVIDER_SETTLEMENTS === "true")
    return "FORCED_ON";
  if (process.env.ENABLE_AUTO_PROVIDER_SETTLEMENTS === "false")
    return "FORCED_OFF";
  return null;
}

function isAutoProviderSettlementEnabled(financeSettings, domain = "event") {
  if (process.env.ENABLE_AUTO_PROVIDER_SETTLEMENTS === "true") return true;
  if (process.env.ENABLE_AUTO_PROVIDER_SETTLEMENTS === "false") return false;
  const policy =
    domain === "eventCenter"
      ? financeSettings?.eventCenterPayouts
      : financeSettings?.eventPayouts;
  return Boolean(policy?.autoProviderSettlementsEnabled);
}

/**
 * Determines whether a newly staged ESCROW refund should auto-queue to Paystack.
 * Respects:
 * 1) domain auto-approve toggle,
 * 2) Paystack Settings refund circuit breaker (`paystackRefundsEnabled`),
 * 3) domain `maxAutoApproveRefundMinor` safety cap (0 = unlimited).
 */
function shouldAutoApproveEscrowRefund(
  financeSettings,
  domain = "eventCenter",
  amountMinor = 0,
) {
  if (
    financeSettings?.paystack?.transfersAndWebhooks?.paystackRefundsEnabled ===
    false
  ) {
    return false;
  }
  const escrow =
    domain === "eventCenter"
      ? financeSettings?.eventCenterRefunds?.escrow
      : financeSettings?.eventRefunds?.escrow;
  const enabled =
    domain === "eventCenter"
      ? Boolean(escrow?.autoApproveEscrowRefunds)
      : Boolean(escrow?.autoApproveCancelledBatches);
  if (!enabled) return false;
  const capMinor = Math.max(
    0,
    Math.round(Number(escrow?.maxAutoApproveRefundMinor || 0)),
  );
  if (capMinor > 0 && Number(amountMinor || 0) > capMinor) {
    return false;
  }
  return true;
}

function getCachedPaystackSettings() {
  return cachedSettings?.paystack
    ? normalizePaystackSettings(cachedSettings.paystack)
    : normalizePaystackSettings(undefined);
}

function getSupportedPaystackCurrencies() {
  return ["NGN"];
}

module.exports = {
  REFUND_CURRENCIES,
  REFUND_DEBT_POLICIES,
  PAYSTACK_CHECKOUT_CHANNELS,
  PAYSTACK_CHECKOUT_CURRENCIES,
  PAYSTACK_SPLIT_BEARERS,
  OFFICIAL_PAYSTACK_NGN_TARIFF,
  OFFICIAL_PAYSTACK_NGN_TRANSFER_FEES,
  OFFICIAL_PAYSTACK_NGN_REFUND_MIN_MINOR,
  DEFAULT_PAYSTACK_SETTINGS,
  DEFAULT_FINANCE_SETTINGS,
  normalizePaystackSettings,
  normalizeFinanceSettings,
  primeFinanceSettingsCache,
  invalidateFinanceSettingsCache,
  readFinanceSettings,
  getCachedPaystackSettings,
  getSupportedPaystackCurrencies,
  getCachedRefundPolicy,
  getEnvAutoSettlementOverride,
  isAutoProviderSettlementEnabled,
  shouldAutoApproveEscrowRefund,
};
