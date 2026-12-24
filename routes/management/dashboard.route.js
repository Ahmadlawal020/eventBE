const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const {
  getAdminOverview,
  getAdminAnalytics,
  getAdminNotifications,
} = require("../../controllers/management/dashboard.controller");

const requireExecutiveRead = requireAdminRoles(
  [...ROLE_GROUPS.SUPER, ...ROLE_GROUPS.AUDITOR],
  "Super administrator or auditor access required",
);

router.get("/overview", verifyAdmin, requireExecutiveRead, getAdminOverview);
router.get("/analytics", verifyAdmin, requireExecutiveRead, getAdminAnalytics);
router.get("/notifications", verifyAdmin, getAdminNotifications);

module.exports = router;
