const crypto = require("crypto");
const mongoose = require("mongoose");
const PaystackReconciliationRun = require("../../models/management/paystackReconciliationRun.schema");
const OperationalAlert = require("../../models/client/operationalAlert.schema");
const { computePaystackSettlementSummary } = require("./paystackSettlementSummary.service");
const { computeManagementAccountingSummary } = require("./accountingSummary.service");
const { computeLedgerTrialBalance } = require("./financialLedger.service");

const toMinor = (value) => Math.round(Number(value || 0) * 100);
const fmtMajor = (minor, currency = "NGN") =>
  `${currency} ${(Math.round(Number(minor || 0)) / 100).toLocaleString("en-NG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

function alertDestinationHash() {
  return crypto
    .createHash("sha256")
    .update(process.env.EVENT_ALERT_WEBHOOK_URL || "paystack-reconciliation-internal")
    .digest("hex");
}

async function createVarianceAlert(signature, alerts) {
  if (mongoose.connection.readyState !== 1 && !OperationalAlert.create?.mock) {
    return null;
  }
  const created = await OperationalAlert.create({
    destinationHash: alertDestinationHash(),
    signature,
    alerts,
    canary: false,
  });
  return created?._id || null;
}

async function runPaystackVarianceReconciliation({
  trigger = "SCHEDULED",
  triggeredBy = null,
  currency = "NGN",
  toleranceMinor = 100,
  gateway,
  settlementSummary: injectedSettlementSummary,
  accountingSummary: injectedAccountingSummary,
  trialBalance: injectedTrialBalance,
} = {}) {
  const normCurrency = String(currency || "NGN").trim().toUpperCase() || "NGN";
  const safeTolerance = Math.max(0, Math.round(Number(toleranceMinor ?? 100)));
  const ranAt = new Date();
  const dateKey = ranAt.toISOString().slice(0, 10);
  const runKey = `paystack-recon:${dateKey}:${normCurrency}:${ranAt.getTime()}`;

  try {
    const [settlementSummary, accountingSummary, trialBalance] = await Promise.all([
      injectedSettlementSummary ?? computePaystackSettlementSummary({ gateway }),
      injectedAccountingSummary ?? computeManagementAccountingSummary({}),
      injectedTrialBalance ?? computeLedgerTrialBalance({ currency: normCurrency }),
    ]);

    const settleRow =
      (settlementSummary?.currencies || []).find((c) => c.currency === normCurrency) || {};
    const acctRow =
      (accountingSummary?.currencies || []).find((c) => c.currency === normCurrency) || {};

    const paystackAvailableBalanceMinor = toMinor(settleRow.availableTransferBalance);
    const paystackProcessingSettlementMinor = toMinor(settleRow.processingSettlementTotal);
    const paystackUnsettledNetMinor = toMinor(settleRow.unsettledMerchantNet);
    const paystackPendingRefundsMinor = toMinor(settleRow.pendingRefundDeductions);
    const paystackTotalFundsMinor =
      paystackAvailableBalanceMinor +
      paystackProcessingSettlementMinor +
      paystackUnsettledNetMinor -
      paystackPendingRefundsMinor;

    const dbEscrowLiabilityMinor =
      toMinor(acctRow.venuePayoutsUnpaidLiability) +
      toMinor(acctRow.eventPayoutsUnpaidLiability) +
      toMinor(acctRow.eventEscrowUnsyncedAmount) +
      toMinor(acctRow.escrowPendingReviewAmount);
    const dbReferralLiabilityMinor = toMinor(acctRow.referralUnpaidLiability);
    const dbPendingManualRefundsMinor = toMinor(acctRow.platformManualRefundsPending);
    const dbTotalObligationsMinor =
      dbEscrowLiabilityMinor + dbReferralLiabilityMinor + dbPendingManualRefundsMinor;

    const coverageSurplusMinor = paystackTotalFundsMinor - dbTotalObligationsMinor;
    const ledgerPaystackClearingMinor =
      trialBalance?.accounts?.PAYSTACK_CLEARING?.netDebitMinor || 0;
    const clearingVarianceMinor = paystackTotalFundsMinor - ledgerPaystackClearingMinor;
    const missingGatewayFeeCount = Math.max(0, Number(acctRow.missingGatewayFeeCount || 0));

    const variances = [];
    const warnings = [];

    if (!trialBalance?.isBalanced) {
      variances.push(
        `Double-entry ledger is out of balance by ${fmtMajor(Math.abs(trialBalance?.varianceMinor || 0), normCurrency)} (debits=${trialBalance?.totalDebitsMinor || 0}, credits=${trialBalance?.totalCreditsMinor || 0}).`,
      );
    }

    if (coverageSurplusMinor < -safeTolerance) {
      variances.push(
        `Paystack total funds (${fmtMajor(paystackTotalFundsMinor, normCurrency)}) fall short of total DB obligations (${fmtMajor(dbTotalObligationsMinor, normCurrency)}) by ${fmtMajor(Math.abs(coverageSurplusMinor), normCurrency)}.`,
      );
    }

    if (
      process.env.LEDGER_STRICT_CLEARING_CHECK === "true" &&
      Number(trialBalance?.entryCount || 0) > 0 &&
      Math.abs(clearingVarianceMinor) > safeTolerance
    ) {
      variances.push(
        `Paystack funds (${fmtMajor(paystackTotalFundsMinor, normCurrency)}) differ from ledger PAYSTACK_CLEARING balance (${fmtMajor(ledgerPaystackClearingMinor, normCurrency)}) by ${fmtMajor(Math.abs(clearingVarianceMinor), normCurrency)}.`,
      );
    }

    if (missingGatewayFeeCount > 0) {
      warnings.push(
        `${missingGatewayFeeCount} settled online escrow booking(s) are missing Paystack gateway fee records; run sync-gateway-fees.`,
      );
    }

    const status = variances.length > 0 ? "VARIANCE_DETECTED" : "BALANCED";
    let alertId = null;
    if (variances.length > 0) {
      alertId = await createVarianceAlert(
        `paystack-reconciliation:${dateKey}:${normCurrency}`,
        variances,
      );
    }

    const payload = {
      runKey,
      trigger,
      triggeredBy,
      currency: normCurrency,
      status,
      toleranceMinor: safeTolerance,
      paystackAvailableBalanceMinor,
      paystackProcessingSettlementMinor,
      paystackUnsettledNetMinor,
      paystackPendingRefundsMinor,
      paystackTotalFundsMinor,
      dbEscrowLiabilityMinor,
      dbReferralLiabilityMinor,
      dbPendingManualRefundsMinor,
      dbTotalObligationsMinor,
      ledgerBalanced: Boolean(trialBalance?.isBalanced),
      ledgerEntryCount: Number(trialBalance?.entryCount || 0),
      ledgerBalanceVarianceMinor: Math.round(Number(trialBalance?.varianceMinor || 0)),
      ledgerPaystackClearingMinor,
      clearingVarianceMinor,
      coverageSurplusMinor,
      missingGatewayFeeCount,
      variances,
      warnings,
      alertId,
      errorMessage: "",
      ranAt,
    };

    if (mongoose.connection.readyState === 1 || PaystackReconciliationRun.create?.mock) {
      return await PaystackReconciliationRun.create(payload);
    }
    return payload;
  } catch (err) {
    const errorMessage = String(err?.message || err).slice(0, 2000);
    const alertId = await createVarianceAlert(
      `paystack-reconciliation-error:${dateKey}:${normCurrency}`,
      [`Daily Paystack variance reconciliation failed: ${errorMessage}`],
    ).catch(() => null);

    const errorPayload = {
      runKey,
      trigger,
      triggeredBy,
      currency: normCurrency,
      status: "ERROR",
      toleranceMinor: safeTolerance,
      variances: [`Reconciliation execution error: ${errorMessage}`],
      warnings: [],
      alertId,
      errorMessage,
      ranAt,
    };
    if (mongoose.connection.readyState === 1 || PaystackReconciliationRun.create?.mock) {
      await PaystackReconciliationRun.create(errorPayload).catch(() => {});
    }
    throw err;
  }
}

async function listPaystackReconciliationRuns({ currency, limit = 30 } = {}) {
  const safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 30));
  const filter = currency
    ? { currency: String(currency).trim().toUpperCase() }
    : {};
  return PaystackReconciliationRun.find(filter)
    .sort({ ranAt: -1, _id: -1 })
    .limit(safeLimit)
    .populate("triggeredBy", "firstName surname email")
    .lean();
}

module.exports = {
  runPaystackVarianceReconciliation,
  listPaystackReconciliationRuns,
};
