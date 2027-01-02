const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const {
  getAdminRefundSettings,
  updateAdminRefundSettings,
} = require("../../controllers/management/refundSettings.controller");

const requireSettingsRead = requireAdminRoles(
  [...ROLE_GROUPS.FINANCE_ALL, ...ROLE_GROUPS.AUDITOR],
  "Finance or auditor access required",
);
const requireSettingsWrite = requireAdminRoles(
  ROLE_GROUPS.FINANCE_MANAGER,
  "Finance manager or super administrator access required",
);

router.get("/", verifyAdmin, requireSettingsRead, getAdminRefundSettings);
router.put("/", verifyAdmin, requireSettingsWrite, updateAdminRefundSettings);

module.exports = router;
