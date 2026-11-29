const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles } = verifyAdmin;
const { getAuditLogs } = require("../../controllers/management/audit.controller");

router.get("/", verifyAdmin, requireAdminRoles(["admin", "super_admin", "superadmin"]), getAuditLogs);

module.exports = router;
