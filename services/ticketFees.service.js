const PlatformFees = require("../models/management/platformFees.schema");

const TICKET_FEE_MODES = Object.freeze([
  "ORGANISER_CHOICE",
  "PASS_TO_BUYER",
  "ABSORB_BY_ORGANISER",
]);

const DEFAULT_TICKET_FEES = Object.freeze({
  eventCommission: 15,
  ticketFeesEnabled: true,
  ticketFeeMode: "ORGANISER_CHOICE",
  ticketFixedFeeCents: 0,
  ticketFeeCapCents: null,
});

const asMinorUnit = (value, fallback = 0) => {
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0
    ? Math.round(amount)
    : fallback;
};

const normaliseTicketFeeSettings = (source = {}) => ({
  eventCommission:
    Number.isFinite(Number(source.eventCommission))
      ? Number(source.eventCommission)
      : DEFAULT_TICKET_FEES.eventCommission,
  ticketFeesEnabled:
    source.ticketFeesEnabled !== undefined
      ? source.ticketFeesEnabled === true
      : DEFAULT_TICKET_FEES.ticketFeesEnabled,
  ticketFeeMode: TICKET_FEE_MODES.includes(source.ticketFeeMode)
    ? source.ticketFeeMode
    : DEFAULT_TICKET_FEES.ticketFeeMode,
  ticketFixedFeeCents: asMinorUnit(
    source.ticketFixedFeeCents,
    DEFAULT_TICKET_FEES.ticketFixedFeeCents,
  ),
  ticketFeeCapCents:
    source.ticketFeeCapCents === null ||
    source.ticketFeeCapCents === undefined
      ? null
      : asMinorUnit(source.ticketFeeCapCents),
});

