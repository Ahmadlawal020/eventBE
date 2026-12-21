const express = require("express");
const router = express.Router();
const financeDashboardController = require("../../controllers/client/financeDashboard.controller");
const verifyJWT = require("../../middleware/verifyJWT");

router.get("/stats", verifyJWT, financeDashboardController.getFinanceStats);
router.get("/ledger", verifyJWT, financeDashboardController.getFinanceLedger);
router.get("/export.csv", verifyJWT, financeDashboardController.exportFinanceLedgerCSV);
router.get("/tax-summary", verifyJWT, financeDashboardController.getTaxSummary);
router.get("/tax-summary/:year/export.csv", verifyJWT, financeDashboardController.exportTaxSummaryCSV);
router.get("/tax-summary/:year/export.pdf", verifyJWT, financeDashboardController.exportTaxSummaryPDF);
router.get("/banks", verifyJWT, financeDashboardController.getBanksList);
router.post("/verify-account", verifyJWT, financeDashboardController.verifyAccount);
router.post("/verify-password", verifyJWT, financeDashboardController.verifyPassword);
router.post("/setup-subaccount", verifyJWT, financeDashboardController.setupSubaccount);
router.delete("/remove-subaccount", verifyJWT, financeDashboardController.removeSubaccount);
router.get("/venue-payouts/:id/receipt", verifyJWT, financeDashboardController.getOrganiserVenuePayoutReceipt);
router.get("/event-payouts/:id/receipt", verifyJWT, financeDashboardController.getOrganiserEventPayoutReceipt);
router.post(
  "/platform-refunds/:kind/:id/bank-details",
  verifyJWT,
  financeDashboardController.submitBuyerPlatformRefundBankDetails,
);
router.get(
  "/platform-refunds/:kind/:id/receipt",
  verifyJWT,
  financeDashboardController.getBuyerPlatformRefundReceipt,
);

module.exports = router;
