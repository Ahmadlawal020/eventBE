const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles } = verifyAdmin;
const requireRescheduleMutationAccess = requireAdminRoles(
  ["admin", "super_admin", "superadmin", "support_admin", "finance_admin", "finance"],
  "Support or finance administrator access required",
);
const {
  getReschedules,
  forceDeclineReschedule,
} = require("../../controllers/management/eventCenterReschedules.controller");

router.get("/", verifyAdmin, getReschedules);
router.patch(
  "/:bookingId/force-decline",
  verifyAdmin,
  requireRescheduleMutationAccess,
  forceDeclineReschedule,
);

module.exports = router;
