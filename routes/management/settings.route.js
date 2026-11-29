const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles } = verifyAdmin;
const {
  getSettings,
  updateSettings,
} = require("../../controllers/management/settings.controller");

router.use(verifyAdmin, requireAdminRoles(["admin", "super_admin", "superadmin"]));
router.get("/", getSettings);
router.put("/", updateSettings);

module.exports = router;
