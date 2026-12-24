const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const {
  getBookings,
  getBookingDetail,
  updateBookingStatus,
  getVenueCalendar,
} = require("../../controllers/management/bookings.controller");

const requireCalendarRead = requireAdminRoles(
  [...ROLE_GROUPS.SUPER, ...ROLE_GROUPS.AUDITOR, ...ROLE_GROUPS.OPS, ...ROLE_GROUPS.SUPPORT],
  "Operations, support, or auditor access required",
);
const requireBookingsRead = requireAdminRoles(
  [
    ...ROLE_GROUPS.SUPER,
    ...ROLE_GROUPS.AUDITOR,
    ...ROLE_GROUPS.FINANCE_ALL,
    ...ROLE_GROUPS.OPS,
    ...ROLE_GROUPS.SUPPORT,
  ],
  "Finance, operations, support, or auditor access required",
);

router.get("/calendar", verifyAdmin, requireCalendarRead, getVenueCalendar);
router.get("/", verifyAdmin, requireBookingsRead, getBookings);
router.get("/:type/:id", verifyAdmin, requireBookingsRead, getBookingDetail);
router.patch(
  "/:type/:id/status",
  verifyAdmin,
  requireAdminRoles(
    ROLE_GROUPS.OPS,
    "Marketplace operations or super administrator access required",
  ),
  updateBookingStatus,
);

module.exports = router;
