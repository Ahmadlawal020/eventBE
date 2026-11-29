const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles } = verifyAdmin;
const {
  getCoOrganisers,
  getCoOrganiserDetail,
  revokeTeamInvitation,
} = require("../../controllers/management/coOrganisers.controller");

router.get("/", verifyAdmin, getCoOrganisers);
router.get("/:id", verifyAdmin, getCoOrganiserDetail);
router.patch(
  "/:id/revoke",
  verifyAdmin,
  requireAdminRoles(
    ["admin", "super_admin", "superadmin", "moderator"],
    "Moderator or super administrator access required to revoke organiser team access",
  ),
  revokeTeamInvitation,
);

module.exports = router;
