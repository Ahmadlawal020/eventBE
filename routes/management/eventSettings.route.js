const express = require("express");
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const {
  getAdminEventSettings,
  updateAdminEventSettings,
} = require("../../controllers/management/eventSettings.controller");

const router = express.Router();
const requireSettingsRead = requireAdminRoles(
  [...ROLE_GROUPS.SUPER, ...ROLE_GROUPS.AUDITOR, ...ROLE_GROUPS.OPS],
  "Administrator, auditor, or operations access required to view event settings",
);
const requireSuperAdmin = requireAdminRoles(
  ROLE_GROUPS.SUPER,
  "Super administrator access required to update event settings",
);

router.get("/", verifyAdmin, requireSettingsRead, getAdminEventSettings);
router.put("/", verifyAdmin, requireSuperAdmin, updateAdminEventSettings);

module.exports = router;
