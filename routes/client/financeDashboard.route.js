const express = require("express");
const router = express.Router();
const financeDashboardController = require("../../controllers/client/financeDashboard.controller");
const verifyJWT = require("../../middleware/verifyJWT");

/**
 * 📅 Organiser Finance Dashboard Routes
 */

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

module.exports = router;
