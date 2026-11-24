const express = require("express");
const router = express.Router();
const bookingDashboardController = require("../../controllers/client/bookingDashboard.controller");
const verifyJWT = require("../../middleware/verifyJWT");

/**
 * 📅 Organiser Booking Dashboard Routes
 */

const { exportBookingsCSV } = require("../../controllers/client/bookingHistory.controller");

router.get("/stats", verifyJWT, bookingDashboardController.getOrganiserBookingStats);
router.get("/stats/:venueId", verifyJWT, bookingDashboardController.getSingleVenueBookingStats);
router.get("/stats/:venueId/activities", verifyJWT, bookingDashboardController.getVenueActivities);
router.get("/stats/:venueId/export.csv", verifyJWT, (req, res, next) => {
  req.query.venueId = req.params.venueId;
  return exportBookingsCSV(req, res, next);
});

module.exports = router;
