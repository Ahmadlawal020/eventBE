const { getCachedRefundPolicy } = require("../financeSettings.service");

const MIN_PROVIDER_REFUND_MINOR_BY_CURRENCY = {
  NGN: 10000,
  GHS: 100,
  ZAR: 100,
  KES: 100,
  USD: 100,
  XOF: 10000,
};

function minProviderRefundMinor(currency = "NGN") {
  const code = String(currency || "NGN").trim().toUpperCase();
  // Paystack enforces its own minimum refund floors (₦100 for NGN); never override from DB settings.
  return MIN_PROVIDER_REFUND_MINOR_BY_CURRENCY[code] ?? 100;
}

function isBelowProviderRefundMinimum(
  amountMinor,
  currency = "NGN",
  domain = "eventCenter",
) {
  const n = Number(amountMinor);
  return (
    Number.isFinite(n) && n > 0 && n < minProviderRefundMinor(currency, domain)
  );
}

function applyCancellationFeeWithMinimumFloor(
  baseRefundMinor,
  rawPct,
  {
    currency = "NGN",
    enforceProviderMinimum = true,
    domain = "eventCenter",
  } = {},
) {
  const base = Math.max(0, Math.round(Number(baseRefundMinor || 0)));
  const pct =
    Number.isFinite(Number(rawPct)) && Number(rawPct) > 0
      ? Math.min(100, Number(rawPct))
      : 0;
  const rawFeeMinor = Math.round((base * pct) / 100);
  const rawNetMinor = Math.max(0, base - rawFeeMinor);
  const minMinor = minProviderRefundMinor(currency, domain);

  if (
    enforceProviderMinimum &&
    pct > 0 &&
    pct < 100 &&
    rawNetMinor > 0 &&
    rawNetMinor < minMinor
  ) {
    const refundMinor = Math.min(base, minMinor);
    const cancellationFeeMinor = Math.max(0, base - refundMinor);
    return {
      refundMinor,
      cancellationFeeMinor,
      rawFeeMinor,
      feeAdjustedForMinimum: cancellationFeeMinor < rawFeeMinor,
      minProviderRefundMinor: minMinor,
    };
  }

  return {
    refundMinor: rawNetMinor,
    cancellationFeeMinor: rawFeeMinor,
    rawFeeMinor,
    feeAdjustedForMinimum: false,
    minProviderRefundMinor: minMinor,
  };
}

function evaluatePaystackRefundEligibility({
  amountMinor,
  currency = "NGN",
  subtotalMinor = null,
  totalPaidMinor = null,
  settlementModel,
  checkoutSubaccount,
  refundMode,
  refundState,
  providerId,
  domain = "eventCenter",
} = {}) {
  const curr = String(currency || "NGN").trim().toUpperCase();
  const minAmountMinor = minProviderRefundMinor(curr, domain);
  const isEscrow =
    settlementModel === "ESCROW" || (!settlementModel && !checkoutSubaccount);
  const belowMinimum = isBelowProviderRefundMinimum(amountMinor, curr, domain);
  const hasProviderId = Boolean(providerId);
  const canInitialize =
    isEscrow &&
    refundMode !== "DIRECT" &&
    !hasProviderId &&
    ["PENDING_APPROVAL", "NEEDS_ATTENTION"].includes(refundState);
  const capSubtotalMinor = Number(subtotalMinor || 0);
  const totalMinor = Number(totalPaidMinor || 0);
  const allowWaiver = Boolean(
    getCachedRefundPolicy(domain)?.allowFeeWaiverToMeetGatewayMinimum ??
      domain === "eventCenter",
  );
  const canWaiveFeeToMinimum =
    allowWaiver &&
    canInitialize &&
    belowMinimum &&
    capSubtotalMinor >= minAmountMinor &&
    (totalMinor <= 0 || minAmountMinor <= totalMinor);
  const eligibleForPaystackRefund = canInitialize && !belowMinimum;
  const canRetryWithCustomerDetails =
    isEscrow &&
    refundMode !== "DIRECT" &&
    hasProviderId &&
    refundState === "NEEDS_ATTENTION";

  let reason = null;
  if (!isEscrow || refundMode === "DIRECT") {
    reason =
      "This booking is not eligible for an automated Paystack escrow refund. Settle manually.";
  } else if (hasProviderId && refundState === "NEEDS_ATTENTION") {
    reason = `Paystack created refund #${providerId} and requires customer bank details to retry.`;
  } else if (belowMinimum && canInitialize) {
    reason = canWaiveFeeToMinimum
      ? `Refund amount is below Paystack's minimum accepted amount (${curr} ${(minAmountMinor / 100).toFixed(2)}). Waive the cancellation fee to meet the minimum or settle via manual bank transfer.`
      : `Refund amount is below Paystack's minimum accepted amount (${curr} ${(minAmountMinor / 100).toFixed(2)}). Settle via manual bank transfer and upload the receipt.`;
  }

  return {
    minAmountMinor,
    belowMinimum,
    isEscrow,
    canInitialize,
    eligibleForPaystackRefund,
    canWaiveFeeToMinimum,
    waivedTargetMinor: canWaiveFeeToMinimum ? minAmountMinor : null,
    canRetryWithCustomerDetails,
    reason,
  };
}

function extractProviderErrorMessage(error) {
  const status = error?.response?.status;
  const dataMsg =
    typeof error?.response?.data?.message === "string"
      ? error.response.data.message.trim()
      : "";
  if (status && dataMsg) {
    return `Paystack ${status}: ${dataMsg}`;
  }
  if (dataMsg) {
    return `Paystack error: ${dataMsg}`;
  }
  return `Provider reconciliation unavailable: ${status || error?.code || "network error"}`;
}

module.exports = {
  MIN_PROVIDER_REFUND_MINOR_BY_CURRENCY,
  minProviderRefundMinor,
  isBelowProviderRefundMinimum,
  applyCancellationFeeWithMinimumFloor,
  evaluatePaystackRefundEligibility,
  extractProviderErrorMessage,
};
