const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const StaffInvitation = require("../../models/client/staffInvitation.schema");
const CoOrganiserInvitation = require("../../models/client/coOrganiserInvitation.schema");
const mongoose = require("mongoose");
const { hasSlotConflict } = require("../../utils/slotConflict");
const { logBookingHistory } = require("./bookingHistory.controller");

const escapeRegex = (value = "") => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Authorization helper: check if user can manage bookings for an event center
 * Owner: always has access
 * Co-organiser: MANAGE_BOOKINGS, ALL_ACCESS, or VIEW_CALENDAR
 * Staff: MANAGE_BOOKINGS
 */
async function authorizeBookingAccess(userId, eventCenterId, allowCalendarView = true) {
  const eventCenter = await EventCenter.findById(eventCenterId);
  if (!eventCenter) return { authorized: false, error: "Event center not found" };

  // Owner always has access
  if (String(eventCenter.createdBy) === userId) return { authorized: true };

  // Co-organiser with MANAGE_BOOKINGS, ALL_ACCESS, or VIEW_CALENDAR
  const coOrganiserInvite = await CoOrganiserInvitation.findOne({
    coOrganiser: userId,
    host: eventCenter.createdBy,
    status: "ACCEPTED",
    "listings.listingId": eventCenter._id,
    permissions: { $in: allowCalendarView ? ["MANAGE_BOOKINGS", "ALL_ACCESS", "VIEW_CALENDAR"] : ["MANAGE_BOOKINGS", "ALL_ACCESS"] }
  });
  if (coOrganiserInvite) return { authorized: true };

  // Staff with MANAGE_BOOKINGS or ALL_ACCESS
  const staffInvite = await StaffInvitation.findOne({
    staff: userId,
    organiser: eventCenter.createdBy,
    status: "ACCEPTED",
    "listings.listingId": eventCenter._id,
    permissions: { $in: ["MANAGE_BOOKINGS", "ALL_ACCESS"] }
  });
  if (staffInvite) return { authorized: true };

  return { authorized: false, error: "Not authorized to manage this booking" };
}

/**
 * Get all bookings for an event center, optionally filtered by status or date
 */
