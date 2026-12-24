const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const BookingAttendance = require("../../models/client/bookingAttendance.schema");
const { bookingSessions } = require("../../services/bookingAttendance.service");
const { resolveVenueTimeZone } = require("../../services/locationTimeZone");
const UserEventTicket = require("../../models/client/userEventTicket.schema");

/**
 * GET ALL TICKETS (Aggregated)
 * Fetches both event center bookings and individual event tickets
 */
const getAllMyTickets = async (req, res) => {
  const userId = req.user.id;

  try {
    // 1. Fetch Event Center Tickets (Bookings of venues)
    const eventCenterTickets = await EventCenterBooking.find({
      paymentStatus: { $in: ["COMPLETED", "REFUNDED", "FAILED_REFUND"] },
      $or: [
        { buyer: userId, saleChannel: { $ne: "MERCHANT" } },
        { recipientUser: userId },
      ],
    })
      .populate("eventCenter", "venueName images location timeZone")
      .sort({ createdAt: -1 })
      .lean();

    const formattedEventCenterBookings = eventCenterTickets.map(ticket => {
      const tz = resolveVenueTimeZone(ticket);
      const sessions = bookingSessions(ticket, tz);
      return {
        ...ticket,
        ticketCategory: 'EVENT_CENTER',
        bookingTimeZone: tz,
        bookingStartsAt: sessions[0]?.startsAt || null,
        bookingEndsAt: sessions.at(-1)?.endsAt || null,
      };
    });

    // 2. Fetch User Event Tickets (Individual tickets for events)
    const userEventTickets = await UserEventTicket.find({
      owner: userId,
      $or: [
        { saleChannel: { $ne: "MERCHANT" } },
        { walkInBuyer: { $ne: true } },
        { issuedBy: { $ne: userId } },
      ],
    })
      .populate("eventId", "title images schedule location")
      .populate("ticketTypeId", "name price")
      .sort({ createdAt: -1 })
      .lean();

    const formattedUserEventTickets = userEventTickets.map(ticket => ({
      ...ticket,
      ticketCategory: 'USER_EVENT',
    }));

    // 3. Combine and sort
    const allTickets = [...formattedEventCenterBookings, ...formattedUserEventTickets]
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    res.status(200).json({
      success: true,
      data: allTickets,
    });
  } catch (error) {
    console.error("[GET ALL TICKETS ERROR]", error);
    res.status(500).json({ success: false, message: "Server error aggregating tickets" });
  }
};

const getTicketDetails = async (req, res) => {
  const ticketId = req.params.id;
  const userId = req.user.id;

  try {
    // Check if it's an Event Center Ticket
    const eventCenterTicket = await EventCenterBooking.findOne({
      _id: ticketId,
      $or: [
        { buyer: userId, saleChannel: { $ne: "MERCHANT" } },
        { recipientUser: userId },
      ],
    })
      .populate("eventCenter");

    if (eventCenterTicket) {
      const tz = resolveVenueTimeZone(eventCenterTicket);
      const sessions = bookingSessions(eventCenterTicket, tz);
      const hasAttendedSession = Boolean(
        await BookingAttendance.exists({
          bookingId: String(eventCenterTicket._id),
          status: "ATTENDED",
        }),
      );
      return res.status(200).json({
        success: true,
        data: {
          ...require("../../services/guestVenueBooking.service").guestVenueBooking(eventCenterTicket),
          ticketCategory: 'EVENT_CENTER',
          bookingTimeZone: tz,
          bookingStartsAt: sessions[0]?.startsAt || null,
          bookingEndsAt: sessions.at(-1)?.endsAt || null,
          hasAttendedSession,
        }
      });
    }

    // Check if it's a User Event Ticket
    const userEventTicket = await UserEventTicket.findOne({ _id: ticketId, owner: userId })
      .populate("eventId")
      .populate("ticketTypeId");

    if (userEventTicket) {
      return res.status(200).json({
        success: true,
        data: {
          ...userEventTicket.toObject(),
          ticketCategory: 'USER_EVENT',
        }
      });
    }

    return res.status(404).json({ success: false, message: "Ticket not found" });
  } catch (error) {
    console.error("[GET TICKET DETAILS ERROR]", error);
    res.status(500).json({ success: false, message: "Server error fetching ticket details" });
  }
};

module.exports = {
  getAllMyTickets,
  getTicketDetails,
};
