const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const VenueRescheduleCheckout = require("../../models/client/venueRescheduleCheckout.schema");
const BookingHistory = require("../../models/client/bookingHistory.schema");
const BookingOperations = require("../../models/client/bookingOperations.schema");
const { paymentSummary } = require("../../services/bookingOperations.service");
const User = require("../../models/client/user.schema");
const EventCenter = require("../../models/client/eventCenter.schema");

const escapeRegex = (value = "") =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const positiveInt = (value, fallback, max) => {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return max ? Math.min(n, max) : n;
};

const getReschedules = async (req, res) => {
  try {
    const tab = ["requests", "checkouts", "adjustments", "history"].includes(req.query.tab)
      ? req.query.tab
      : "requests";
    const status = typeof req.query.status === "string" ? req.query.status.trim() : "";
    const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100) : "";
    const page = positiveInt(req.query.page, 1);
    const limit = positiveInt(req.query.limit, 20, 100);
    const skip = (page - 1) * limit;

    const expr = search ? new RegExp(escapeRegex(search), "i") : null;
    const [peopleIds, venueIds] = expr
      ? await Promise.all([
          User.find({
            $or: [{ firstName: expr }, { surname: expr }, { email: expr }],
          })
            .select("_id")
            .limit(200)
            .lean()
            .then((rows) => rows.map((r) => r._id)),
          EventCenter.find({ venueName: expr })
            .select("_id")
            .limit(200)
            .lean()
            .then((rows) => rows.map((r) => r._id)),
        ])
      : [[], []];

    const [
      pendingRequests,
      totalRequests,
      activeCheckouts,
      paymentAttention,
      completedReschedules,
      manualAdjustmentsPending,
    ] = await Promise.all([
      EventCenterBooking.countDocuments({ "rescheduleRequest.status": "PENDING" }),
      EventCenterBooking.countDocuments({ "rescheduleRequest.status": { $exists: true, $ne: null } }),
      VenueRescheduleCheckout.countDocuments({ status: "ACTIVE" }),
      VenueRescheduleCheckout.countDocuments({
        $or: [
          { paymentResolutionRequired: true },
          { paymentStatus: "FAILED_REFUND" },
          { "refund.state": "NEEDS_ATTENTION" },
        ],
      }),
      BookingHistory.countDocuments({ action: "RESCHEDULED", bookingType: "PLATFORM" }),
      BookingOperations.countDocuments({
        rescheduleAdjustment: true,
        bookingId: { $not: /^manual-/ },
        "refunds.status": { $in: ["APPROVED", "SENT"] },
      }),
    ]);

    const metrics = {
      pendingRequests,
      totalRequests,
      activeCheckouts,
      paymentAttention,
      completedReschedules,
      manualAdjustmentsPending,
    };

    if (tab === "requests") {
      const filter = { "rescheduleRequest.status": { $exists: true, $ne: null } };
      if (["PENDING", "ACCEPTED", "DECLINED", "WITHDRAWN", "CANCELLED"].includes(status)) {
        filter["rescheduleRequest.status"] = status;
      }
      if (expr) {
        filter.$or = [
          { ticketNumber: expr },
          { paymentReference: expr },
          { "guestDetails.fullName": expr },
          { "guestDetails.email": expr },
          { "rescheduleRequest.reason": expr },
          { buyer: { $in: peopleIds } },
          { organiser: { $in: peopleIds } },
          { eventCenter: { $in: venueIds } },
        ];
      }
      const [items, total] = await Promise.all([
        EventCenterBooking.find(filter)
          .select(
            "ticketNumber paymentReference status paymentStatus bookingMode bookingUnit duration selectedDates totalPrice rescheduledPrice rescheduleCount rescheduleRequest buyer guestDetails organiser eventCenter createdAt updatedAt",
          )
          .populate("buyer", "firstName surname email")
          .populate("organiser", "firstName surname email")
          .populate("eventCenter", "venueName")
          .populate("rescheduleRequest.resolvedBy", "firstName surname email")
          .sort({ "rescheduleRequest.requestedAt": -1, updatedAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        EventCenterBooking.countDocuments(filter),
      ]);
      return res.json({
        success: true,
        data: {
          tab,
          items,
          metrics,
          pagination: { total, page, limit, pages: Math.ceil(total / limit) },
        },
      });
    }

    if (tab === "checkouts") {
      const filter = {};
      if (["ACTIVE", "COMPLETED", "CANCELLED"].includes(status)) {
        filter.status = status;
      } else if (status === "NEEDS_ATTENTION") {
        filter.$or = [
          { paymentResolutionRequired: true },
          { paymentStatus: "FAILED_REFUND" },
          { "refund.state": "NEEDS_ATTENTION" },
        ];
      }
      if (expr) {
        const searchOr = [
          { paymentReference: expr },
          { reason: expr },
          { "guestDetails.email": expr },
          { buyer: { $in: peopleIds } },
          { organiser: { $in: peopleIds } },
          { eventCenter: { $in: venueIds } },
        ];
        if (filter.$or) {
          filter.$and = [{ $or: filter.$or }, { $or: searchOr }];
          delete filter.$or;
        } else {
          filter.$or = searchOr;
        }
      }
      const [items, total] = await Promise.all([
        VenueRescheduleCheckout.find(filter)
          .populate("buyer", "firstName surname email")
          .populate("eventCenter", "venueName")
          .populate("booking", "ticketNumber status paymentStatus selectedDates totalPrice rescheduledPrice bookingUnit duration")
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        VenueRescheduleCheckout.countDocuments(filter),
      ]);
      return res.json({
        success: true,
        data: {
          tab,
          items,
          metrics,
          pagination: { total, page, limit, pages: Math.ceil(total / limit) },
        },
      });
    }

    if (tab === "adjustments") {
      // Strictly platform-bought venue bookings only — never expose organiser manual-* bookings or privateNotes.
      const opsRecords = await BookingOperations.find({
        rescheduleAdjustment: true,
        bookingId: { $not: /^manual-/ },
      })
        .select("-privateNotes")
        .populate("eventCenter", "venueName")
        .populate("customerId", "firstName surname email")
        .sort({ updatedAt: -1 })
        .lean();

      const validIds = opsRecords
        .map((r) => r.bookingId)
        .filter((bid) => require("mongoose").isValidObjectId(bid));
      const platformBookings = validIds.length
        ? await EventCenterBooking.find({ _id: { $in: validIds } })
            .select("ticketNumber status paymentStatus selectedDates bookingUnit totalPrice rescheduledPrice buyer guestDetails organiser eventCenter depositAmount platformFeeAmount subtotalPrice")
            .populate("buyer", "firstName surname email")
            .populate("organiser", "firstName surname email")
            .lean()
        : [];
      const bookingMap = new Map(platformBookings.map((b) => [String(b._id), b]));

      let rows = opsRecords
        .map((record) => {
          const booking = bookingMap.get(String(record.bookingId));
          if (!booking) return null;
          const summary = paymentSummary(booking, record);
          const buyerName = [booking.buyer?.firstName, booking.buyer?.surname]
            .filter(Boolean)
            .join(" ")
            .trim();
          return {
            _id: record._id,
            bookingId: String(booking._id),
            ticketNumber: booking.ticketNumber || String(booking._id),
            bookingStatus: booking.status,
            eventCenter: record.eventCenter || null,
            buyer: booking.buyer || record.customerId || null,
            organiser: booking.organiser || null,
            guestName: booking.guestDetails?.fullName || buyerName || "Guest",
            guestEmail: booking.guestDetails?.email || booking.buyer?.email || "",
            summary: {
              currency: summary.currency,
              totalMinor: summary.totalMinor,
              paidMinor: summary.paidMinor,
              balanceMinor: summary.balanceMinor,
              refundDueMinor: summary.refundDueMinor,
            },
            refundAccount: record.refundAccount
              ? {
                  accountName: record.refundAccount.accountName || "",
                  accountNumber: record.refundAccount.accountNumber || "",
                  bankCode: record.refundAccount.bankCode || "",
                  bankName: record.refundAccount.bankName || "",
                }
              : null,
            refunds: (record.refunds || []).map((f) => ({
              id: f.id,
              amountMinor: f.amountMinor,
              reason: f.reason || "",
              status: f.status,
              sentAt: f.sentAt || null,
              confirmedAt: f.confirmedAt || null,
              hasReceipt: Boolean(f.receipt?.uploadedAt),
              settlementMethod: f.settlement?.method || null,
            })),
            paymentsCount: (record.payments || []).filter((p) =>
              ["PAYMENT", "REFUND"].includes(p.kind),
            ).length,
            updatedAt: record.updatedAt || null,
          };
        })
        .filter(Boolean);

      if (expr) {
        rows = rows.filter((r) =>
          [
            r.ticketNumber,
            r.bookingId,
            r.guestName,
            r.guestEmail,
            r.eventCenter?.venueName,
            r.organiser?.email,
            r.buyer?.email,
          ].some((value) => value && expr.test(String(value))),
        );
      }

      const total = rows.length;
      const items = rows.slice(skip, skip + limit);
      return res.json({
        success: true,
        data: {
          tab,
          items,
          metrics,
          pagination: { total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) },
        },
      });
    }

    // tab === "history" — exclude organiser manual/off-platform bookings
    const filter = { action: "RESCHEDULED", bookingType: "PLATFORM" };
    if (expr) {
      filter.$or = [
        { bookingId: expr },
        { guestName: expr },
        { "guestDetails.email": expr },
        { reason: expr },
        { performedBy: { $in: peopleIds } },
        { eventCenter: { $in: venueIds } },
      ];
    }
    const [items, total] = await Promise.all([
      BookingHistory.find(filter)
        .populate("eventCenter", "venueName")
        .populate("performedBy", "firstName surname email")
        .populate("ticket", "ticketNumber status paymentStatus")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      BookingHistory.countDocuments(filter),
    ]);
    return res.json({
      success: true,
      data: {
        tab,
        items,
        metrics,
        pagination: { total, page, limit, pages: Math.ceil(total / limit) },
      },
    });
  } catch (error) {
    console.error("[ADMIN GET VENUE RESCHEDULES ERROR]", error);
    return res.status(500).json({
      success: false,
      message: "Could not load event center reschedules.",
    });
  }
};

