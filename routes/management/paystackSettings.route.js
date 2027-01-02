const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const {
  getAdminPaystackSettings,
  updateAdminPaystackSettings,
  testAdminPaystackConnection,
} = require("../../controllers/management/paystackSettings.controller");

const requireSettingsRead = requireAdminRoles(
  [...ROLE_GROUPS.FINANCE_ALL, ...ROLE_GROUPS.AUDITOR],
  "Finance or auditor access required",
);
const requireSettingsWrite = requireAdminRoles(
  ROLE_GROUPS.FINANCE_MANAGER,
  "Finance manager or super administrator access required",
);

router.get("/", verifyAdmin, requireSettingsRead, getAdminPaystackSettings);
router.put(
  "/",
  verifyAdmin,
  requireSettingsWrite,
  updateAdminPaystackSettings,
);
router.post(
  "/test-connection",
  verifyAdmin,
  requireSettingsRead,
  testAdminPaystackConnection,
);

module.exports = router;
