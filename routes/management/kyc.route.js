const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const verifyModerator = require("../../middleware/management/verifyModerator");
const {
  getKycSubmissions,
  getKycDetails,
  reviewKyc,
} = require("../../controllers/management/kyc.controller");

// Identity review is a moderation duty; finance-only staff must not reach it.
router.use(verifyAdmin, verifyModerator);
router.get("/", getKycSubmissions);
router.get("/:id", getKycDetails);
router.put("/:id/review", reviewKyc);

module.exports = router;
