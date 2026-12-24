const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const {
  getCoOrganisers,
  getCoOrganiserDetail,
  revokeTeamInvitation,
} = require("../../controllers/management/coOrganisers.controller");

const requireTeamRead = requireAdminRoles(
  [...ROLE_GROUPS.SUPER, ...ROLE_GROUPS.AUDITOR, ...ROLE_GROUPS.MODERATOR, ...ROLE_GROUPS.OPS],
  "Moderator, operations, or auditor access required",
);

router.get("/", verifyAdmin, requireTeamRead, getCoOrganisers);
router.get("/:id", verifyAdmin, requireTeamRead, getCoOrganiserDetail);
router.patch(
  "/:id/revoke",
  verifyAdmin,
  requireAdminRoles(
    ROLE_GROUPS.MODERATOR,
    "Moderator or super administrator access required to revoke organiser team access",
  ),
  revokeTeamInvitation,
);

module.exports = router;
