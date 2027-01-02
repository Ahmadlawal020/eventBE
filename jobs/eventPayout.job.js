const EventPayout = require("../models/client/eventPayout.schema");
const {
  syncHoldingEventPayouts,
  processEventPayout,
} = require("../services/eventPayout.service");
const {
  readFinanceSettings,
  isAutoProviderSettlementEnabled,
} = require("../services/financeSettings.service");

async function settleEventPayouts() {
  return require("../services/eventOperations.service").runWorker(
    "event-payout",
    async () => {
      const { synced, promoted } = await syncHoldingEventPayouts();
      const financeSettings = await readFinanceSettings();

      if (!isAutoProviderSettlementEnabled(financeSettings, "event")) {
        const awaitingManualSettlement = await EventPayout.countDocuments({
          status: { $in: ["READY", "FAILED", "NEEDS_ATTENTION"] },
        });
        return {
          synced,
          promoted,
          processed: 0,
          failed: 0,
          awaitingManualSettlement,
        };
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
            "[EVENT PAYOUT BALANCE RESERVE CHECK]",
            balanceError?.message || balanceError,
          );
        }
      }

      const eligibleStatuses = pausedByReserveFloor
        ? ["SUBMITTING", "PENDING"]
        : ["READY", "PREPARING", "SUBMITTING", "PENDING"];
      const jobs = await EventPayout.find({
        status: { $in: eligibleStatuses },
        $or: [{ leaseUntil: null }, { leaseUntil: { $lte: new Date() } }],
      })
        .sort({ updatedAt: 1 })
        .limit(100);

      let failed = 0;
      for (const payout of jobs) {
        try {
          await processEventPayout(payout._id);
        } catch (error) {
          failed += 1;
          console.error("[EVENT PAYOUT]", String(payout._id), error.message);
        }
      }
      return {
        synced,
        promoted,
        processed: jobs.length,
        failed,
        ...(pausedByReserveFloor ? { pausedByReserveFloor: true } : {}),
      };
    },
  );
}

module.exports = { settleEventPayouts };
