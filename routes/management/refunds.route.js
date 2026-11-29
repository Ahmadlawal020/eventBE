const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles } = verifyAdmin;
const requireFinanceAccess = requireAdminRoles(
  ["admin", "super_admin", "superadmin", "finance_admin", "finance"],
  "Finance administrator access required",
);
const {
  getRefunds,
  getRefundDetail,
  getRefundReceipt,
  assignDirectRefundCase,
  addDirectRefundCaseNote,
  resolveDirectRefundCase,
  recoverDirectRefundCase,
} = require("../../controllers/management/refunds.controller");

const operations = require("../../controllers/management/refundOperations.controller");
router.get("/operations", verifyAdmin, requireFinanceAccess, operations.operations);
router.get("/operations/failed-notices", verifyAdmin, requireFinanceAccess, operations.failedNotices);
router.post("/operations/failed-notices/:noticeId/retry", verifyAdmin, requireFinanceAccess, operations.retryNotice);
router.get("/", verifyAdmin, requireFinanceAccess, getRefunds);
router.patch("/:id/direct-case/recover", verifyAdmin, requireFinanceAccess, recoverDirectRefundCase);
router.get("/:id/receipt", verifyAdmin, requireFinanceAccess, getRefundReceipt);
router.get("/:id", verifyAdmin, requireFinanceAccess, getRefundDetail);
router.patch("/:id/direct-case/assign", verifyAdmin, requireFinanceAccess, assignDirectRefundCase);
router.post("/:id/direct-case/notes", verifyAdmin, requireFinanceAccess, addDirectRefundCaseNote);
router.patch("/:id/direct-case/resolve", verifyAdmin, requireFinanceAccess, resolveDirectRefundCase);

module.exports = router;
