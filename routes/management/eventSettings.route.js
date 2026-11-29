const express = require("express");
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles } = verifyAdmin;
const {
  getAdminEventSettings,
  updateAdminEventSettings,
} = require("../../controllers/management/eventSettings.controller");

const router = express.Router();
const requireSuperAdmin = requireAdminRoles(
  ["admin", "super_admin", "superadmin"],
  "Super administrator access required to update event settings",
);

router.get("/", verifyAdmin, getAdminEventSettings);
router.put("/", verifyAdmin, requireSuperAdmin, updateAdminEventSettings);

module.exports = router;
