const Payout = require("../models/client/venuePayout.schema");
const {
  processVenuePayout,
  promoteEligibleHoldingVenuePayouts,
} = require("../services/venuePayout.service");
const {
  readFinanceSettings,
  isAutoProviderSettlementEnabled,
} = require("../services/financeSettings.service");

async function settleVenuePayouts() {
  return require("../services/eventOperations.service").runWorker("venue-payout", async () => {
    const { promoted } = await promoteEligibleHoldingVenuePayouts();
    const financeSettings = await readFinanceSettings();

    // Manual-first settlement: Finance Management transfers funds manually and uploads receipts in eventmdb
    // unless auto provider settlements are enabled via env or FinanceSettings.
    if (!isAutoProviderSettlementEnabled(financeSettings, "eventCenter")) {
      const pendingManualCount = await Payout.countDocuments({
        status: { $in: ["READY", "FAILED", "NEEDS_ATTENTION"] },
      });
      return { promoted, processed: 0, failed: 0, awaitingManualSettlement: pendingManualCount };
    }

    const reserveMinor = Math.max(
      0,
      Math.round(
        Number(
          financeSettings?.paystack?.transfersAndWebhooks
            ?.minimumBalanceReserveMinor || 0,
        ),
      ),
    );
    let pausedByReserveFloor = false;
    if (reserveMinor > 0) {
      try {
        const balances = await require("../services/payment")
          .getPaymentGateway("paystack")
          .getBalance();
        const ngn = (Array.isArray(balances) ? balances : []).find(
          (b) => String(b?.currency || "").toUpperCase() === "NGN",
        );
        if (Number(ngn?.balance ?? 0) <= reserveMinor) {
          pausedByReserveFloor = true;
        }
      } catch (balanceError) {
        console.error(
          "[VENUE PAYOUT BALANCE RESERVE CHECK]",
          balanceError?.message || balanceError,
        );
      }
    }

    const eligibleStatuses = pausedByReserveFloor
      ? ["SUBMITTING", "PENDING"]
      : ["READY", "PREPARING", "SUBMITTING", "PENDING"];
    const jobs = await Payout.find({
      status: { $in: eligibleStatuses },
      $or: [{ leaseUntil: null }, { leaseUntil: { $lte: new Date() } }],
    })
      .sort({ updatedAt: 1 })
      .limit(100);
    let failed = 0;
    for (const payout of jobs) {
      try {
        await processVenuePayout(payout._id);
      } catch (error) {
        failed++;
        console.error("[VENUE PAYOUT]", String(payout._id), error.message);
      }
    }
    return {
      promoted,
      processed: jobs.length,
      failed,
      ...(pausedByReserveFloor ? { pausedByReserveFloor: true } : {}),
    };
  });
}

module.exports = { settleVenuePayouts };
