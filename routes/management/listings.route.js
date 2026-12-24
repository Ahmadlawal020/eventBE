const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const {
  getListings,
  getListingDetails,
  updateListingStatus,
  updateListing,
} = require("../../controllers/management/listings.controller");

const requireListingStatusAccess = requireAdminRoles(
  [...ROLE_GROUPS.MODERATOR, ...ROLE_GROUPS.OPS],
  "Moderator or marketplace operations access required to change listing status",
);

router.get("/", verifyAdmin, getListings);
router.get("/:type/:id", verifyAdmin, getListingDetails);
router.patch("/:type/:id/status", verifyAdmin, requireListingStatusAccess, updateListingStatus);
router.patch(
  "/:type/:id",
  verifyAdmin,
  requireAdminRoles(ROLE_GROUPS.SUPER, "Administrator access required to edit listing details"),
  updateListing,
);

module.exports = router;