const getPlatformFees = () =>
  PlatformFees.findOneAndUpdate(
    { key: "platform_fees" },
    { $setOnInsert: { key: "platform_fees" } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );

const publicTicketFeeSettings = (source) => {
  const settings = normaliseTicketFeeSettings(source);
  return {
    enabled: settings.ticketFeesEnabled,
    percentage: settings.eventCommission,
    mode: settings.ticketFeeMode,
    fixedFeeCents: settings.ticketFixedFeeCents,
    capCents: settings.ticketFeeCapCents,
    currencyCode: "NGN",
  };
};

const roundMoney = (value) => Math.round(Number(value || 0) * 100) / 100;

const roundUpToWholeUnitMinor = (value) => {
  const raw = Number(value || 0);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  const minor = Math.ceil(raw - 1e-9);
  return Math.ceil(minor / 100) * 100;
};

const PAYSTACK_NGN_PERCENT = 0.015;
const PAYSTACK_NGN_FLAT_THRESHOLD_MINOR = 250000; // ₦2,500.00
const PAYSTACK_NGN_FLAT_FEE_MINOR = 10000; // ₦100.00
const PAYSTACK_NGN_CAP_MINOR = 200000; // ₦2,000.00

const getPaystackFeeConfig = () => {
  let passGatewayFeeToBuyer = true;
  try {
    const fees = require("./financeSettings.service").getCachedPaystackSettings()
      ?.processingFees;
    if (fees && typeof fees.passGatewayFeeToBuyer === "boolean") {
      passGatewayFeeToBuyer = fees.passGatewayFeeToBuyer;
    }
  } catch {
    passGatewayFeeToBuyer = true;
  }
  // Official Paystack NGN local processing tariff is fixed by Paystack.
  return {
    passGatewayFeeToBuyer,
    ngnPercent: PAYSTACK_NGN_PERCENT * 100,
    ngnFlatFeeMinor: PAYSTACK_NGN_FLAT_FEE_MINOR,
    ngnFlatThresholdMinor: PAYSTACK_NGN_FLAT_THRESHOLD_MINOR,
    ngnCapMinor: PAYSTACK_NGN_CAP_MINOR,
  };
};

/**
 * Paystack NGN local processing fee in kobo for a given charged gross amount.
 * Uses configured FinanceSettings.paystack.processingFees (defaults to 1.5% + ₦100 waived below ₦2,500, capped at ₦2,000).
 */
const paystackNgnFeeMinor = (chargedMinor) => {
  const gross = Math.round(Number(chargedMinor || 0));
  if (!Number.isFinite(gross) || gross <= 0) return 0;
  const cfg = getPaystackFeeConfig();
  const rate = cfg.ngnPercent / 100;
  if (cfg.ngnCapMinor <= 0 || (rate <= 0 && cfg.ngnFlatFeeMinor <= 0)) return 0;
  const flat = gross >= cfg.ngnFlatThresholdMinor ? cfg.ngnFlatFeeMinor : 0;
  return Math.min(cfg.ngnCapMinor, Math.ceil(gross * rate) + flat);
};

/**
 * Minimal integer kobo gateway surcharge added on top of `targetNetMinor` so that
 * `gross - paystackNgnFeeMinor(gross) >= targetNetMinor`.
 */
const calculateBuyerGatewayFeeMinor = (targetNetMinor, currencyCode = "NGN") => {
  const net = Math.round(Number(targetNetMinor || 0));
  const code = String(currencyCode || "NGN").trim().toUpperCase();
  if (!Number.isFinite(net) || net <= 0 || code !== "NGN") return 0;

  const cfg = getPaystackFeeConfig();
  const rate = cfg.ngnPercent / 100;
  if (cfg.ngnCapMinor <= 0 || (rate <= 0 && cfg.ngnFlatFeeMinor <= 0)) return 0;

  const denom = Math.max(0.01, 1 - rate);
  let gross = Math.ceil(net / denom);
  if (gross >= cfg.ngnFlatThresholdMinor) {
    gross = Math.min(
      Math.ceil((net + cfg.ngnFlatFeeMinor) / denom),
      net + cfg.ngnCapMinor,
    );
  }
  if (gross < net) gross = net;

  // Tighten to the exact minimal integer kobo around rounding/threshold boundaries.
  let steps = 0;
  while (
    steps < 500 &&
    gross > net &&
    gross - 1 - paystackNgnFeeMinor(gross - 1) >= net
  ) {
    gross -= 1;
    steps += 1;
  }
  steps = 0;
  while (steps < 500 && gross - paystackNgnFeeMinor(gross) < net) {
    gross += 1;
    steps += 1;
  }

  // Always round checkout total UP to the nearest whole major unit (e.g. ₦1 / 100 kobo).
  gross = roundUpToWholeUnitMinor(gross);
  if (gross - paystackNgnFeeMinor(gross) < net) {
    if (gross >= cfg.ngnFlatThresholdMinor) {
      gross = roundUpToWholeUnitMinor(
        Math.min(
          Math.ceil((net + cfg.ngnFlatFeeMinor) / denom),
          net + cfg.ngnCapMinor,
        ),
      );
    }
    let guard = 0;
    while (guard < 500 && gross - paystackNgnFeeMinor(gross) < net) {
      gross += 100;
      guard += 1;
    }
  }
  let downGuard = 0;
  while (
    downGuard < 500 &&
    gross - 100 >= net &&
    gross - 100 - paystackNgnFeeMinor(gross - 100) >= net
  ) {
    gross -= 100;
    downGuard += 1;
  }
  return Math.max(0, gross - net);
};

const calculateEventCenterPricing = ({
  subtotalAmount,
  fees,
  feeMode,
  feeCollectionMode = "ORGANISER_CHOICE",
  currency = "NGN",
  passGatewayFeeToBuyer = getPaystackFeeConfig().passGatewayFeeToBuyer,
}) => {
  const safeSubtotal = roundMoney(Math.max(0, Number(subtotalAmount) || 0));
  const percentage = Number.isFinite(Number(fees?.eventCenterCommission))
    ? Number(fees.eventCenterCommission)
    : 15;
  let platformFeeAmount = roundMoney((safeSubtotal * percentage) / 100);
  const mode = feeCollectionMode === "PASS_TO_BUYER" || feeCollectionMode === "ABSORB_BY_ORGANISER"
    ? feeCollectionMode
    : feeMode === "deduct" ? "ABSORB_BY_ORGANISER" : "PASS_TO_BUYER";
  let buyerFeeAmount = mode === "PASS_TO_BUYER" ? platformFeeAmount : 0;
  const organiserFeeAmount = mode === "ABSORB_BY_ORGANISER"
    ? Math.min(platformFeeAmount, safeSubtotal)
    : 0;
  let baseTotalAmount = roundMoney(safeSubtotal + buyerFeeAmount);
  const baseTotalMinor = Math.round(baseTotalAmount * 100);
  if (baseTotalMinor > 0 && baseTotalMinor % 100 !== 0 && mode === "PASS_TO_BUYER") {
    const roundedBaseMinor = roundUpToWholeUnitMinor(baseTotalMinor);
    const baseDelta = roundMoney((roundedBaseMinor - baseTotalMinor) / 100);
    buyerFeeAmount = roundMoney(buyerFeeAmount + baseDelta);
    platformFeeAmount = roundMoney(platformFeeAmount + baseDelta);
    baseTotalAmount = roundMoney(roundedBaseMinor / 100);
  }
  const gatewayFeeAmount = passGatewayFeeToBuyer
    ? roundMoney(calculateBuyerGatewayFeeMinor(Math.round(baseTotalAmount * 100), currency) / 100)
    : 0;
  let totalAmount = roundMoney(baseTotalAmount + gatewayFeeAmount);
  const rawTotalMinor = Math.round(totalAmount * 100);
  if (rawTotalMinor > 0 && rawTotalMinor % 100 !== 0) {
    const roundedTotalMinor = roundUpToWholeUnitMinor(rawTotalMinor);
    const totalDelta = roundMoney((roundedTotalMinor - rawTotalMinor) / 100);
    buyerFeeAmount = roundMoney(buyerFeeAmount + totalDelta);
    platformFeeAmount = roundMoney(platformFeeAmount + totalDelta);
    baseTotalAmount = roundMoney(baseTotalAmount + totalDelta);
    totalAmount = roundMoney(roundedTotalMinor / 100);
  }

  return {
    currency,
    subtotalAmount: safeSubtotal,
    percentage,
    mode,
    platformFeeAmount,
    buyerFeeAmount,
    organiserFeeAmount,
    baseTotalAmount,
    gatewayFeeAmount,
    totalAmount,
    organiserPayoutAmount: roundMoney(safeSubtotal - organiserFeeAmount),
  };
};

const effectiveLineMode = (configuredMode, commissionType) => {
  if (configuredMode === "PASS_TO_BUYER") return "PASS_TO_BUYER";
  if (configuredMode === "ABSORB_BY_ORGANISER") {
    return "ABSORB_BY_ORGANISER";
  }
  return commissionType === "ADD_ON"
    ? "PASS_TO_BUYER"
    : "ABSORB_BY_ORGANISER";
};

// Scale fee components to a cap while keeping the buyer/organiser allocation
// proportional and ensuring the integer minor-unit components add up exactly.
const scaleComponents = (components, targetTotal) => {
  const originalTotal = components.reduce((sum, value) => sum + value, 0);
  if (originalTotal <= targetTotal) return [...components];
  if (targetTotal <= 0 || originalTotal <= 0) {
    return components.map(() => 0);
  }

  const allocations = components.map((value, index) => {
    const exact = (value * targetTotal) / originalTotal;
    const floor = Math.floor(exact);
    return { index, amount: floor, remainder: exact - floor };
  });
  let remainder =
    targetTotal - allocations.reduce((sum, item) => sum + item.amount, 0);
  allocations
    .slice()
    .sort((left, right) =>
      right.remainder === left.remainder
        ? left.index - right.index
        : right.remainder - left.remainder,
    )
    .forEach((item) => {
      if (remainder > 0) {
        allocations[item.index].amount += 1;
        remainder -= 1;
      }
    });

  return allocations.map((item) => item.amount);
};

/**
 * Calculate an immutable event-ticket order breakdown.
 * Every amount returned is an integer in the currency's smallest unit.
 */
const calculateTicketPricing = ({
  items = [],
  fees,
  currency = { code: "NGN", symbol: "₦" },
  passGatewayFeeToBuyer = getPaystackFeeConfig().passGatewayFeeToBuyer,
}) => {
  const settings = normaliseTicketFeeSettings(fees);
  const lines = items.map((item) => {
    const subtotalAmount = asMinorUnit(
      item.subtotalAmount ?? item.totalPrice,
    );
    const mode = effectiveLineMode(
      settings.ticketFeeMode,
      item.commissionType,
    );
    const rawFeeAmount = settings.ticketFeesEnabled
      ? Math.round((subtotalAmount * settings.eventCommission) / 100)
      : 0;
    return {
      ticketId: String(item.ticketId || item._id || ""),
      name: item.name || "Event ticket",
      quantity: asMinorUnit(item.quantity, 1),
      pricePerUnit: asMinorUnit(item.pricePerUnit),
      subtotalAmount,
      feeMode: mode,
      rawFeeAmount,
    };
  });

  const subtotalAmount = lines.reduce(
    (sum, line) => sum + line.subtotalAmount,
    0,
  );
  const rawPercentageFeeAmount = lines.reduce(
    (sum, line) => sum + line.rawFeeAmount,
    0,
  );
  const rawFixedFeeAmount =
    settings.ticketFeesEnabled && subtotalAmount > 0
      ? settings.ticketFixedFeeCents
      : 0;
  const uncappedFeeAmount = rawPercentageFeeAmount + rawFixedFeeAmount;

  let maximumFeeAmount = uncappedFeeAmount;
  if (settings.ticketFeeCapCents !== null) {
    maximumFeeAmount = Math.min(
      maximumFeeAmount,
      settings.ticketFeeCapCents,
    );
  }
  if (settings.ticketFeeMode === "ABSORB_BY_ORGANISER") {
    maximumFeeAmount = Math.min(maximumFeeAmount, subtotalAmount);
  }

  const scaled = scaleComponents(
    [...lines.map((line) => line.rawFeeAmount), rawFixedFeeAmount],
    maximumFeeAmount,
  );
  const effectiveFixedFeeAmount = scaled.at(-1) || 0;

  const pricedItems = lines.map((line, index) => {
    const feeAmount = scaled[index] || 0;
    const buyerFeeAmount =
      line.feeMode === "PASS_TO_BUYER" ? feeAmount : 0;
    const organiserFeeAmount = feeAmount - buyerFeeAmount;
    return {
      ticketId: line.ticketId,
      name: line.name,
      quantity: line.quantity,
      pricePerUnit: line.pricePerUnit,
      subtotalAmount: line.subtotalAmount,
      feeMode: line.feeMode,
      feeAmount,
      buyerFeeAmount,
      organiserFeeAmount,
      totalAmount: line.subtotalAmount + buyerFeeAmount,
    };
  });

  // With organiser choice, a platform-level fixed order charge is shown to the
  // buyer. A forced mode applies it to the same party as percentage charges.
  const fixedFeeMode =
    settings.ticketFeeMode === "ABSORB_BY_ORGANISER"
      ? "ABSORB_BY_ORGANISER"
      : "PASS_TO_BUYER";
  const fixedBuyerFeeAmount =
    fixedFeeMode === "PASS_TO_BUYER" ? effectiveFixedFeeAmount : 0;
  const fixedOrganiserFeeAmount =
    effectiveFixedFeeAmount - fixedBuyerFeeAmount;
  let resolvedFixedFeeAmount = effectiveFixedFeeAmount;
  let percentageFeeAmount = pricedItems.reduce(
    (sum, item) => sum + item.feeAmount,
    0,
  );
  let platformFeeAmount = percentageFeeAmount + resolvedFixedFeeAmount;
  let buyerFeeAmount =
    pricedItems.reduce((sum, item) => sum + item.buyerFeeAmount, 0) +
    fixedBuyerFeeAmount;
  const organiserFeeAmount =
    pricedItems.reduce((sum, item) => sum + item.organiserFeeAmount, 0) +
    fixedOrganiserFeeAmount;

  let baseTotalAmount = subtotalAmount + buyerFeeAmount;
  if (baseTotalAmount > 0 && baseTotalAmount % 100 !== 0 && buyerFeeAmount > 0) {
    const baseDelta = roundUpToWholeUnitMinor(baseTotalAmount) - baseTotalAmount;
    buyerFeeAmount += baseDelta;
    platformFeeAmount += baseDelta;
    baseTotalAmount += baseDelta;
    const firstBuyerItem = pricedItems.find((item) => item.feeMode === "PASS_TO_BUYER");
    if (firstBuyerItem) {
      firstBuyerItem.feeAmount += baseDelta;
      firstBuyerItem.buyerFeeAmount += baseDelta;
      firstBuyerItem.totalAmount += baseDelta;
      percentageFeeAmount += baseDelta;
    } else {
      resolvedFixedFeeAmount += baseDelta;
    }
  }

  const gatewayFeeAmount = passGatewayFeeToBuyer
    ? calculateBuyerGatewayFeeMinor(baseTotalAmount, currency?.code || "NGN")
    : 0;
  let totalAmount = baseTotalAmount + gatewayFeeAmount;
  if (totalAmount > 0 && totalAmount % 100 !== 0) {
    const totalDelta = roundUpToWholeUnitMinor(totalAmount) - totalAmount;
    buyerFeeAmount += totalDelta;
    platformFeeAmount += totalDelta;
    resolvedFixedFeeAmount += totalDelta;
    baseTotalAmount += totalDelta;
    totalAmount += totalDelta;
  }

  return {
    currency: {
      code: currency?.code || "NGN",
      symbol: currency?.symbol || "₦",
    },
    enabled: settings.ticketFeesEnabled,
    mode: settings.ticketFeeMode,
    percentage: settings.eventCommission,
    capAmount: settings.ticketFeeCapCents,
    subtotalAmount,
    percentageFeeAmount,
    fixedFeeAmount: resolvedFixedFeeAmount,
    fixedFeeMode,
    platformFeeAmount,
    buyerFeeAmount,
    organiserFeeAmount,
    baseTotalAmount,
    gatewayFeeAmount,
    totalAmount,
    organiserPayoutAmount: Math.max(
      0,
      subtotalAmount - organiserFeeAmount,
    ),
    uncappedFeeAmount,
    items: pricedItems,
  };
};

module.exports = {
  DEFAULT_TICKET_FEES,
  TICKET_FEE_MODES,
  calculateBuyerGatewayFeeMinor,
  calculateEventCenterPricing,
  calculateTicketPricing,
  getPlatformFees,
  normaliseTicketFeeSettings,
  paystackNgnFeeMinor,
  publicTicketFeeSettings,
  roundUpToWholeUnitMinor,
};
