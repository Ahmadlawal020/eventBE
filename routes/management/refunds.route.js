const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const requireRefundRead = requireAdminRoles(
  [...ROLE_GROUPS.FINANCE_ALL, ...ROLE_GROUPS.AUDITOR, ...ROLE_GROUPS.SUPPORT],
  "Finance, support, or auditor access required",
);
const requireRefundCaseTriage = requireAdminRoles(
  [...ROLE_GROUPS.FINANCE_ALL, ...ROLE_GROUPS.SUPPORT],
  "Support or finance administrator access required",
);
const requireRefundResolution = requireAdminRoles(
  ROLE_GROUPS.FINANCE_ALL,
  "Finance administrator access required",
);
const requireEscrowBatchTrigger = requireAdminRoles(
  ROLE_GROUPS.FINANCE_MANAGER,
  "Finance manager access required to trigger escrow refund batches",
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
const escrowBatches = require("../../controllers/management/escrowRefundBatches.controller");

router.get("/operations", verifyAdmin, requireRefundRead, operations.operations);
router.get("/operations/failed-notices", verifyAdmin, requireRefundRead, operations.failedNotices);
router.post("/operations/failed-notices/:noticeId/retry", verifyAdmin, requireRefundResolution, operations.retryNotice);
router.get("/event-batches", verifyAdmin, requireRefundRead, escrowBatches.listEventRefundBatches);
router.get("/event-batches/:id", verifyAdmin, requireRefundRead, escrowBatches.getEventRefundBatchDetail);
router.post("/event-batches/:id/trigger", verifyAdmin, requireEscrowBatchTrigger, escrowBatches.triggerBatch);
router.get("/venue-escrow", verifyAdmin, requireRefundRead, escrowBatches.listVenueEscrowRefunds);
router.post("/venue-escrow/:bookingId/initialize", verifyAdmin, requireEscrowBatchTrigger, escrowBatches.initializeVenueEscrowRefund);
router.post("/escrow-transferred-tickets/:ticketId/settle", verifyAdmin, requireEscrowBatchTrigger, escrowBatches.settleTransferredEscrowTicketRefund);
router.post("/escrow-transferred-tickets/:ticketId/paystack-transfer", verifyAdmin, requireEscrowBatchTrigger, escrowBatches.initiateTransferredEscrowPaystackTransfer);
router.post("/escrow-transferred-tickets/:ticketId/paystack-transfer/finalize-otp", verifyAdmin, requireEscrowBatchTrigger, escrowBatches.finalizeTransferredEscrowPaystackTransferOtp);
router.post("/escrow-transferred-tickets/:ticketId/paystack-transfer/resend-otp", verifyAdmin, requireEscrowBatchTrigger, escrowBatches.resendTransferredEscrowPaystackTransferOtp);
router.post("/escrow-transferred-tickets/:ticketId/paystack-transfer/sync", verifyAdmin, requireEscrowBatchTrigger, escrowBatches.syncTransferredEscrowPaystackTransfer);
router.get("/escrow-transferred-tickets/:ticketId/receipt", verifyAdmin, requireRefundRead, escrowBatches.getTransferredEscrowTicketReceiptAdmin);
router.post("/escrow/:type/:bookingId/retry-customer-details", verifyAdmin, requireRefundResolution, escrowBatches.retryEscrowRefundWithCustomerDetails);
router.get("/", verifyAdmin, requireRefundRead, getRefunds);
router.patch("/:id/direct-case/recover", verifyAdmin, requireRefundResolution, recoverDirectRefundCase);
router.get("/:id/receipt", verifyAdmin, requireRefundRead, getRefundReceipt);
router.get("/:id", verifyAdmin, requireRefundRead, getRefundDetail);
router.patch("/:id/direct-case/assign", verifyAdmin, requireRefundCaseTriage, assignDirectRefundCase);
router.post("/:id/direct-case/notes", verifyAdmin, requireRefundCaseTriage, addDirectRefundCaseNote);
router.patch("/:id/direct-case/resolve", verifyAdmin, requireRefundResolution, resolveDirectRefundCase);

module.exports = router;
