const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const requireFinanceRead = requireAdminRoles(
  [...ROLE_GROUPS.FINANCE_ALL, ...ROLE_GROUPS.AUDITOR],
  "Finance or auditor access required",
);
const requireFinanceOps = requireAdminRoles(
  ROLE_GROUPS.FINANCE_ALL,
  "Finance administrator access required",
);
const requireFinanceTreasury = requireAdminRoles(
  ROLE_GROUPS.FINANCE_MANAGER,
  "Finance manager access required",
);
const {
  getPayments,
  exportPaymentsCsv,
  getPaymentDetail,
  verifyPaymentReference,
} = require("../../controllers/management/payments.controller");
const {
  listVenuePayouts,
  getVenuePayoutDetail,
  updateVenuePayout,
  getVenuePayoutReceiptAdmin,
  getPaymentOperationsHealth,
  listOperationalAlerts,
  sendCanaryAlert,
} = require("../../controllers/management/venuePayouts.controller");
const {
  getPaystackBalance,
  getPaystackSettlementSummary,
  syncEventPayoutsAdmin,
  listEventPayouts,
  getEventPayoutDetail,
  getEventPayoutReceiptAdmin,
  updateEventPayout,
} = require("../../controllers/management/eventPayouts.controller");
const paymentExceptions = require("../../controllers/management/paymentExceptions.controller");
const ticketVoidReviews = require("../../controllers/management/ticketVoidReviews.controller");
const {
  computeManagementAccountingSummary,
  formatAccountingSummaryCsv,
  syncMissingGatewayFees,
} = require("../../services/management/accountingSummary.service");

router.get("/accounting-summary", verifyAdmin, requireFinanceRead, async (req, res) => {
  try {
    const summary = await computeManagementAccountingSummary({
      fromDate: req.query.from,
      toDate: req.query.to,
    });
    return res.json({ success: true, data: summary });
  } catch (err) {
    console.error("[ADMIN ACCOUNTING SUMMARY]", err);
    return res.status(500).json({ success: false, message: "Could not compute accounting summary" });
  }
});

router.get("/accounting-summary/export.csv", verifyAdmin, requireFinanceRead, async (req, res) => {
  try {
    const summary = await computeManagementAccountingSummary({
      fromDate: req.query.from,
      toDate: req.query.to,
    });
    const csv = formatAccountingSummaryCsv(summary);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="munasaba-management-accounting-${new Date().toISOString().slice(0, 10)}.csv"`,
    );
    return res.send(csv);
  } catch (err) {
    console.error("[ADMIN ACCOUNTING CSV]", err);
    return res.status(500).json({ success: false, message: "Could not export accounting CSV" });
  }
});

router.post("/sync-gateway-fees", verifyAdmin, requireFinanceOps, async (req, res) => {
  try {
    const result = await syncMissingGatewayFees({
      limit: req.body?.limit ?? req.query?.limit,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    console.error("[ADMIN SYNC GATEWAY FEES]", err);
    return res.status(500).json({ success: false, message: "Could not sync Paystack gateway fees" });
  }
});

router.get("/", verifyAdmin, requireFinanceRead, getPayments);
router.get("/export.csv", verifyAdmin, requireFinanceRead, exportPaymentsCsv);
router.get("/verify/:reference", verifyAdmin, requireFinanceRead, verifyPaymentReference);
router.get("/paystack-balance", verifyAdmin, requireFinanceRead, getPaystackBalance);
router.get("/paystack-settlement-summary", verifyAdmin, requireFinanceRead, getPaystackSettlementSummary);
router.post("/event-payouts/sync", verifyAdmin, requireFinanceOps, syncEventPayoutsAdmin);
router.get("/event-payouts", verifyAdmin, requireFinanceRead, listEventPayouts);
router.get("/event-payouts/:id/receipt", verifyAdmin, requireFinanceRead, getEventPayoutReceiptAdmin);
router.get("/event-payouts/:id", verifyAdmin, requireFinanceRead, getEventPayoutDetail);
router.post("/event-payouts/:id", verifyAdmin, requireFinanceOps, updateEventPayout);
router.get("/venue-payouts", verifyAdmin, requireFinanceRead, listVenuePayouts);
router.get("/venue-payouts/:id/receipt", verifyAdmin, requireFinanceRead, getVenuePayoutReceiptAdmin);
router.get("/venue-payouts/:id", verifyAdmin, requireFinanceRead, getVenuePayoutDetail);
router.post("/venue-payouts/:id", verifyAdmin, requireFinanceOps, updateVenuePayout);
router.get("/exceptions", verifyAdmin, requireFinanceRead, paymentExceptions.list);
router.get("/exceptions/:id/receipt", verifyAdmin, requireFinanceRead, paymentExceptions.getExceptionReceiptAdmin);
router.post("/exceptions/:id", verifyAdmin, requireFinanceOps, paymentExceptions.update);
router.get("/void-reviews", verifyAdmin, requireFinanceRead, ticketVoidReviews.list);
router.post("/void-reviews/:id", verifyAdmin, requireFinanceOps, ticketVoidReviews.update);
router.get("/operations", verifyAdmin, requireFinanceRead, getPaymentOperationsHealth);
router.get("/alerts", verifyAdmin, requireFinanceRead, listOperationalAlerts);
router.post("/alerts/canary", verifyAdmin, requireFinanceTreasury, sendCanaryAlert);
router.get("/:id", verifyAdmin, requireFinanceRead, getPaymentDetail);

module.exports = router;
