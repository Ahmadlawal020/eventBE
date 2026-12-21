const {
  processEventEscrowRefunds: runEventEscrowRefunds,
} = require("../services/eventEscrowRefund.service");

async function processEventEscrowRefunds() {
  return require("../services/eventOperations.service").runWorker(
    "event-escrow-refund",
    () => runEventEscrowRefunds(),
  );
}

module.exports = { processEventEscrowRefunds };
