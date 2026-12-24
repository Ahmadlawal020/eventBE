const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles } = verifyAdmin;
const verifyModerator = require("../../middleware/management/verifyModerator");
const { listReviews, moderateReview } = require("../../controllers/management/reviews.controller");

router.get(
  "/",
  verifyAdmin,
  requireAdminRoles([
    "admin",
    "super_admin",
    "superadmin",
    "compliance_auditor",
    "auditor",
    "moderator",
    "marketplace_ops",
    "operations_admin",
  ]),
  listReviews,
);
router.patch("/:id", verifyAdmin, verifyModerator, moderateReview);

module.exports = router;
