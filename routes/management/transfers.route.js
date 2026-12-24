const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const requireTransferRead = requireAdminRoles(
  [...ROLE_GROUPS.SUPER, ...ROLE_GROUPS.AUDITOR, ...ROLE_GROUPS.OPS, ...ROLE_GROUPS.SUPPORT],
  "Operations, support, or auditor access required",
);
const requireTransferMutationAccess = requireAdminRoles(
  [...ROLE_GROUPS.OPS, ...ROLE_GROUPS.SUPPORT],
  "Operations or support administrator access required to cancel pending transfers",
);
const {
  getTransfers,
  getTransferDetail,
  cancelTransfer,
} = require("../../controllers/management/transfers.controller");

router.get("/", verifyAdmin, requireTransferRead, getTransfers);
router.get("/:id", verifyAdmin, requireTransferRead, getTransferDetail);
router.patch("/:id/cancel", verifyAdmin, requireTransferMutationAccess, cancelTransfer);

module.exports = router;
