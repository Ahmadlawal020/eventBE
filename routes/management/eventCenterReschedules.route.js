const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const requireRescheduleRead = requireAdminRoles(
  [...ROLE_GROUPS.SUPER, ...ROLE_GROUPS.AUDITOR, ...ROLE_GROUPS.OPS, ...ROLE_GROUPS.SUPPORT],
  "Operations, support, or auditor access required",
);
const requireRescheduleMutationAccess = requireAdminRoles(
  ROLE_GROUPS.OPS,
  "Marketplace operations or super administrator access required",
);
const {
  getReschedules,
  forceDeclineReschedule,
} = require("../../controllers/management/eventCenterReschedules.controller");

router.get("/", verifyAdmin, requireRescheduleRead, getReschedules);
router.patch(
  "/:bookingId/force-decline",
  verifyAdmin,
  requireRescheduleMutationAccess,
  forceDeclineReschedule,
);

module.exports = router;
