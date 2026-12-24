const express = require("express");
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const {
  getAdminEventCenterSettings,
  updateAdminEventCenterSettings,
} = require("../../controllers/management/eventCenterSettings.controller");

const router = express.Router();
const requireSettingsRead = requireAdminRoles(
  [...ROLE_GROUPS.SUPER, ...ROLE_GROUPS.AUDITOR, ...ROLE_GROUPS.OPS],
  "Administrator, auditor, or operations access required to view venue settings",
);
router.get("/", verifyAdmin, requireSettingsRead, getAdminEventCenterSettings);
router.put(
  "/",
  verifyAdmin,
  requireAdminRoles(ROLE_GROUPS.SUPER, "Global administrator access required"),
  updateAdminEventCenterSettings,
);

module.exports = router;
