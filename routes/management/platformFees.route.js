const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const {
  getPlatformFees,
  updatePlatformFees,
} = require("../../controllers/management/platformFees.controller");

const requireFeesRead = requireAdminRoles(
  [...ROLE_GROUPS.FINANCE_ALL, ...ROLE_GROUPS.AUDITOR],
  "Finance or auditor access required",
);
const requireFeesWrite = requireAdminRoles(
  ROLE_GROUPS.FINANCE_MANAGER,
  "Finance manager or super administrator access required",
);

router.get("/", verifyAdmin, requireFeesRead, getPlatformFees);
router.put("/", verifyAdmin, requireFeesWrite, updatePlatformFees);

module.exports = router;
