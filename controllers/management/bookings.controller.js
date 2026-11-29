const mongoose = require("mongoose");
const EventBooking = require("../../models/client/eventBooking.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const User = require("../../models/client/user.schema");
const Event = require("../../models/client/event.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const {
  recordAdminAction,
} = require("../../services/management/adminAudit.service");

const BOOKING_STATUSES = {
  event: ["ACTIVE", "CANCELLED", "COMPLETED"],
  "event-center": [
    "ACTIVE",
    "CANCELLED",
    "COMPLETED",
    "PENDING_REVIEW",
    "CONFIRMED",
  ],
};

const PAYMENT_STATUSES = {
  event: ["PENDING", "COMPLETED", "FAILED", "REFUNDED"],
  "event-center": [
    "PENDING",
    "COMPLETED",
    "FAILED",
    "REFUNDED",
    "FAILED_REFUND",
  ],
};

const escapeRegex = (value = "") =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const positiveInteger = (value, fallback, maximum) => {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return maximum ? Math.min(parsed, maximum) : parsed;
};

const venueBookingMetrics = async () => {
  const [metrics = {}] = await EventCenterBooking.aggregate([
    {
      $group: {
        _id: null,
        total: { $sum: 1 },
        pendingReview: {
          $sum: { $cond: [{ $eq: ["$status", "PENDING_REVIEW"] }, 1, 0] },
        },
        confirmed: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $in: ["$status", ["ACTIVE", "CONFIRMED"]] },
                  { $eq: ["$paymentStatus", "COMPLETED"] },
                ],
              },
              1,
              0,
            ],
          },
        },
        completed: {
          $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, 1, 0] },
        },
        cancelled: {
          $sum: { $cond: [{ $eq: ["$status", "CANCELLED"] }, 1, 0] },
        },
        paid: {
          $sum: { $cond: [{ $eq: ["$paymentStatus", "COMPLETED"] }, 1, 0] },
        },
        pendingPayment: {
          $sum: { $cond: [{ $eq: ["$paymentStatus", "PENDING"] }, 1, 0] },
        },
        refunded: {
          $sum: { $cond: [{ $eq: ["$paymentStatus", "REFUNDED"] }, 1, 0] },
        },
        checkedIn: { $sum: { $cond: ["$checkIn.isCheckedIn", 1, 0] } },
        revenue: {
          $sum: {
            $cond: [
              { $eq: ["$paymentStatus", "COMPLETED"] },
              { $ifNull: ["$totalPrice.amount", 0] },
              0,
            ],
          },
        },
      },
    },
  ]);

  return {
    total: metrics.total || 0,
    pendingReview: metrics.pendingReview || 0,
    confirmed: metrics.confirmed || 0,
    completed: metrics.completed || 0,
    cancelled: metrics.cancelled || 0,
    paid: metrics.paid || 0,
    pendingPayment: metrics.pendingPayment || 0,
    refunded: metrics.refunded || 0,
    checkedIn: metrics.checkedIn || 0,
    revenue: metrics.revenue || 0,
  };
};

const eventBookingMetrics = async (query) => {
  const [metrics] = await EventBooking.aggregate([
    { $match: query },
    {
      $group: {
        _id: null,
        totalOrders: { $sum: 1 },
        totalRevenue: {
          $sum: {
            $cond: [
              { $eq: ["$paymentStatus", "COMPLETED"] },
              "$totalAmount",
              0,
            ],
          },
        },
        paidOrders: {
          $sum: { $cond: [{ $eq: ["$paymentStatus", "COMPLETED"] }, 1, 0] },
        },
        pendingOrders: {
          $sum: { $cond: [{ $eq: ["$paymentStatus", "PENDING"] }, 1, 0] },
        },
        refundedOrders: {
          $sum: { $cond: [{ $eq: ["$paymentStatus", "REFUNDED"] }, 1, 0] },
        },
        ticketsSold: {
          $sum: {
            $cond: [
              { $eq: ["$paymentStatus", "COMPLETED"] },
              { $sum: "$items.quantity" },
              0,
            ],
          },
        },
      },
    },
    { $project: { _id: 0 } },
  ]);
  return (
    metrics || {
      totalOrders: 0,
      totalRevenue: 0,
      paidOrders: 0,
      pendingOrders: 0,
      refundedOrders: 0,
      ticketsSold: 0,
    }
  );
};

