const express = require("express");
const router = express.Router();
const ticketDashboardController = require("../../controllers/client/ticketDashboard.controller");
const verifyJWT = require("../../middleware/verifyJWT");

// Protect all routes
router.use(verifyJWT);

// GET /api/organiser/ticket-stats
router.get("/stats", ticketDashboardController.getOrganiserTicketStats);

// GET /api/organiser/ticket-stats/:eventId
router.get("/stats/:eventId", ticketDashboardController.getSingleEventTicketStats);

// GET /api/ticket-dashboard/stats/:eventId/attendees
router.get("/stats/:eventId/attendees", ticketDashboardController.getEventAttendees);

// GET /api/ticket-dashboard/stats/:eventId/attendees/export
router.get("/stats/:eventId/attendees/export", ticketDashboardController.exportEventAttendeesCSV);

// GET /api/ticket-dashboard/stats/:eventId/sales/export
router.get("/stats/:eventId/sales/export", ticketDashboardController.exportEventSalesCSV);

// POST /api/ticket-dashboard/stats/:eventId/manual-tickets
router.post("/stats/:eventId/manual-tickets", ticketDashboardController.issueManualEventTickets);

// GET /api/ticket-dashboard/stats/:eventId/activity
router.get("/stats/:eventId/activity", ticketDashboardController.getEventActivity);

module.exports = router;