exports.getEventCenterBookings = async (req, res) => {
  try {
    const { eventCenterId } = req.params;
    const { status, page = 1, limit = 20, timeFilter } = req.query;

    if (!mongoose.Types.ObjectId.isValid(eventCenterId)) {
      return res.status(400).json({ success: false, message: "Invalid event center ID." });
    }

    const auth = await authorizeBookingAccess(req.user.id, eventCenterId);
    if (!auth.authorized) {
      return res.status(403).json({ success: false, message: auth.error });
    }

    const query = { eventCenter: eventCenterId };

    if (status) {
      query.status = status;
    }

    // Filter based on the venue's local calendar day so host device timezone never drifts
    const venueDoc = await EventCenter.findById(eventCenterId).select("timeZone location").lean();
    const venueTz = require("../../services/locationTimeZone").resolveVenueTimeZone(venueDoc);
    const venueTodayKey = require("../../services/bookingAttendance.service").dayOf(new Date(), venueTz);
    const venueTodayStart = new Date(`${venueTodayKey}T00:00:00.000Z`);
    if (timeFilter === "upcoming") {
      query["selectedDates.date"] = { $gte: venueTodayStart };
    } else if (timeFilter === "past") {
      query["selectedDates.date"] = { $lt: venueTodayStart };
    }

    const skip = (page - 1) * limit;

    const bookings = await EventCenterBooking.find(query)
      .select("-qrPayload")
      .populate("buyer", "firstName surname email avatar")
      .sort({ "selectedDates.0.date": 1, createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit));

    const total = await EventCenterBooking.countDocuments(query);

    res.status(200).json({
      success: true,
      data: await require("../../services/bookingAttendance.service").withCurrentCheckIns(bookings),
      pagination: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error("Error fetching bookings:", error);
    res.status(500).json({ success: false, message: "Server error." });
  }
};

/**
 * Get details of a specific booking
 */
exports.getBookingDetails = async (req, res) => {
  try {
    const { bookingId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(bookingId)) {
      return res.status(400).json({ success: false, message: "Invalid booking ID." });
    }

    const booking = await EventCenterBooking.findById(bookingId)
      .select("-qrPayload")
      .populate("buyer", "firstName surname email avatar phoneNumber");

    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found." });
    }

    const auth = await authorizeBookingAccess(req.user.id, booking.eventCenter);
    if (!auth.authorized) {
      return res.status(403).json({ success: false, message: auth.error });
    }

    res.status(200).json({
      success: true,
      data: (await require("../../services/bookingAttendance.service").withCurrentCheckIns([booking]))[0],
    });
  } catch (error) {
    console.error("Error fetching booking details:", error);
    res.status(500).json({ success: false, message: "Server error." });
  }
};

/**
 * Search bookings by ticket number, guest name, or email
 */
exports.searchBooking = async (req, res) => {
  try {
    const { eventCenterId } = req.params;
    const { query } = req.query;

    if (!query) {
      return res.status(400).json({ success: false, message: "Search query is required." });
    }

    if (!mongoose.Types.ObjectId.isValid(eventCenterId)) {
      return res.status(400).json({ success: false, message: "Invalid event center ID." });
    }

    const auth = await authorizeBookingAccess(req.user.id, eventCenterId);
    if (!auth.authorized) {
      return res.status(403).json({ success: false, message: auth.error });
    }

    const safeQuery = escapeRegex(query);

    // Try finding by exact ticket number first
    let bookings = await EventCenterBooking.find({
      eventCenter: eventCenterId,
      ticketNumber: { $regex: safeQuery, $options: "i" },
    })
      .select("-qrPayload")
      .populate("buyer", "firstName surname email avatar");

    if (bookings.length === 0) {
      // If not found by ticket number, search by guest details (name, email)
      bookings = await EventCenterBooking.find({
        eventCenter: eventCenterId,
        $or: [
          { "guestDetails.fullName": { $regex: safeQuery, $options: "i" } },
          { "guestDetails.email": { $regex: safeQuery, $options: "i" } },
        ],
      })
        .select("-qrPayload")
        .populate("buyer", "firstName surname email avatar");
    }

    res.status(200).json({
      success: true,
      data: await require("../../services/bookingAttendance.service").withCurrentCheckIns(bookings),
    });
  } catch (error) {
    console.error("Error searching booking:", error);
    res.status(500).json({ success: false, message: "Server error." });
  }
};

/**
 * Manually check in a guest for a booking (atomic)
 */
exports.manualCheckIn = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const staffId = req.user.id;

    if (!mongoose.Types.ObjectId.isValid(bookingId)) {
      return res.status(400).json({ success: false, message: "Invalid booking ID." });
    }

    const booking = await EventCenterBooking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found." });
    }

    if (req.body?.eventCenterId && String(booking.eventCenter) !== req.body.eventCenterId) {
      return res.status(404).json({ success: false, message: "Booking not found for this venue." });
    }
    const auth = await authorizeBookingAccess(req.user.id, booking.eventCenter, false);
    if (!auth.authorized) {
      return res.status(403).json({ success: false, message: auth.error });
    }

    return res.status(403).json({
      success: false,
      message: "Platform bookings cannot be checked in manually. Scan the guest's ticket QR code to check in.",
    });
  } catch (error) {
    console.error("Error checking in guest manually:", error);
    res.status(error.status || 500).json({ success: false, message: error.status ? error.message : "Server error." });
  }
};

// The organiser action now requires an explicit session; old clients cannot
// accidentally mark every date in a grouped booking as attended.
const attendanceHandlers = () => require("./bookingAttendance.controller").handlers(authorizeBookingAccess);
exports.getVenueAttendance = (req, res) => attendanceHandlers().get(req, res);
exports.updateBookingAttendance = (req, res) => attendanceHandlers().update(req, res);
exports.organiserManualCheckIn = (req, res) => attendanceHandlers().update(req, res);

/** Authoritative check-in state, shared by the calendar and upcoming list. */
exports.getVenueCheckIns = async (req, res) => {
  try {
    const { eventCenterId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(eventCenterId)) return res.status(400).json({ success: false, message: "Invalid venue ID." });
    const access = await authorizeBookingAccess(req.user.id, eventCenterId);
    if (!access.authorized) return res.status(403).json({ success: false, message: access.error });
    const manageAccess = await authorizeBookingAccess(req.user.id, eventCenterId, false);
    const venue = await EventCenter.findById(eventCenterId).lean();
    const [platform, manual] = await Promise.all([
      EventCenterBooking.find({ eventCenter: eventCenterId }).select("-qrPayload").lean(),
      require("../../services/manualBookingRead.service").getManualBookings([venue]),
    ]);
    const current = await require("../../services/bookingAttendance.service").withCurrentCheckIns([...platform, ...manual]);
    const bookings = Object.fromEntries(current.map(booking => [String(booking._id), booking.checkIn]));
    return res.json({ success: true, data: { bookings, canCheckIn: manageAccess.authorized && req.user.roles?.includes("organiser") } });
  } catch (error) {
    console.error("[VENUE CHECK-INS]", error);
    return res.status(500).json({ success: false, message: "Could not load check-in status." });
  }
};

/**
 * Cancel a booking
 */
