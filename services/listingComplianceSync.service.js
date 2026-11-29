// Shared listing compliance synchronization service so both client and
// management layers can trigger organiser/owner publishing eligibility updates
// without cross-importing controller modules.

async function syncUserListingsCompliance(userId, options = { throwOnError: false }) {
  const { syncUserEvents } = require("../controllers/client/event.controller");
  const { syncUserEventCenters } = require("../controllers/client/eventCenter.controller");
  await Promise.all([
    syncUserEvents(userId, options),
    syncUserEventCenters(userId, options),
  ]);
}

module.exports = {
  syncUserListingsCompliance,
};
