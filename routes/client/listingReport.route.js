const express = require("express");
const router = express.Router();
const verifyJWT = require("../../middleware/verifyJWT");
const limits = require("../../middleware/eventSecurityLimits");
const {
  submitClientReport,
  getMyReportStatus,
} = require("../../controllers/client/listingReport.controller");

router.get("/status", verifyJWT, getMyReportStatus);
router.post("/", verifyJWT, limits.report, submitClientReport);

module.exports = router;
