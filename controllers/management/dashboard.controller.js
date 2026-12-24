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
    const EventPayout = require("../../models/client/eventPayout.schema");
    const EventRefund = require("../../models/client/eventRefund.schema");
    const EventCenterRefund = require("../../models/client/eventCenterRefund.schema");
    const TicketVoidReview = require("../../models/client/ticketVoidReview.schema");
    const OperationalAlert = require("../../models/client/operationalAlert.schema");
    const Conversation = require("../../models/client/conversation.schema");
    const geo = require("../../services/management/geography.service");

    const staff = req.managementStaff;
    const roles = (staff?.roles || req.user?.roles || []).map((r) =>
      String(r).toLowerCase(),
    );
    const isSuper = roles.some((r) =>
      ["admin", "super_admin", "superadmin"].includes(r),
    );
    const isAuditor = roles.some((r) =>
      ["compliance_auditor", "auditor"].includes(r),
    );
    const isFinance =
      isSuper ||
      isAuditor ||
      roles.some((r) =>
        ["finance_admin", "finance_manager", "finance", "finance_ops"].includes(r),
      );
    const isMod = isSuper || isAuditor || roles.includes("moderator");
    const isOps =
      isSuper ||
      isAuditor ||
      roles.some((r) =>
        ["marketplace_ops", "operations_admin", "operations", "ops"].includes(r),
      );
    const isSupport =
      isSuper ||
      isAuditor ||
      roles.some((r) => ["support_admin", "support"].includes(r));

    const restrictions = Array.isArray(staff?.dataRestrictions)
      ? staff.dataRestrictions
      : [];
    const canViewFinance = isFinance && !restrictions.includes("financial_data");
    const canViewKyc = isMod && !restrictions.includes("identity_documents");
    const canViewEventRefunds =
      (isFinance || isSupport) && !restrictions.includes("financial_data");
    const canViewVenueRefunds =
      (isFinance || isOps || isSupport) &&
      !restrictions.includes("financial_data");
    const isScoped = !geo.isGlobal(staff);

    const workingLocation =
      req.query?.location || req.headers?.["x-working-location"];
    let listingGeoFilter = {};
    if (isScoped || workingLocation) {
      try {
        listingGeoFilter = await geo.recordFilter(
          staff,
          workingLocation,
          "records.read",
        );
      } catch {
        listingGeoFilter = isScoped ? { _id: null } : {};
      }
    }

    const withGeo = (filter) =>
      Object.keys(listingGeoFilter).length > 0
        ? { $and: [filter, listingGeoFilter] }
        : filter;

    const pendingModerationFilter = withGeo({
      archivedAt: null,
      $and: [
        {
          $or: [
            {
              status: {
                $in: ["LISTED", "ACTION_REQUIRED", "UNLISTED", "COMPLETED"],
              },
            },
            { "moderation.reviewedAt": { $exists: true } },
          ],
        },
        {
          $or: [
            { "moderation.status": "PENDING" },
            { "moderation.status": { $exists: false } },
            { "moderation.status": null },
          ],
        },
      ],
    });

    const pendingVerificationFilter = withGeo({
      archivedAt: null,
      "munasabaVerification.status": {
        $in: ["REQUESTED", "MEETING_SCHEDULED", "UNDER_REVIEW"],
      },
    });

    const items = [];

    if (isMod || isOps || isScoped) {
      const [pendingEvents, pendingVenues, pendingEventVerif, pendingVenueVerif] =
        await Promise.all([
          Event.countDocuments(pendingModerationFilter),
          EventCenter.countDocuments(pendingModerationFilter),
          Event.countDocuments(pendingVerificationFilter),
          EventCenter.countDocuments(pendingVerificationFilter),
        ]);

      const totalMod = pendingEvents + pendingVenues;
      if (totalMod > 0) {
        items.push({
          id: "moderation-queue",
          category: "moderation",
          title: "Listings awaiting moderation",
          message: `${totalMod} listing${totalMod === 1 ? "" : "s"} need review (${pendingEvents} events, ${pendingVenues} venues).`,
          severity: "warning",
          href: "/content-moderation",
          count: totalMod,
        });
      }

      const totalVerif = pendingEventVerif + pendingVenueVerif;
      if (totalVerif > 0) {
        items.push({
          id: "munasaba-verification",
          category: "moderation",
          title: "Munasaba Verified requests",
          message: `${totalVerif} verification request${totalVerif === 1 ? "" : "s"} in progress (${pendingEventVerif} events, ${pendingVenueVerif} venues).`,
          severity: "info",
          href: "/munasaba-verification",
          count: totalVerif,
        });
      }
    }

    if (isMod || isOps || isSupport || isScoped) {
      const [openReports, criticalReports] = await Promise.all([
        ListingReport.countDocuments(
          withGeo({ status: { $in: ["OPEN", "INVESTIGATING"] } }),
        ),
        ListingReport.countDocuments(
          withGeo({
            status: { $in: ["OPEN", "INVESTIGATING"] },
            severity: "CRITICAL",
          }),
        ),
      ]);
      if (openReports > 0) {
        items.push({
          id: "listing-reports",
          category: "moderation",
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
        failedVenuePayouts,
        failedEventPayouts,
        eventPaymentExceptions,
        venuePaymentExceptions,
        overdueEventRefunds,
        overdueVenueRefunds,
        pendingVoidReviews,
        openAlerts,
        pendingReschedules,
        unansweredSupport,
      ] = await Promise.all([
        canViewKyc ? IdentityVerification.countDocuments({ status: "pending" }) : 0,
        canViewFinance
          ? VenuePayout.countDocuments({
              status: { $in: ["FAILED", "NEEDS_ATTENTION"] },
            })
          : 0,
        canViewFinance
          ? EventPayout.countDocuments({
              status: { $in: ["FAILED", "NEEDS_ATTENTION"] },
            })
          : 0,
        canViewFinance
          ? EventBooking.countDocuments({ paymentResolutionRequired: true })
          : 0,
        canViewFinance
          ? EventCenterBooking.countDocuments({ paymentResolutionRequired: true })
          : 0,
        canViewEventRefunds
          ? EventRefund.countDocuments({
              $or: [
                { status: { $in: ["OVERDUE", "DISPUTED"] } },
                { "supportRequest.status": "OPEN" },
              ],
            })
          : 0,
        canViewVenueRefunds
          ? EventCenterRefund.countDocuments({
              $or: [
                { status: { $in: ["OVERDUE", "DISPUTED"] } },
                { "supportRequest.status": "OPEN" },
              ],
            })
          : 0,
        canViewFinance
          ? TicketVoidReview.countDocuments({ status: "PENDING" })
          : 0,
        canViewFinance
          ? OperationalAlert.countDocuments({
              deliveredAt: null,
              canary: { $ne: true },
            })
          : 0,
        isSuper || isAuditor || isOps || isSupport
          ? EventCenterBooking.countDocuments({
              "rescheduleRequest.status": "PENDING",
            })
          : 0,
        isSuper || isAuditor || isSupport
          ? Conversation.countDocuments({
              contextType: "Support",
              isReplied: false,
            })
          : 0,
      ]);

      const paymentExceptions = eventPaymentExceptions + venuePaymentExceptions;
      const failedPayouts = failedVenuePayouts + failedEventPayouts;

      if (openAlerts > 0) {
        items.push({
          id: "operational-alerts",
          category: "system",
          title: "Undelivered operational alerts",
          message: `${openAlerts} pending payment or worker alert${openAlerts === 1 ? "" : "s"} require webhook delivery review.`,
          severity: "critical",
          href: "/ledgers-reports/event-operations",
          count: openAlerts,
        });
      }
      if (paymentExceptions > 0) {
        items.push({
          id: "payment-exceptions",
          category: "finance",
          title: "Payment exceptions need review",
          message: `${paymentExceptions} payment exception${paymentExceptions === 1 ? "" : "s"} (${eventPaymentExceptions} events, ${venuePaymentExceptions} venues) require finance resolution.`,
          severity: "critical",
          href: "/ledgers-reports/exceptions",
          count: paymentExceptions,
        });
      }
      if (failedPayouts > 0) {
        items.push({
          id: "failed-payouts",
          category: "finance",
          title: "Payouts needing intervention",
          message: `${failedPayouts} organiser payout${failedPayouts === 1 ? "" : "s"} (${failedEventPayouts} events, ${failedVenuePayouts} venues) failed or need manual resolution.`,
          severity: "critical",
          href: "/payouts",
          count: failedPayouts,
        });
      }
      if (overdueEventRefunds > 0) {
        items.push({
          id: "event-refund-cases",
          category: "finance",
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
          category: "finance",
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
          category: "finance",
          title: "Paid-ticket void reviews",
          message: `${pendingVoidReviews} held ticket order${pendingVoidReviews === 1 ? "" : "s"} awaiting review.`,
          severity: "warning",
          href: "/ledgers-reports/event-operations",
          count: pendingVoidReviews,
        });
      }
      if (unansweredSupport > 0) {
        items.push({
          id: "support-threads",
          category: "support",
          title: "Support tickets awaiting reply",
          message: `${unansweredSupport} customer support ticket${unansweredSupport === 1 ? "" : "s"} waiting for a response.`,
          severity: "warning",
          href: "/customer-support-ticket",
          count: unansweredSupport,
        });
      }
      if (pendingKyc > 0) {
        items.push({
          id: "pending-kyc",
          category: "moderation",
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
          category: "operations",
          title: "Pending venue reschedules",
          message: `${pendingReschedules} venue reschedule request${pendingReschedules === 1 ? "" : "s"} awaiting decision.`,
          severity: "info",
          href: "/event-center-reschedules",
          count: pendingReschedules,
        });
      }
    }

    const severityRank = { critical: 0, warning: 1, info: 2 };
    items.sort(
      (a, b) =>
        (severityRank[a.severity] ?? 3) - (severityRank[b.severity] ?? 3) ||
        (b.count || 0) - (a.count || 0),
    );

    res.status(200).json({
      success: true,
      data: {
        notifications: items,
        summary: {
          totalQueues: items.length,
          totalItems: items.reduce((sum, item) => sum + (item.count || 0), 0),
          critical: items.filter((item) => item.severity === "critical").length,
          warning: items.filter((item) => item.severity === "warning").length,
          info: items.filter((item) => item.severity === "info").length,
        },
        generatedAt: new Date().toISOString(),
      },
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
