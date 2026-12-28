const express = require("express");
const router = express.Router();
const {
  getMyTickets,
  getTicketDetails,
  submitTransferredEscrowBankDetails,
  getTransferredEscrowRefundReceipt,
  validateTicket,
  uncheckInTicket,
  verifyTicket,
  getEventCheckInStats,
} = require("../../controllers/client/userEventTicket.controller");
const verifyJWT = require("../../middleware/verifyJWT");

// All routes here are protected
router.use(verifyJWT);

// User-facing
router.get("/my-tickets", getMyTickets);
router.post("/:id/escrow-refund-bank-details", submitTransferredEscrowBankDetails);
router.get("/:id/escrow-refund-receipt", getTransferredEscrowRefundReceipt);
router.get("/:id", getTicketDetails);

// Entry control (organisers/staff)
router.post("/verify", verifyTicket);
router.post("/validate", validateTicket);
router.post("/uncheck-in", uncheckInTicket);


// Analytics (organisers)
router.get("/stats/:eventId", getEventCheckInStats);

module.exports = router;
