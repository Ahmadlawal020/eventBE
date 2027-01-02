const { runWorker } = require("../services/eventOperations.service");
const run = () =>
  runWorker("paystack-reconciliation", () =>
    require("../services/management/paystackReconciliation.service").runPaystackVarianceReconciliation({
      trigger: "SCHEDULED",
    }),
  );
module.exports = { run };