const getBookings = async (req, res) => {
  try {
    const {
      type = "all",
      paymentStatus,
      status,
      bookingMode,
      checkInStatus,
      dateRange,
      search,
      sort = "newest",
    } = req.query;
    if (!["all", "event", "event-center"].includes(type)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid booking type" });
    }

    const page = positiveInteger(req.query.page, 1);
    const limit = positiveInteger(req.query.limit, 20, 100);
    const skip = (page - 1) * limit;
    const expression =
      typeof search === "string" && search.trim()
        ? new RegExp(escapeRegex(search.trim()), "i")
        : null;
    const [people, events, venues] = expression
      ? await Promise.all([
        User.find({
          $or: [
            { firstName: expression },
            { surname: expression },
            { email: expression },
          ],
        })
          .select("_id")
          .limit(250)
          .lean(),
        Event.find({ title: expression }).select("_id").limit(250).lean(),
        EventCenter.find({ venueName: expression })
          .select("_id")
          .limit(250)
          .lean(),
      ])
      : [[], [], []];
    const peopleIds = people.map((person) => person._id);
    const eventIds = events.map((event) => event._id);
    const venueIds = venues.map((venue) => venue._id);
    const requestedTypes = type === "all" ? ["event", "event-center"] : [type];
    const lagosTodayKey = require("../../services/bookingAttendance.service").dayOf(new Date());
    const today = new Date(`${lagosTodayKey}T00:00:00.000Z`);
    const tomorrow = new Date(today.getTime() + 86400000);

    const resultGroups = await Promise.all(
      requestedTypes.map(async (bookingType) => {
        const Model =
          bookingType === "event-center" ? EventCenterBooking : EventBooking;
        const query = {};
        if (BOOKING_STATUSES[bookingType].includes(status))
          query.status = status;
        if (PAYMENT_STATUSES[bookingType].includes(paymentStatus)) {
          query.paymentStatus = paymentStatus;
        }
        if (expression) {
          query.$or = [
            { "guestDetails.fullName": expression },
            { "guestDetails.email": expression },
            { paymentReference: expression },
            { paystackReference: expression },
            { buyer: { $in: peopleIds } },
          ];
          if (bookingType === "event-center") {
            query.$or.push(
              { ticketNumber: expression },
              { organiser: { $in: peopleIds } },
              { eventCenter: { $in: venueIds } },
            );
          } else {
            query.$or.push({ eventId: { $in: eventIds } });
          }
        }

        if (bookingType === "event-center") {
          if (["INSTANT", "REVIEW"].includes(bookingMode))
            query.bookingMode = bookingMode;
          if (checkInStatus === "checked_in")
            query["checkIn.isCheckedIn"] = true;
          if (checkInStatus === "not_checked_in") {
            query["checkIn.isCheckedIn"] = { $ne: true };
          }
          if (dateRange === "today") {
            query["selectedDates.date"] = { $gte: today, $lt: tomorrow };
          }
          if (dateRange === "upcoming")
            query["selectedDates.date"] = { $gte: today };
          if (dateRange === "past")
            query["selectedDates.date"] = { $lt: today };
        }

        if (
          bookingType === "event" &&
          ["today", "upcoming", "past"].includes(dateRange)
        ) {
          const dates =
            dateRange === "today"
              ? { $gte: today, $lt: tomorrow }
              : dateRange === "upcoming"
                ? { $gte: today }
                : { $lt: today };
          const datedEvents = await Event.find({ "schedule.from": dates })
            .select("_id")
            .lean();
          query.eventId = { $in: datedEvents.map((event) => event._id) };
        }
        const sortOptions = {
          amount_low:
            bookingType === "event-center"
              ? { "totalPrice.amount": 1 }
              : { totalAmount: 1 },
          newest: { createdAt: -1 },
          oldest: { createdAt: 1 },
          date_soon:
            bookingType === "event-center"
              ? { "selectedDates.date": 1 }
              : { createdAt: -1 },
          amount_high:
            bookingType === "event-center"
              ? { "totalPrice.amount": -1 }
              : { totalAmount: -1 },
        };
        const population =
          bookingType === "event-center"
            ? [
              {
                path: "buyer",
                select: "firstName surname email phoneNumber profilePicture",
              },
              { path: "organiser", select: "firstName surname email" },
              {
                path: "eventCenter",
                select:
                  "venueName status images location capacity bookingSettings basePrice createdBy",
              },
            ]
            : [
              {
                path: "buyer",
                select: "firstName surname email phoneNumber profilePicture",
              },
              {
                path: "eventId",
                select: "title status images location schedule createdBy",
              },
            ];

        const [items, count] = await Promise.all([
          Model.find(query)
            .select("-qrPayload")
            .populate(population)
            .sort(sortOptions[sort] || sortOptions.newest)
            .skip(type === "all" ? 0 : skip)
            .limit(limit)
            .lean(),
          Model.countDocuments(query),
        ]);
        return {
          count,
          eventMetrics:
            bookingType === "event"
              ? await eventBookingMetrics(query)
              : undefined,
          items: items.map((item) => ({ ...item, bookingType })),
        };
      }),
    );

    const metrics = await venueBookingMetrics();
    const bookings = resultGroups.flatMap((group) => group.items);
    if (type === "all") {
      bookings.sort(
        (left, right) => new Date(right.createdAt) - new Date(left.createdAt),
      );
    }
    const total = resultGroups.reduce((sum, group) => sum + group.count, 0);

    res.status(200).json({
      success: true,
      data: {
        bookings: bookings.slice(0, limit),
        metrics: {
          eventCenters: metrics,
          events: resultGroups.find((group) => group.eventMetrics)
            ?.eventMetrics,
        },
        pagination: {
          total,
          page,
          limit,
          pages: Math.ceil(total / limit),
        },
      },
    });
  } catch (error) {
    console.error("[ADMIN GET BOOKINGS ERROR]", error);
    res
      .status(500)
      .json({ success: false, message: "Server error fetching bookings" });
  }
};

