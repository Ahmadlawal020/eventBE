const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const requireTicketsRead = requireAdminRoles(
  [
    ...ROLE_GROUPS.SUPER,
    ...ROLE_GROUPS.AUDITOR,
    "finance_ops",
    ...ROLE_GROUPS.OPS,
    ...ROLE_GROUPS.SUPPORT,
  ],
  "Operations, support, finance ops, or auditor access required",
);
const requireGateRead = requireAdminRoles(
  [...ROLE_GROUPS.SUPER, ...ROLE_GROUPS.AUDITOR, ...ROLE_GROUPS.OPS, ...ROLE_GROUPS.SUPPORT],
  "Operations, support, or auditor access required",
);
const requireGateMutationAccess = requireAdminRoles(
  ROLE_GROUPS.OPS,
  "Marketplace operations or super administrator access required for manual check-in",
);
const {
  getTickets,
  getTicketDetail,
  getGateOverview,
  adminManualCheckIn,
} = require("../../controllers/management/tickets.controller");

router.get("/", verifyAdmin, requireTicketsRead, getTickets);
router.get("/gate-overview", verifyAdmin, requireGateRead, getGateOverview);
router.post("/manual-checkin", verifyAdmin, requireGateMutationAccess, adminManualCheckIn);
router.get("/:id", verifyAdmin, requireTicketsRead, getTicketDetail);

module.exports = router;
