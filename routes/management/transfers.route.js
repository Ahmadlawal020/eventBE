const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles } = verifyAdmin;
const requireTransferMutationAccess = requireAdminRoles(
  ["admin", "super_admin", "superadmin", "moderator", "support_admin", "finance_admin", "finance"],
  "Administrator access required to cancel transfers",
);
const {
  getTransfers,
  getTransferDetail,
  cancelTransfer,
} = require("../../controllers/management/transfers.controller");

router.get("/", verifyAdmin, getTransfers);
router.get("/:id", verifyAdmin, getTransferDetail);
router.patch("/:id/cancel", verifyAdmin, requireTransferMutationAccess, cancelTransfer);

module.exports = router;