const updateBookingStatus = async (req, res) => {
  try {
    const { type, id } = req.params;
    const { status, paymentStatus, reason } = req.body;
    if (!["event", "event-center"].includes(type)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid booking type" });
    }
    if (!mongoose.isValidObjectId(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid booking ID" });
    }
    if (status && !BOOKING_STATUSES[type].includes(status)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid booking status" });
    }
    if (paymentStatus !== undefined) {
      return res
        .status(400)
        .json({ success: false, message: "Payment state is managed by verified payments and refunds; it cannot be edited manually" });
    }
    if (!status) {
      return res
        .status(400)
        .json({ success: false, message: "No status update provided" });
    }
    const Model = type === "event-center" ? EventCenterBooking : EventBooking;
    const targetType =
      type === "event-center" ? "EventCenterBooking" : "EventBooking";

    const booking = await Model.findById(id);
    if (!booking) {
      return res
        .status(404)
        .json({ success: false, message: "Booking not found" });
    }

    const previousValue = {
      status: booking.status,
      paymentStatus: booking.paymentStatus,
    };

    if (booking.status === status) {
      return res.status(200).json({ success: true, message: "Booking already in requested status" });
    }

    if (type === "event-center") {
      if (booking.status === "CANCELLED") {
        return res.status(409).json({
          success: false,
          message: "Cancelled venue bookings cannot be reactivated because their calendar slots and refunds have been released.",
        });
      }
      if (status === "CANCELLED") {
        if (booking.paymentStatus === "PENDING") {
          await mongoose.connection.transaction(async (session) => {
            const pendingBooking = await EventCenterBooking.findOne({ _id: id, paymentStatus: "PENDING" }).session(session);
            if (!pendingBooking) throw Object.assign(new Error("Booking state changed. Refresh and try again."), { statusCode: 409 });
            await EventCenter.updateOne(
              { _id: pendingBooking.eventCenter },
              {
                $pull: {
                  "availability.unavailableDates": { bookingId: String(id) },
                  "availability.unavailableSlots": { bookingId: String(id) },
                },
              },
              { session },
            );
            pendingBooking.status = "CANCELLED";
            pendingBooking.paymentStatus = "FAILED";
            pendingBooking.inventoryReserved = false;
            await pendingBooking.save({ session });
            await require("../../services/venueBookingEvents.service").recordVenueEvent(
              pendingBooking,
              "CANCELLED",
              null,
              session,
              { actorRole: "ADMIN", reason: reason || "Cancelled by administrator before payment completion." },
            );
          });
        } else if (booking.status === "PENDING_REVIEW") {
          await require("../../services/venueLifecycle.service").cancelVenueBooking(id, {
            actor: null,
            mode: "decline",
            reason: reason || "Cancelled by administrator while awaiting review",
            adminOverride: true,
          });
        } else if (["ACTIVE", "CONFIRMED"].includes(booking.status)) {
          await require("../../services/venueCancellation.service").cancel(id, {
            actor: booking.organiser,
            guest: false,
            reason: reason || "Cancelled by administrator",
            adminOverride: true,
          });
        } else {
          return res.status(409).json({
            success: false,
            message: `Cannot cancel a venue booking in ${booking.status} state.`,
          });
        }
      } else if (status === "CONFIRMED") {
        if (booking.status !== "PENDING_REVIEW") {
          return res.status(409).json({
            success: false,
            message: "Only bookings awaiting host review can be transitioned to CONFIRMED.",
          });
        }
        await require("../../services/venuePayout.service").confirmReviewBooking(id, booking.organiser);
      } else if (status === "COMPLETED") {
        if (!["ACTIVE", "CONFIRMED"].includes(booking.status) || booking.paymentStatus !== "COMPLETED" || booking.paymentResolutionRequired) {
          return res.status(409).json({
            success: false,
            message: "Only active or confirmed paid bookings without payment exceptions can be marked completed.",
          });
        }
        const sessions = require("../../services/bookingAttendance.service").bookingSessions(booking);
        if (!sessions.length || sessions.some((s) => new Date(s.endsAt) > new Date())) {
          return res.status(409).json({
            success: false,
            message: "Venue bookings cannot be marked completed before all booked sessions have ended.",
          });
        }
        await mongoose.connection.transaction(async (session) => {
          const current = await EventCenterBooking.findById(id).session(session);
          current.status = "COMPLETED";
          await current.save({ session });
          await require("../../services/venueBookingEvents.service").recordVenueEvent(current, "COMPLETED", null, session, { actorRole: "ADMIN", reason });
        });
      } else {
        return res.status(409).json({
          success: false,
          message: `Transition from ${booking.status} to ${status} is not permitted.`,
        });
      }
    } else {
      if (booking.status === "CANCELLED" && status !== "CANCELLED") {
        return res.status(409).json({
          success: false,
          message: "Cancelled event orders cannot be reactivated.",
        });
      }
      if (status === "CANCELLED" && booking.status !== "CANCELLED") {
        if (booking.paymentStatus === "COMPLETED") {
          return res.status(409).json({
            success: false,
            message:
              "Paid event orders cannot be cancelled directly because tickets are already issued and refunds are handled manually. Use the Ticket Void Review or Refund workflow instead.",
          });
        }
        if (booking.paymentStatus === "PENDING" && booking.inventoryReserved) {
          await require("../../services/checkoutSafety.service").expireEventReservation(booking._id);
        } else {
          booking.status = "CANCELLED";
          await booking.save();
        }
      } else if (status === "COMPLETED") {
        if (booking.paymentStatus !== "COMPLETED") {
          return res.status(409).json({
            success: false,
            message: "Only paid event orders can be marked completed.",
          });
        }
        booking.status = "COMPLETED";
        await booking.save();
      } else {
        booking.status = status;
        await booking.save();
      }
    }

    const updatedBooking = await Model.findById(id).select("status paymentStatus").lean();

    await recordAdminAction({
      req,
      action: "BOOKING_STATUS_UPDATED",
      targetType,
      targetId: booking._id,
      previousValue,
      newValue: {
        status: updatedBooking?.status || status,
        paymentStatus: updatedBooking?.paymentStatus || booking.paymentStatus,
      },
      metadata: { reason, bookingType: type },
    });

    res.status(200).json({ success: true, message: "Booking updated" });
  } catch (error) {
    console.error("[ADMIN UPDATE BOOKING STATUS ERROR]", error);
    const statusCode = error.statusCode || error.status || 500;
    res
      .status(statusCode)
      .json({ success: false, message: statusCode !== 500 ? error.message : "Server error updating booking" });
  }
};

// @desc Get single booking detail
// @route GET /api/admin/bookings/:type/:id
const getBookingDetail = async (req, res) => {
  try {
    const { type, id } = req.params;
    if (!["event", "event-center"].includes(type)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid booking type" });
    }
    if (!mongoose.isValidObjectId(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid booking ID" });
    }
    const Model = type === "event-center" ? EventCenterBooking : EventBooking;
    const targetType =
      type === "event-center" ? "EventCenterBooking" : "EventBooking";

    const detailQuery = Model.findById(id)
      .select("-qrPayload")
      .populate("buyer", "firstName surname email phoneNumber profilePicture");
    if (type === "event-center") {
      detailQuery
        .populate("checkIn.checkedInBy", "firstName surname email")
        .populate("transferHistory.fromUser", "firstName surname email")
        .populate("transferHistory.toUser", "firstName surname email")
        .populate("cancellation.actor", "firstName surname email")
        .populate("rescheduleRequest.resolvedBy", "firstName surname email");
    }
    const booking = await detailQuery.lean();

    if (!booking) {
      return res
        .status(404)
        .json({ success: false, message: "Booking not found" });
    }

    let venueExtras = {};
    let eventExtras = {};
    if (type === "event") {
      const UserEventTicket = require("../../models/client/userEventTicket.schema");
      const EventRefund = require("../../models/client/eventRefund.schema");
      const [, issuedTickets, refunds] = await Promise.all([
        Model.populate(booking, {
          path: "eventId",
          select: "title status images location schedule createdBy",
          populate: { path: "createdBy", select: "firstName surname email" },
        }),
        UserEventTicket.find({ bookingId: booking._id })
          .select(
            "_id ticketNumber ticketName status checkIn redeemedAt invalidatedReason refundHold createdAt",
          )
          .sort({ createdAt: 1 })
          .lean(),
        EventRefund.find({ bookingId: booking._id })
          .select(
            "_id status amountMinor currency dueAt markedPaidAt confirmedAt disputeReason organiserReference createdAt",
          )
          .sort({ createdAt: -1 })
          .lean(),
      ]);
      eventExtras = { issuedTickets, refunds };
    } else {
      const EventCenterRefund = require("../../models/client/eventCenterRefund.schema");
      const VenuePayout = require("../../models/client/venuePayout.schema");
      const VenueRescheduleCheckout = require("../../models/client/venueRescheduleCheckout.schema");
      const BookingHistory = require("../../models/client/bookingHistory.schema");
      const BookingAttendance = require("../../models/client/bookingAttendance.schema");

      const [, directRefund, payout, rescheduleCheckouts, history, attendance] =
        await Promise.all([
          Model.populate(booking, [
            { path: "organiser", select: "firstName surname email" },
            {
              path: "eventCenter",
              select: "venueName status images location createdBy",
              populate: { path: "createdBy", select: "firstName surname email" },
            },
          ]),
          EventCenterRefund.findOne({ bookingId: booking._id })
            .select(
              "_id status amountMinor sentMinor confirmedMinor currency dueAt organiserReference markedPaidAt confirmedAt disputeReason installments supportRequest managementCase.status createdAt",
            )
            .lean(),
          VenuePayout.findOne({ booking: booking._id })
            .select(
              "_id status amountMinor currency reference providerStatus lastError createdAt updatedAt",
            )
            .lean(),
          VenueRescheduleCheckout.find({ booking: booking._id })
            .select(
              "_id paymentReference status paymentStatus totalPrice platformFeeAmount bookingMode paymentResolutionRequired reason refund createdAt updatedAt",
            )
            .sort({ createdAt: -1 })
            .limit(10)
            .lean(),
          BookingHistory.find({
            $or: [{ ticket: booking._id }, { bookingId: String(booking._id) }],
          })
            .populate("performedBy", "firstName surname email")
            .sort({ createdAt: -1 })
            .limit(30)
            .lean(),
          BookingAttendance.find({ bookingId: String(booking._id) })
            .select("sessionId status revision updatedAt audit")
            .sort({ sessionId: 1 })
            .lean(),
        ]);

      venueExtras = {
        directRefund: directRefund || null,
        payout: payout || null,
        rescheduleCheckouts: rescheduleCheckouts || [],
        history: history || [],
        attendance: attendance || [],
        hasPlatformReceipt: Boolean(booking.paymentResolution?.receipt?.uploadedAt),
      };
    }

    res.status(200).json({
      success: true,
      data: {
        booking: {
          ...booking,
          ...eventExtras,
          ...venueExtras,
          bookingType: type,
          hasQrPayload: Boolean(
            await Model.exists({
              _id: booking._id,
              qrPayload: { $exists: true, $ne: "" },
            }),
          ),
        },
        targetType,
      },
    });
  } catch (error) {
    console.error("[ADMIN GET BOOKING DETAIL ERROR]", error);
    res.status(500).json({
      success: false,
      message: "Server error fetching booking detail",
    });
  }
};

const getVenueCalendar = async (req, res) => {
  try {
    const { venueId } = req.query;
    const { dayOf } = require("../../services/bookingAttendance.service");
    const yearMonth = req.query.yearMonth || dayOf(new Date()).slice(0, 7);
    if ((venueId && !mongoose.isValidObjectId(venueId)) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(yearMonth))
      return res.status(400).json({ success: false, message: "Choose a valid venue and month." });
    const start = new Date(`${yearMonth}-01T00:00:00Z`), end = new Date(start);
    end.setUTCMonth(end.getUTCMonth() + 1);
    const [bookings, venues, choices] = await Promise.all([
      EventCenterBooking.find({
        ...(venueId ? { eventCenter: venueId } : {}),
        status: { $in: ["ACTIVE", "CONFIRMED", "PENDING_REVIEW", "COMPLETED"] },
        "selectedDates.date": { $gte: start, $lt: end },
        $or: [{ paymentStatus: "COMPLETED" }, { paymentStatus: "PENDING", inventoryReserved: true }],
      }).populate("eventCenter", "venueName").populate("buyer", "firstName surname email").lean(),
      EventCenter.find(venueId ? { _id: venueId } : {
        $or: [
          { "availability.unavailableDates.date": { $gte: start, $lt: end } },
          { "availability.unavailableSlots.date": { $gte: start, $lt: end } },
        ]
      }).select("venueName availability").lean(),
      EventCenter.find({ archivedAt: null }).select("venueName").sort({ venueName: 1 }).lean(),
    ]);
    const events = [];
    for (const b of bookings) for (const [i, item] of (b.selectedDates || []).entries()) {
      const date = dayOf(item.date);
      if (!date.startsWith(yearMonth)) continue;
      const buyerName = [b.buyer?.firstName, b.buyer?.surname].filter(Boolean).join(" ").trim();
      const resolvedName = b.guestDetails?.fullName || buyerName || "Online booking";
      const resolvedEmail = b.guestDetails?.email || b.buyer?.email || "";
      events.push({
        id: `${b._id}-${i}`, bookingId: String(b._id), venueId: String(b.eventCenter?._id || b.eventCenter),
        venueName: b.eventCenter?.venueName || "Venue", title: resolvedName,
        clientName: b.guestDetails?.fullName || buyerName || "Guest", clientEmail: resolvedEmail, date,
        startTime: item.startTime || "00:00", endTime: item.endTime || "24:00",
        type: b.paymentStatus === "COMPLETED" && b.status !== "PENDING_REVIEW" ? "BOOKING_CONFIRMED" : "BOOKING_PENDING",
        bookingReference: b.ticketNumber || String(b._id)
      });
    }
    for (const v of venues) for (const field of ["unavailableDates", "unavailableSlots"]) {
      for (const [i, u] of (v.availability?.[field] || []).entries()) {
        if (u.type === "BOOKED" || u.holdId) continue;
        const date = dayOf(u.date || u);
        if (!date.startsWith(yearMonth)) continue;
        const manual = u.type === "MANUAL";
        events.push({
          id: `${v._id}-${field}-${i}`, venueId: String(v._id), venueName: v.venueName,
          title: manual ? `Manual: ${u.clientName || "Guest"}` : "Maintenance / Blackout",
          clientName: u.clientName || "", clientEmail: u.clientEmail || "", date,
          startTime: u.startTime || "00:00", endTime: u.endTime || "24:00",
          type: manual ? "BOOKING_CONFIRMED" : "MAINTENANCE_BLACKOUT",
          bookingReference: u.bookingId
        });
      }
    }
    return res.json({ success: true, data: { events, venues: choices.map(v => ({ id: String(v._id), name: v.venueName })) } });
  } catch (error) {
    console.error("[ADMIN VENUE CALENDAR]", error);
    return res.status(500).json({ success: false, message: "Could not load venue calendar." });
  }
};

const getManualVenueBookings = async (req, res) => {
  try {
    const { search = "", status = "", paymentStatus = "", venueId = "" } = req.query;
    const page = positiveInteger(req.query.page, 1);
    const limit = positiveInteger(req.query.limit, 20, 100);

    const venueFilter = venueId && mongoose.isValidObjectId(venueId)
      ? { _id: venueId }
      : {};
    const venues = await EventCenter.find(venueFilter)
      .select("venueName images location basePrice availability createdBy createdAt updatedAt")
      .populate("createdBy", "firstName surname email")
      .lean();

    const { getManualBookings } = require("../../services/manualBookingRead.service");
    const BookingOperations = require("../../models/client/bookingOperations.schema");

    const allManual = await getManualBookings(venues);
    const opsRecords = venues.length
      ? await BookingOperations.find({
          eventCenter: { $in: venues.map((v) => v._id) },
        })
          .populate("customerId", "firstName surname email")
          .lean()
      : [];

    const opsMap = new Map(
      opsRecords.map((op) => [`${String(op.eventCenter)}:${op.bookingId}`, op]),
    );
    const venueCreatorMap = new Map(
      venues.map((v) => [String(v._id), v.createdBy || null]),
    );

    let enriched = allManual.map((item) => {
      const key = `${String(item.eventCenter._id)}:${item.bookingId}`;
      const ops = opsMap.get(key);
      return {
        ...item,
        organiser: venueCreatorMap.get(String(item.eventCenter._id)) || null,
        linkedCustomer: ops?.customerId || null,
        claimPending: Boolean(
          !ops?.customerId &&
            ops?.claimExpiresAt &&
            new Date(ops.claimExpiresAt) > new Date(),
        ),
        paymentsCount: ops?.payments?.length || 0,
        refundsCount: ops?.refunds?.length || 0,
        eventPurpose: ops?.eventPurpose || "",
      };
    });

    if (status && ["ACTIVE", "COMPLETED", "CANCELLED"].includes(status)) {
      enriched = enriched.filter((b) => b.status === status);
    }
    if (
      paymentStatus &&
      ["COMPLETED", "PARTIALLY_PAID", "PENDING"].includes(paymentStatus)
    ) {
      enriched = enriched.filter((b) => b.paymentStatus === paymentStatus);
    }
    if (typeof search === "string" && search.trim()) {
      const q = search.trim().toLowerCase();
      enriched = enriched.filter(
        (b) =>
          (b.guestName || "").toLowerCase().includes(q) ||
          (b.guestEmail || "").toLowerCase().includes(q) ||
          (b.bookingId || "").toLowerCase().includes(q) ||
          (b.eventCenter?.venueName || "").toLowerCase().includes(q),
      );
    }

    enriched.sort(
      (a, b) =>
        new Date(b.updatedAt || b.createdAt || 0) -
        new Date(a.updatedAt || a.createdAt || 0),
    );

    const metrics = {
      total: allManual.length,
      active: allManual.filter((b) => b.status === "ACTIVE").length,
      completed: allManual.filter((b) => b.status === "COMPLETED").length,
      cancelled: allManual.filter((b) => b.status === "CANCELLED").length,
      linkedCustomers: opsRecords.filter((o) => Boolean(o.customerId)).length,
      checkedIn: allManual.filter((b) => b.checkIn?.isCheckedIn).length,
    };

    const total = enriched.length;
    const start = (page - 1) * limit;
    const items = enriched.slice(start, start + limit);

    return res.status(200).json({
      success: true,
      data: {
        bookings: items,
        metrics,
        pagination: {
          total,
          page,
          limit,
          pages: Math.max(1, Math.ceil(total / limit)),
        },
      },
    });
  } catch (error) {
    console.error("[ADMIN MANUAL VENUE BOOKINGS ERROR]", error);
    return res.status(500).json({
      success: false,
      message: "Could not load manual venue bookings",
    });
  }
};

module.exports = {
  getBookings,
  getBookingDetail,
  updateBookingStatus,
  getVenueCalendar,
  getManualVenueBookings,
};
