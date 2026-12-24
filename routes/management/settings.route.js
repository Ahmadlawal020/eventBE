const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const {
  getSettings,
  updateSettings,
} = require("../../controllers/management/settings.controller");

router.use(verifyAdmin);
router.get(
  "/",
  requireAdminRoles(
    [...ROLE_GROUPS.SUPER, ...ROLE_GROUPS.AUDITOR],
    "Super administrator or auditor access required",
  ),
  getSettings,
);
router.put(
  "/",
  requireAdminRoles(ROLE_GROUPS.SUPER, "Super administrator access required"),
  updateSettings,
);

module.exports = router;
