const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles } = verifyAdmin;
const requireFinanceAccess = requireAdminRoles(
  ["admin", "super_admin", "superadmin", "finance_admin", "finance"],
  "Finance administrator access required",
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
} = require("../../services/management/accountingSummary.service");

router.get("/accounting-summary", verifyAdmin, requireFinanceAccess, async (req, res) => {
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

router.get("/accounting-summary/export.csv", verifyAdmin, requireFinanceAccess, async (req, res) => {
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

router.get("/", verifyAdmin, requireFinanceAccess, getPayments);
router.get("/export.csv", verifyAdmin, requireFinanceAccess, exportPaymentsCsv);
router.get("/verify/:reference", verifyAdmin, requireFinanceAccess, verifyPaymentReference);
router.get("/paystack-balance", verifyAdmin, requireFinanceAccess, getPaystackBalance);
router.get("/event-payouts", verifyAdmin, requireFinanceAccess, listEventPayouts);
router.get("/event-payouts/:id/receipt", verifyAdmin, requireFinanceAccess, getEventPayoutReceiptAdmin);
router.get("/event-payouts/:id", verifyAdmin, requireFinanceAccess, getEventPayoutDetail);
router.post("/event-payouts/:id", verifyAdmin, updateEventPayout);
router.get("/venue-payouts", verifyAdmin, requireFinanceAccess, listVenuePayouts);
router.get("/venue-payouts/:id/receipt", verifyAdmin, requireFinanceAccess, getVenuePayoutReceiptAdmin);
router.get("/venue-payouts/:id", verifyAdmin, requireFinanceAccess, getVenuePayoutDetail);
router.post("/venue-payouts/:id", verifyAdmin, updateVenuePayout);
router.get("/exceptions", verifyAdmin, paymentExceptions.list);
router.get("/exceptions/:id/receipt", verifyAdmin, paymentExceptions.getExceptionReceiptAdmin);
router.post("/exceptions/:id", verifyAdmin, paymentExceptions.update);
router.get("/void-reviews", verifyAdmin, ticketVoidReviews.list);
router.post("/void-reviews/:id", verifyAdmin, ticketVoidReviews.update);
router.get("/operations", verifyAdmin, getPaymentOperationsHealth);
router.get("/alerts", verifyAdmin, requireFinanceAccess, listOperationalAlerts);
router.post("/alerts/canary", verifyAdmin, requireFinanceAccess, sendCanaryAlert);
router.get("/:id", verifyAdmin, requireFinanceAccess, getPaymentDetail);

module.exports = router;
