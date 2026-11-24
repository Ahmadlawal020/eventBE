const express = require("express");
const router = express.Router();
const {
  getBookingHistory,
  getAllBookingHistory,
  createHistoryEntry,
  getUnifiedBookings,
  getBookingActivity,
  getBookingFullDetails,
  exportBookingsCSV,
  generateBookingInvoicePDF,
} = require("../../controllers/client/bookingHistory.controller");
const verifyJWT = require("../../middleware/verifyJWT");

router.get("/bookings", verifyJWT, getUnifiedBookings);
router.get("/export.csv", verifyJWT, exportBookingsCSV);
router.get("/all", verifyJWT, getAllBookingHistory);
router.get("/booking/:bookingId/activity", verifyJWT, getBookingActivity);
router.get("/booking/:bookingId/details", verifyJWT, getBookingFullDetails);
router.get("/booking/:bookingId/invoice.pdf", verifyJWT, generateBookingInvoicePDF);
router.get("/:eventCenterId", verifyJWT, getBookingHistory);
router.post("/", verifyJWT, createHistoryEntry);

module.exports = router;
