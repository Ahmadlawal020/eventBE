const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const { getAuditLogs } = require("../../controllers/management/audit.controller");

router.get(
  "/",
  verifyAdmin,
  requireAdminRoles(
    [...ROLE_GROUPS.SUPER, ...ROLE_GROUPS.AUDITOR],
    "Super administrator or auditor access required",
  ),
  getAuditLogs,
);

module.exports = router;
