const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const requireRefundRead = requireAdminRoles(
  [...ROLE_GROUPS.FINANCE_ALL, ...ROLE_GROUPS.AUDITOR, ...ROLE_GROUPS.OPS, ...ROLE_GROUPS.SUPPORT],
  "Finance, operations, support, or auditor access required",
);
const requireRefundCaseTriage = requireAdminRoles(
  [...ROLE_GROUPS.FINANCE_ALL, ...ROLE_GROUPS.SUPPORT],
  "Support or finance administrator access required",
);
const requireRefundResolution = requireAdminRoles(
  ROLE_GROUPS.FINANCE_ALL,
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
} = require("../../controllers/management/eventCenterRefunds.controller");

const operations = require("../../controllers/management/eventCenterRefundOperations.controller");
const escrowBatches = require("../../controllers/management/escrowRefundBatches.controller");
const requireEscrowInitialize = requireAdminRoles(
  ROLE_GROUPS.FINANCE_MANAGER,
  "Finance manager access required to initialize escrow refunds",
);
router.get("/operations", verifyAdmin, requireRefundRead, operations.operations);
router.get("/operations/failed-notices", verifyAdmin, requireRefundRead, operations.failedNotices);
router.post("/operations/failed-notices/:noticeId/retry", verifyAdmin, requireRefundResolution, operations.retryNotice);
router.post("/:bookingId/initialize-escrow", verifyAdmin, requireEscrowInitialize, escrowBatches.initializeVenueEscrowRefund);
router.get("/", verifyAdmin, requireRefundRead, getRefunds);
router.patch("/:id/direct-case/recover", verifyAdmin, requireRefundResolution, recoverDirectRefundCase);
router.get("/:id/receipt", verifyAdmin, requireRefundRead, getRefundReceipt);
router.get("/:id", verifyAdmin, requireRefundRead, getRefundDetail);
router.patch("/:id/direct-case/assign", verifyAdmin, requireRefundCaseTriage, assignDirectRefundCase);
router.post("/:id/direct-case/notes", verifyAdmin, requireRefundCaseTriage, addDirectRefundCaseNote);
router.patch("/:id/direct-case/resolve", verifyAdmin, requireRefundResolution, resolveDirectRefundCase);

module.exports = router;