const forceDeclineReschedule = async (req, res) => {
  try {
    const mongoose = require("mongoose");
    const { bookingId } = req.params;
    if (!mongoose.isValidObjectId(bookingId)) {
      return res.status(400).json({ success: false, message: "Invalid booking ID." });
    }
    const reason =
      typeof req.body?.reason === "string" && req.body.reason.trim()
        ? req.body.reason.trim().slice(0, 1000)
        : "Declined by platform administrator";
    const booking = await EventCenterBooking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found." });
    }
    if (booking.rescheduleRequest?.status !== "PENDING") {
      return res.status(409).json({
        success: false,
        message: "This booking does not have a pending reschedule request.",
      });
    }
    const previousValue = await mongoose.connection.transaction(async (session) => {
      const current = await EventCenterBooking.findById(bookingId).session(session);
      if (!current) {
        throw Object.assign(new Error("Booking not found."), { statusCode: 404 });
      }
      if (current.rescheduleRequest?.status !== "PENDING") {
        throw Object.assign(
          new Error("This booking does not have a pending reschedule request."),
          { statusCode: 409 },
        );
      }
      const prev = {
        status: current.rescheduleRequest.status,
        requestedAt: current.rescheduleRequest.requestedAt,
        requestId: current.rescheduleRequest.id || null,
      };
      current.rescheduleRequest.status = "DECLINED";
      current.rescheduleRequest.resolvedAt = new Date();
      current.rescheduleRequest.resolutionReason = reason;
      current.rescheduleRequest.resolutionCode = "ORGANISER_DECLINED";
      await current.save({ session });

      const BookingHistory = require("../../models/client/bookingHistory.schema");
      await BookingHistory.create(
        [
          {
            eventCenter: current.eventCenter,
            ticket: current._id,
            bookingId: String(current._id),
            bookingType: "PLATFORM",
            bookingUnit: current.bookingUnit,
            action: "RESCHEDULE_DECLINED",
            performedBy: null,
            actorRole: "ADMIN",
            actorSnapshot: {
              name: "Platform Support",
              email: req.user?.email || "support@munasaba.internal",
              role: "ADMIN",
            },
            dates: current.selectedDates,
            totalPrice: current.totalPrice,
            guestName: current.guestDetails?.fullName,
            reason,
          },
        ],
        { session },
      );

      const { recordVenueActivity } = require("../../services/recordAudit.service");
      await recordVenueActivity({
        eventCenter: current.eventCenter,
        organiser: current.organiser,
        action: "RESCHEDULE_DECLINED",
        actorId: null,
        actorRole: "ADMIN",
        summary: `Platform support declined pending reschedule request (${reason}).`,
        bookingId: String(current._id),
        guestName: current.guestDetails?.fullName || "",
        reason,
        req,
        session,
      });

      const venueDoc = await EventCenter.findById(current.eventCenter)
        .select("venueName coOrganisers")
        .session(session)
        .lean();
      const venueLabel = venueDoc?.venueName || "the event center";
      const notices = [
        {
          key: `admin-reschedule-declined:${prev.requestId || current._id}:buyer`,
          recipient: current.buyer,
          type: "SYSTEM",
          title: "Date change request declined",
          message: `Your reschedule request for ${venueLabel} was declined by platform support: ${reason}. Your original booking dates remain unchanged.`,
          data: {
            screen: "TicketDetails",
            ticketId: String(current._id),
            bookingId: String(current._id),
          },
        },
      ];
      const hostRecipients = [
        ...new Set(
          [current.organiser, ...(venueDoc?.coOrganisers || [])]
            .filter(Boolean)
            .map(String),
        ),
      ].filter((r) => r !== String(current.buyer));
      for (const recipient of hostRecipients) {
        notices.push({
          key: `admin-reschedule-declined:${prev.requestId || current._id}:${recipient}`,
          recipient,
          type: "SYSTEM",
          targetRole: "organiser",
          title: "Pending reschedule declined by support",
          message: `Platform support declined the pending reschedule request for ${venueLabel}: ${reason}.`,
          data: {
            screen: "VenueBookingOperations",
            bookingId: String(current._id),
            ticketId: String(current._id),
            venueId: String(current.eventCenter),
            targetRole: "organiser",
          },
        });
      }
      await require("../../services/eventCenterRefundNotifications.service").queueNotices(
        notices,
        session,
      );
      return prev;
    });

    await require("../../services/management/adminAudit.service").recordAdminAction({
      req,
      action: "VENUE_RESCHEDULE_FORCE_DECLINED",
      targetType: "EventCenterBooking",
      targetId: booking._id,
      previousValue,
      newValue: { status: "DECLINED", resolutionReason: reason, resolutionCode: "ORGANISER_DECLINED" },
      metadata: { eventCenter: booking.eventCenter, requestId: previousValue.requestId },
    });

    return res.json({
      success: true,
      message: "Pending reschedule request declined and parties notified.",
      data: { bookingId: booking._id, status: "DECLINED" },
    });
  } catch (error) {
    if (error?.statusCode === 404 || error?.statusCode === 409) {
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }
    console.error("[ADMIN FORCE DECLINE RESCHEDULE ERROR]", error);
    return res.status(500).json({
      success: false,
      message: "Could not decline reschedule request.",
    });
  }
};

module.exports = { getReschedules, forceDeclineReschedule };
