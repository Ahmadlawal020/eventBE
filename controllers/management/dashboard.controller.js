const mongoose = require("mongoose");
const User = require("../../models/client/user.schema");
const Event = require("../../models/client/event.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const EventBooking = require("../../models/client/eventBooking.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const Ticket = require("../../models/client/eventTicketType.schema");
const UserEventTicket = require("../../models/client/userEventTicket.schema");
const StaffInvitation = require("../../models/client/staffInvitation.schema");
const CoOrganiserInvitation = require("../../models/client/coOrganiserInvitation.schema");
const AdminAuditLog = require("../../models/management/adminAuditLog.schema");
const ListingReport = require("../../models/client/listingReport.schema");

const getAdminOverview = async (req, res) => {
  try {
    const now = new Date();
    const thirtyDaysAgo = new Date(now);
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    const sixtyDaysAgo = new Date(now);
    sixtyDaysAgo.setDate(sixtyDaysAgo.getDate() - 60);

    const workingLocation = req.query.location || req.headers["x-working-location"];
    let listingGeoFilter = {};
    if (workingLocation && req.managementStaff) {
      try {
        listingGeoFilter = await require("../../services/management/geography.service").recordFilter(
          req.managementStaff,
          workingLocation,
          "records.read",
        );
      } catch {
        listingGeoFilter = {};
      }
    }

    const activeVenueGeoFilter = { ...listingGeoFilter, archivedAt: null };

    const [
      totalUsers,
      activeUsers,
      organisers,
      staffUsers,
      events,
      eventCenters,
      listedEvents,
      listedEventCenters,
      actionRequiredEvents,
      actionRequiredEventCenters,
      eventBookings,
      venueBookings,
      soldEventTickets,
      ticketTypes,
      pendingStaffInvites,
      pendingCoOrganiserInvites,
      recentUsers,
      recentEvents,
      recentEventCenters,
      recentAuditLogs,
      eventRevenue,
      venueRevenue,
      // Deltas: this period vs previous period (last 30 days vs 30-60 days ago)
      newUsersThisPeriod,
      newUsersLastPeriod,
      newEventsThisPeriod,
      newEventsLastPeriod,
      newBookingsThisPeriod,
      newBookingsLastPeriod,
      newVenueBookingsThisPeriod,
      newVenueBookingsLastPeriod,
      // Revenue trend: daily revenue for last 30 days
      dailyEventRevenue,
      dailyVenueRevenue,
      openListingReports,
      criticalListingReports,
    ] = await Promise.all([
      User.countDocuments(),
      User.countDocuments({ isActive: true }),
      User.countDocuments({ roles: "organiser" }),
      User.countDocuments({ roles: "staff" }),
      Event.countDocuments(listingGeoFilter),
      EventCenter.countDocuments(activeVenueGeoFilter),
      Event.countDocuments({ ...listingGeoFilter, status: "LISTED" }),
      EventCenter.countDocuments({ ...activeVenueGeoFilter, status: "LISTED" }),
      Event.countDocuments({ ...listingGeoFilter, status: "ACTION_REQUIRED" }),
      EventCenter.countDocuments({ ...activeVenueGeoFilter, status: "ACTION_REQUIRED" }),
      EventBooking.countDocuments(),
      EventCenterBooking.countDocuments(),
      UserEventTicket.countDocuments(),
      Ticket.countDocuments(),
      StaffInvitation.countDocuments({ status: "PENDING" }),
      CoOrganiserInvitation.countDocuments({ status: "PENDING" }),
      User.find().select("firstName surname email roles isActive createdAt").sort({ createdAt: -1 }).limit(5).lean(),
      Event.find(listingGeoFilter).select("title status createdAt createdBy").populate("createdBy", "firstName surname email").sort({ createdAt: -1 }).limit(5).lean(),
      EventCenter.find(activeVenueGeoFilter).select("venueName status createdAt createdBy").populate("createdBy", "firstName surname email").sort({ createdAt: -1 }).limit(5).lean(),
      AdminAuditLog.find().populate("admin", "firstName surname email").sort({ createdAt: -1 }).limit(8).lean(),
      EventBooking.aggregate([
        {
          $match: {
            paymentStatus: "COMPLETED",
            status: { $ne: "CANCELLED" },
            paymentResolutionRequired: { $ne: true },
          },
        },
        { $group: { _id: "$currency", total: { $sum: "$totalAmount" }, count: { $sum: 1 } } },
      ]),
      EventCenterBooking.aggregate([
        {
          $match: {
            paymentStatus: "COMPLETED",
            status: { $in: ["ACTIVE", "CONFIRMED", "COMPLETED"] },
            paymentResolutionRequired: { $ne: true },
          },
        },
        { $group: { _id: "$totalPrice.currency", total: { $sum: "$totalPrice.amount" }, count: { $sum: 1 } } },
      ]),
      // Delta queries
      User.countDocuments({ createdAt: { $gte: thirtyDaysAgo } }),
      User.countDocuments({ createdAt: { $gte: sixtyDaysAgo, $lt: thirtyDaysAgo } }),
      Event.countDocuments({ createdAt: { $gte: thirtyDaysAgo } }),
      Event.countDocuments({ createdAt: { $gte: sixtyDaysAgo, $lt: thirtyDaysAgo } }),
      EventBooking.countDocuments({ createdAt: { $gte: thirtyDaysAgo } }),
      EventBooking.countDocuments({ createdAt: { $gte: sixtyDaysAgo, $lt: thirtyDaysAgo } }),
      EventCenterBooking.countDocuments({ createdAt: { $gte: thirtyDaysAgo } }),
      EventCenterBooking.countDocuments({ createdAt: { $gte: sixtyDaysAgo, $lt: thirtyDaysAgo } }),
      // Revenue trend (daily, last 30 days)
      EventBooking.aggregate([
        { $match: { paymentStatus: "COMPLETED", createdAt: { $gte: thirtyDaysAgo } } },
        { $group: {
          _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
          total: { $sum: "$totalAmount" },
          count: { $sum: 1 },
        }},
        { $sort: { _id: 1 } },
      ]),
      EventCenterBooking.aggregate([
        { $match: { paymentStatus: "COMPLETED", createdAt: { $gte: thirtyDaysAgo } } },
        { $group: {
          _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
          total: { $sum: "$totalPrice.amount" },
          count: { $sum: 1 },
        }},
        { $sort: { _id: 1 } },
      ]),
      ListingReport.countDocuments({
        ...listingGeoFilter,
        status: { $in: ["OPEN", "INVESTIGATING"] },
      }),
      ListingReport.countDocuments({
        ...listingGeoFilter,
        status: { $in: ["OPEN", "INVESTIGATING"] },
        severity: "CRITICAL",
      }),
    ]);

    const actionRequiredListings = actionRequiredEvents + actionRequiredEventCenters;
    const pendingInvites = pendingStaffInvites + pendingCoOrganiserInvites;

    // Calculate deltas
    const calcDelta = (current, previous) => {
      if (previous === 0) return current > 0 ? 100 : 0;
      return Math.round(((current - previous) / previous) * 100);
    };

    // Merge daily revenue into a single trend
    const trendMap = {};
    for (const entry of dailyEventRevenue) {
      trendMap[entry._id] = { date: entry._id, eventRevenue: entry.total, eventCount: entry.count, venueRevenue: 0, venueCount: 0 };
    }
    for (const entry of dailyVenueRevenue) {
      if (!trendMap[entry._id]) {
        trendMap[entry._id] = { date: entry._id, eventRevenue: 0, eventCount: 0, venueRevenue: entry.total, venueCount: entry.count };
      } else {
        trendMap[entry._id].venueRevenue = entry.total;
        trendMap[entry._id].venueCount = entry.count;
      }
    }
    const revenueTrend = Object.values(trendMap).sort((a, b) => a.date.localeCompare(b.date));

    res.status(200).json({
      success: true,
      data: {
        metrics: {
          totalUsers,
          activeUsers,
          organisers,
          staffUsers,
          events,
          eventCenters,
          listedEvents,
          listedEventCenters,
          actionRequiredEvents,
          actionRequiredEventCenters,
          pendingStaffInvites,
          pendingCoOrganiserInvites,
          listedListings: listedEvents + listedEventCenters,
          actionRequiredListings,
          eventBookings,
          venueBookings,
          soldEventTickets,
          ticketTypes,
          pendingInvites,
          openListingReports,
          criticalListingReports,
        },
        deltas: {
          users: { current: newUsersThisPeriod, previous: newUsersLastPeriod, delta: calcDelta(newUsersThisPeriod, newUsersLastPeriod) },
          events: { current: newEventsThisPeriod, previous: newEventsLastPeriod, delta: calcDelta(newEventsThisPeriod, newEventsLastPeriod) },
          eventBookings: { current: newBookingsThisPeriod, previous: newBookingsLastPeriod, delta: calcDelta(newBookingsThisPeriod, newBookingsLastPeriod) },
          venueBookings: { current: newVenueBookingsThisPeriod, previous: newVenueBookingsLastPeriod, delta: calcDelta(newVenueBookingsThisPeriod, newVenueBookingsLastPeriod) },
        },
        revenueTrend,
        revenue: {
          eventRevenue,
          venueRevenue,
        },
        recent: {
          users: recentUsers,
          events: recentEvents,
          eventCenters: recentEventCenters,
          auditLogs: recentAuditLogs,
        },
      },
    });
  } catch (error) {
    console.error("[ADMIN OVERVIEW ERROR]", error);
    res.status(500).json({ success: false, message: "Server error fetching admin overview" });
  }
};

const getAdminAnalytics = async (req, res) => {
  try {
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const [usersByRole, listingsByStatus, bookingsByPaymentStatus, topEvents, topVenues] = await Promise.all([
      User.aggregate([
        { $unwind: "$roles" },
        { $group: { _id: "$roles", count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      Promise.all([
        Event.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]),
        EventCenter.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]),
      ]),
      EventBooking.aggregate([{ $group: { _id: "$paymentStatus", count: { $sum: 1 } } }]),
      Event.find({ createdAt: { $gte: thirtyDaysAgo } })
        .select("title status performance createdAt")
        .sort({ "performance.views": -1 })
        .limit(8)
        .lean(),
      EventCenter.find({ createdAt: { $gte: thirtyDaysAgo } })
        .select("venueName status performance createdAt")
        .sort({ "performance.bookings": -1 })
        .limit(8)
        .lean(),
    ]);

    res.status(200).json({
      success: true,
      data: {
        usersByRole,
        listingsByStatus: {
          events: listingsByStatus[0],
          eventCenters: listingsByStatus[1],
        },
        bookingsByPaymentStatus,
        topEvents,
        topVenues,
      },
    });
  } catch (error) {
    console.error("[ADMIN ANALYTICS ERROR]", error);
    res.status(500).json({ success: false, message: "Server error fetching admin analytics" });
  }
};

const getAdminNotifications = async (req, res) => {
  try {
    const IdentityVerification = require("../../models/client/identityVerification.schema");
    const VenuePayout = require("../../models/client/venuePayout.schema");
    const EventRefund = require("../../models/client/eventRefund.schema");
    const EventCenterRefund = require("../../models/client/eventCenterRefund.schema");
    const TicketVoidReview = require("../../models/client/ticketVoidReview.schema");
    const OperationalAlert = require("../../models/client/operationalAlert.schema");
    const Conversation = require("../../models/client/conversation.schema");
    const geo = require("../../services/management/geography.service");

    const staff = req.managementStaff;
    const roles = (staff?.roles || req.user?.roles || []).map((r) => r.toLowerCase());
    const isSuper = roles.some((r) => ["admin", "super_admin", "superadmin"].includes(r));
    const isFinance = isSuper || roles.includes("finance_admin") || roles.includes("finance");
    const isMod = isSuper || roles.includes("moderator");
    const isScoped = !geo.isGlobal(staff) || Boolean(staff?.dataRestrictions?.length);

    let listingGeoFilter = {};
    if (isScoped) {
      try {
        listingGeoFilter = await geo.recordFilter(staff, undefined, "records.read");
      } catch {
        listingGeoFilter = { _id: null };
      }
    }

    const items = [];

    if (isMod || isScoped) {
      const [pendingEvents, pendingVenues, openReports, criticalReports] = await Promise.all([
        Event.countDocuments({
          ...listingGeoFilter,
          status: { $in: ["PENDING_REVIEW", "ACTION_REQUIRED"] },
        }),
        EventCenter.countDocuments({
          ...listingGeoFilter,
          status: { $in: ["PENDING_REVIEW", "ACTION_REQUIRED"] },
        }),
        ListingReport.countDocuments({
          ...listingGeoFilter,
          status: { $in: ["OPEN", "INVESTIGATING"] },
        }),
        ListingReport.countDocuments({
          ...listingGeoFilter,
          status: { $in: ["OPEN", "INVESTIGATING"] },
          severity: "CRITICAL",
        }),
      ]);
      const totalMod = pendingEvents + pendingVenues;
      if (totalMod > 0) {
        items.push({
          id: "moderation-queue",
          title: "Listings awaiting moderation",
          message: `${totalMod} listing${totalMod === 1 ? "" : "s"} need review (${pendingEvents} events, ${pendingVenues} venues).`,
          severity: "warning",
          href: "/content-moderation",
          count: totalMod,
        });
      }
      if (openReports > 0) {
        items.push({
          id: "listing-reports",
          title:
            criticalReports > 0
              ? "Critical safety reports pending"
              : "Listing reports awaiting review",
          message: `${openReports} open report${openReports === 1 ? "" : "s"}${criticalReports > 0 ? ` (${criticalReports} critical)` : ""} need moderation review.`,
          severity: criticalReports > 0 ? "critical" : "warning",
          href: "/incident-reports",
          count: openReports,
        });
      }
    }

    if (!isScoped) {
      const [
        pendingKyc,
        failedPayouts,
        overdueEventRefunds,
        overdueVenueRefunds,
        pendingVoidReviews,
        openAlerts,
        pendingReschedules,
        supportConvCount,
      ] = await Promise.all([
        isMod ? IdentityVerification.countDocuments({ status: "pending" }) : 0,
        isFinance
          ? VenuePayout.countDocuments({ status: { $in: ["FAILED", "NEEDS_ATTENTION"] } })
          : 0,
        isFinance
          ? EventRefund.countDocuments({
              $or: [{ status: "OVERDUE" }, { "supportRequest.status": "OPEN" }],
            })
          : 0,
        isFinance
          ? EventCenterRefund.countDocuments({
              $or: [{ status: "OVERDUE" }, { "supportRequest.status": "OPEN" }],
            })
          : 0,
        isFinance ? TicketVoidReview.countDocuments({ status: "PENDING" }) : 0,
        isFinance ? OperationalAlert.countDocuments({ resolvedAt: null }) : 0,
        EventCenterBooking.countDocuments({ "rescheduleRequest.status": "PENDING" }),
        Conversation.countDocuments({ contextType: "Support" }),
      ]);

      if (openAlerts > 0) {
        items.push({
          id: "operational-alerts",
          title: "Active payment & worker alerts",
          message: `${openAlerts} unresolved operational alert${openAlerts === 1 ? "" : "s"} require attention.`,
          severity: "critical",
          href: "/ledgers-reports/event-operations",
          count: openAlerts,
        });
      }
      if (failedPayouts > 0) {
        items.push({
          id: "failed-payouts",
          title: "Payouts needing intervention",
          message: `${failedPayouts} organiser payout${failedPayouts === 1 ? "" : "s"} failed or need manual resolution.`,
          severity: "critical",
          href: "/payouts",
          count: failedPayouts,
        });
      }
      if (overdueEventRefunds > 0) {
        items.push({
          id: "event-refund-cases",
          title: "Overdue or escalated event refunds",
          message: `${overdueEventRefunds} direct event refund case${overdueEventRefunds === 1 ? "" : "s"} need follow-up.`,
          severity: "warning",
          href: "/refunds-chargebacks",
          count: overdueEventRefunds,
        });
      }
      if (overdueVenueRefunds > 0) {
        items.push({
          id: "venue-refund-cases",
          title: "Overdue or escalated venue refunds",
          message: `${overdueVenueRefunds} venue refund case${overdueVenueRefunds === 1 ? "" : "s"} need follow-up.`,
          severity: "warning",
          href: "/event-center-refunds",
          count: overdueVenueRefunds,
        });
      }
      if (pendingVoidReviews > 0) {
        items.push({
          id: "void-reviews",
          title: "Paid-ticket void reviews",
          message: `${pendingVoidReviews} held ticket order${pendingVoidReviews === 1 ? "" : "s"} awaiting review.`,
          severity: "warning",
          href: "/ledgers-reports/event-operations",
          count: pendingVoidReviews,
        });
      }
      if (pendingKyc > 0) {
        items.push({
          id: "pending-kyc",
          title: "Pending KYC submissions",
          message: `${pendingKyc} identity verification request${pendingKyc === 1 ? "" : "s"} awaiting review.`,
          severity: "info",
          href: "/kyc",
          count: pendingKyc,
        });
      }
      if (pendingReschedules > 0) {
        items.push({
          id: "pending-reschedules",
          title: "Pending venue reschedules",
          message: `${pendingReschedules} venue reschedule request${pendingReschedules === 1 ? "" : "s"} awaiting decision.`,
          severity: "info",
          href: "/event-center-reschedules",
          count: pendingReschedules,
        });
      }
      if (supportConvCount > 0 && (roles.includes("support_admin") || roles.includes("support"))) {
        items.push({
          id: "support-threads",
          title: "Active support threads",
          message: `${supportConvCount} customer support conversation${supportConvCount === 1 ? "" : "s"} in desk.`,
          severity: "info",
          href: "/customer-support-ticket",
          count: supportConvCount,
        });
      }
    }

    res.status(200).json({
      success: true,
      data: { notifications: items },
    });
  } catch (error) {
    console.error("[ADMIN NOTIFICATIONS ERROR]", error);
    res.status(500).json({ success: false, message: "Server error fetching notifications" });
  }
};

module.exports = {
  getAdminOverview,
  getAdminAnalytics,
  getAdminNotifications,
};