exports.cancelBooking = async (req, res) => {
  try {
    const booking = await EventCenterBooking.findById(req.params.bookingId);
    if (!booking) return res.status(404).json({ message: "Booking not found." });
    const access = await authorizeBookingAccess(req.user.id, booking.eventCenter, false);
    if (!access.authorized) return res.status(403).json({ message: access.error });
    const updated = await require("../../services/venueCancellation.service").cancel(booking._id, { actor: req.user.id, reason: req.body.reason, expectedRefundMinor: req.body.expectedRefundMinor });
    res.json({ success: true, message: "Booking cancelled. Any refund is tracked separately.", data: updated });
  } catch (error) { res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : "Could not cancel booking." }); }
};

/**
 * Get real-time stats for an event center (e.g. today's bookings, checked-in count)
 */
exports.getBookingStats = async (req, res) => {
  try {
    const { eventCenterId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(eventCenterId)) {
      return res.status(400).json({ success: false, message: "Invalid event center ID." });
    }

    const auth = await authorizeBookingAccess(req.user.id, eventCenterId);
    if (!auth.authorized) {
      return res.status(403).json({ success: false, message: auth.error });
    }

    const venueDoc = await EventCenter.findById(eventCenterId).select("timeZone location").lean();
    const venueTz = require("../../services/locationTimeZone").resolveVenueTimeZone(venueDoc);
    const today = require("../../services/bookingAttendance.service").dayOf(new Date(), venueTz);
    const startOfDay = new Date(`${today}T00:00:00.000Z`);
    const endOfDay = new Date(`${today}T23:59:59.999Z`);

    // Get all bookings that include today in their selected dates
    const todaysBookingsQuery = {
      eventCenter: eventCenterId,
      status: { $in: ["ACTIVE", "CONFIRMED"] },
      "selectedDates.date": { $gte: startOfDay, $lte: endOfDay },
    };

    const totalExpectedToday = await EventCenterBooking.countDocuments(todaysBookingsQuery);

    const attendanceBookings = await require("../../services/bookingAttendance.service").attendanceForBookings(
      await EventCenterBooking.find(todaysBookingsQuery).lean());
    const checkedInToday = attendanceBookings.filter(b => b.attendance.sessions.some(session => session.date === today && session.status === "ATTENDED")).length;

    const totalActiveBookings = await EventCenterBooking.countDocuments({
      eventCenter: eventCenterId,
      status: { $in: ["ACTIVE", "CONFIRMED"] },
    });

    res.status(200).json({
      success: true,
      data: {
        totalExpectedToday,
        checkedInToday,
        pendingCheckIns: totalExpectedToday - checkedInToday,
        totalActiveBookings
      },
    });
  } catch (error) {
    console.error("Error getting booking stats:", error);
    res.status(500).json({ success: false, message: "Server error." });
  }
};

/**
 * Reschedule a booking to new dates
 */
exports.previewReschedule = async (req, res) => {
  try {
    const data = await require("../../services/organiserReschedule.service").prepare(req.params.bookingId, req.body.eventCenterId, req.body.newDates, req.user.id, null, { keepOriginalPrice: req.body.keepOriginalPrice === true });
    res.json({ success: true, data: data.review });
  } catch (error) { res.status(error.status || error.statusCode || 500).json({ message: error.status || error.statusCode ? error.message : "Could not review rescheduling." }); }
};
exports.rescheduleBooking = async (req, res) => {
  try {
    if (typeof req.body.reviewToken !== "string") return res.status(409).json({ message: "Review the dates and price before confirming." });
    const updated = await require("../../services/organiserReschedule.service").commit(req.params.bookingId, req.body.eventCenterId, req.body.newDates, req.user.id, { reviewToken: req.body.reviewToken, reason: req.body.reason, keepOriginalPrice: req.body.keepOriginalPrice === true });
    res.json({ success: true, message: "Booking rescheduled. Record any payment or refund separately.", data: updated });
  } catch (error) { res.status(error.status || error.statusCode || 500).json({ message: error.status || error.statusCode ? error.message : "Could not reschedule booking." }); }
};

const operationHandlers = () => require("./bookingOperations.controller").handlers(authorizeBookingAccess);
exports.getBookingOperations = (req, res) => operationHandlers().details(req, res);
exports.updateBookingOperations = (req, res) => operationHandlers().update(req, res);


exports.getCancellationPreview = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.bookingId)) return res.status(400).json({ message: "Invalid booking ID." });
    const booking = await EventCenterBooking.findById(req.params.bookingId).lean();
    if (!booking) return res.status(404).json({ message: "Booking not found." });
    const access = await authorizeBookingAccess(req.user.id, booking.eventCenter, false);
    if (!access.authorized) return res.status(403).json({ message: access.error });
    if (String(booking.organiser) !== String(req.user.id)) return res.status(403).json({ message: "Only the booking organiser can cancel and arrange its refund." });
    return res.json({ success: true, data: await require("../../services/venueCancellation.service").preview(booking) });
  } catch (error) { console.error("[CANCELLATION PREVIEW]", error); return res.status(500).json({ message: "Could not load cancellation details." }); }
};
