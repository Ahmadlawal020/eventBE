const Payout = require("../models/client/venuePayout.schema");
const {
  processVenuePayout,
  promoteEligibleHoldingVenuePayouts,
} = require("../services/venuePayout.service");

async function settleVenuePayouts() {
  return require("../services/eventOperations.service").runWorker("venue-payout", async () => {
    const { promoted } = await promoteEligibleHoldingVenuePayouts();

    // Manual-first settlement: Finance Management transfers funds manually and uploads receipts in eventmdb
    // unless ENABLE_AUTO_PROVIDER_SETTLEMENTS=true is explicitly enabled.
    if (process.env.ENABLE_AUTO_PROVIDER_SETTLEMENTS !== "true") {
      const pendingManualCount = await Payout.countDocuments({
        status: { $in: ["READY", "FAILED", "NEEDS_ATTENTION"] },
      });
      return { promoted, processed: 0, failed: 0, awaitingManualSettlement: pendingManualCount };
    }

    const jobs = await Payout.find({
      status: { $in: ["READY", "PREPARING", "SUBMITTING", "PENDING"] },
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
    return { promoted, processed: jobs.length, failed };
  });
}

module.exports = { settleVenuePayouts };
