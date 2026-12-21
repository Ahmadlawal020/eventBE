const EventPayout = require("../models/client/eventPayout.schema");
const {
  syncHoldingEventPayouts,
  processEventPayout,
} = require("../services/eventPayout.service");

async function settleEventPayouts() {
  return require("../services/eventOperations.service").runWorker(
    "event-payout",
    async () => {
      const { synced, promoted } = await syncHoldingEventPayouts();

      if (process.env.ENABLE_AUTO_PROVIDER_SETTLEMENTS !== "true") {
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

      const jobs = await EventPayout.find({
        status: { $in: ["READY", "PREPARING", "SUBMITTING", "PENDING"] },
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
      return { synced, promoted, processed: jobs.length, failed };
    },
  );
}

module.exports = { settleEventPayouts };
