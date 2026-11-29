const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles } = verifyAdmin;
const requireGateMutationAccess = requireAdminRoles(
  ["admin", "super_admin", "superadmin", "moderator", "support_admin", "support"],
  "Moderator or administrator access required for manual check-in",
);
const {
  getTickets,
  getTicketDetail,
  getGateOverview,
  adminManualCheckIn,
} = require("../../controllers/management/tickets.controller");

router.get("/", verifyAdmin, getTickets);
router.get("/gate-overview", verifyAdmin, getGateOverview);
router.post("/manual-checkin", verifyAdmin, requireGateMutationAccess, adminManualCheckIn);
router.get("/:id", verifyAdmin, getTicketDetail);

module.exports = router;
