const Event = require("../../models/client/event.schema");
const Ticket = require("../../models/client/eventTicketType.schema");
const UserEventTicket = require("../../models/client/userEventTicket.schema");
const EventBooking = require("../../models/client/eventBooking.schema");
const EventRefund = require("../../models/client/eventRefund.schema");
const EventActivity = require("../../models/client/eventActivity.schema");
const OrganiserExpense = require("../../models/client/organiserExpense.schema");
const User = require("../../models/client/user.schema");
const CoOrganiserInvitation = require("../../models/client/coOrganiserInvitation.schema");
const StaffInvitation = require("../../models/client/staffInvitation.schema");
const { formatCsvRow, formatDateForCsv } = require("../../services/csvExport.service");
const { eventMoneyBreakdown } = require("../../services/eventMoney.service");
const { occurrenceFilter } = require("../../services/eventOccurrence.service");
const mongoose = require("mongoose");

const extractAvatar = (user) => {
  if (!user) return null;
  if (typeof user.profilePicture === "string" && user.profilePicture) return user.profilePicture;
  if (user.profilePicture?.url) return user.profilePicture.url;
  if (typeof user.profileImage === "string" && user.profileImage) return user.profileImage;
  if (user.profileImage?.url) return user.profileImage.url;
  return null;
};

const expiredTicketCondition = (now) => ({
  $or: [
    { $eq: ["$status", "EXPIRED"] },
    {
      $and: [
        { $eq: ["$status", "UNREDEEMED"] },
        {
          $lt: [
            { $ifNull: ["$validSchedule.to", "$eventSnapshot.schedule.endDate"] },
            now,
          ],
        },
      ],
    },
  ],
});


/**
 * @desc    Get aggregate ticket statistics for an organiser across all their events
 * @route   GET /api/organiser/ticket-stats
 * @access  Private (Organiser only)
 */
const getOrganiserTicketStats = async (req, res) => {
  const organiserId = req.user.id;

  try {
    // 1. Find all events managed by this organiser (Created or Co-organised, NOT where user is staff)
    const eventsRaw = await Event.find({
      $or: [
        { createdBy: organiserId },
        { coOrganisers: organiserId },
      ],
      staff: { $ne: organiserId },
    })
      .select("_id title status schedule location performance images createdBy")
      .sort({ "schedule.from": -1 })
      .lean();

    // Fetch accepted invitations for co-organiser and staff to check permissions
    const [coOrganiserInvites, staffInvites] = await Promise.all([
      CoOrganiserInvitation.find({ coOrganiser: organiserId, status: "ACCEPTED" }).lean(),
      StaffInvitation.find({ staff: organiserId, status: "ACCEPTED" }).lean(),
    ]);

    const permissionsMap = {};
    coOrganiserInvites.forEach(invite => {
      if (invite.listings) {
        invite.listings.forEach(item => {
          if (item.listingType === "Event" && item.listingId && eventsRaw.some(event => String(event._id) === String(item.listingId) && String(event.createdBy) === String(invite.host))) {
            permissionsMap[item.listingId.toString()] = [...(permissionsMap[item.listingId.toString()] || []), ...(invite.permissions || [])];
          }
        });
      }
    });
    staffInvites.forEach(invite => {
      if (invite.listings) {
        invite.listings.forEach(item => {
          if (item.listingType === "Event" && item.listingId && eventsRaw.some(event => String(event._id) === String(item.listingId) && String(event.createdBy) === String(invite.organiser))) {
            permissionsMap[item.listingId.toString()] = [...(permissionsMap[item.listingId.toString()] || []), ...(invite.permissions || [])];
          }
        });
      }
    });

    const events = eventsRaw.map(event => {
      const isOwner = event.createdBy && event.createdBy.toString() === organiserId.toString();
      const userPerms = permissionsMap[event._id.toString()] || [];
      const hasFinancePerm = isOwner || userPerms.includes("VIEW_FINANCES") || userPerms.includes("ALL_ACCESS");

      return {
        ...event,
        canManageRefunds: String(event.createdBy) === String(organiserId),
        hasFinancePerm
      };
    });

    const eventIds = events.map((e) => e._id);
    const financeEventIds = events.filter(e => e.hasFinancePerm).map(e => e._id);

    if (eventIds.length === 0) {
      return res.status(200).json({
        success: true,
        data: {
          aggregate: {
            totalCapacity: 0,
            totalTickets: 0,
            totalSold: 0,
            remainingTickets: 0,
            totalRedeemed: 0,
            turnOutRate: "0%",
            totalExpired: 0,
            totalRefunded: 0,
            failedTickets: 0,
            grossRevenue: 0,
            netRevenue: 0,
            avgTicketPrice: 0,
            salesVelocity: { last24h: 0, last7d: 0, last30d: 0 },
            hasGlobalFinancePerm: false,
            pendingCancellationRefunds: [],
            pendingCancellationRefundCount: 0,
          },
          distribution: [],
          hourlyCheckIns: [],
          events: [],
        },
      });
    }

    // 2. Aggregate Inventory, Gross Revenue, and Net Revenue
    const inventoryStats = await Ticket.aggregate([
      { $match: { eventId: { $in: eventIds } } },
      { $group: { _id: "$eventId", totalQuantity: { $sum: "$totalQuantity" }, soldQuantity: { $sum: "$soldQuantity" } } },
    ]);

    const revenueByEvent = await require("../../services/eventRevenue.service").getEventRevenue(financeEventIds);
    const inventoryMap = {};
    let aggTotalCapacity = 0;
    let aggTotalSold = 0;
    let aggGrossRevenueCents = 0;
    let aggNetRevenueCents = 0;
    let paidQuantity = 0;

    inventoryStats.forEach((stat) => {
      const revenue = revenueByEvent.get(String(stat._id));
      stat.grossRevenueCents = revenue?.grossRevenueCents || 0;
      stat.netRevenueCents = revenue?.netRevenueCents || 0;
      inventoryMap[stat._id.toString()] = stat;
      
      const eventWithPerm = events.find(e => e._id.toString() === stat._id.toString());
      const hasFinance = eventWithPerm ? eventWithPerm.hasFinancePerm : false;

      aggTotalCapacity += stat.totalQuantity;
      aggTotalSold += stat.soldQuantity;
      
      if (hasFinance) {
        paidQuantity += revenue?.paidQuantity || 0;
        aggGrossRevenueCents += stat.grossRevenueCents;
        aggNetRevenueCents += stat.netRevenueCents;
      } else {
        stat.grossRevenueCents = 0;
        stat.netRevenueCents = 0;
      }
    });

    // 3. Aggregate Redemption, Refunds, Expirations
    const now = new Date();
    const ticketStats = await UserEventTicket.aggregate([
      { $match: { eventId: { $in: eventIds } } },
      {
        $group: {
          _id: "$eventId",
          redeemed: { $sum: { $cond: [{ $eq: ["$status", "REDEEMED"] }, 1, 0] } },
          cancelled: { $sum: { $cond: [{ $eq: ["$status", "CANCELLED"] }, 1, 0] } },
          expired: {
            $sum: {
              $cond: [expiredTicketCondition(now), 1, 0],
            },
          },
        },
      },
    ]);

    const ticketStatusMap = {};
    let aggRedeemed = 0;
    let aggCancelled = 0;
    let aggExpired = 0;

    ticketStats.forEach((stat) => {
      ticketStatusMap[stat._id.toString()] = stat;
      aggRedeemed += stat.redeemed;
      aggCancelled += stat.cancelled;
      aggExpired += stat.expired;
    });

    // 4. Ticket Distribution by Tier (Name)
    const distribution = await Ticket.aggregate([
      { $match: { eventId: { $in: financeEventIds } } },
      {
        $group: {
          _id: "$name",
          sold: { $sum: "$soldQuantity" },
          total: { $sum: "$totalQuantity" },
        },
      },
      { $sort: { sold: -1 } },
      {
        $project: {
          tier: "$_id",
          sold: 1,
          total: 1,
          _id: 0,
        },
      },
    ]);

    // 5. Hourly Check-in Breakdown (Last 24 Hours)
    const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const hourlyCheckIns = await UserEventTicket.aggregate([
      {
        $match: {
          eventId: { $in: eventIds },
          status: "REDEEMED",
          redeemedAt: { $gte: twentyFourHoursAgo },
        },
      },
      {
        $group: {
          _id: { $hour: "$redeemedAt" },
          count: { $sum: 1 },
        },
      },
      { $sort: { _id: 1 } },
      {
        $project: {
          hour: "$_id",
          count: 1,
          _id: 0,
        },
      },
    ]);

    // 6. Booking Failures
    const bookingStats = await EventBooking.aggregate([
      { $match: { eventId: { $in: eventIds }, paymentStatus: "FAILED" } },
      { $group: { _id: null, count: { $sum: 1 } } },
    ]);
    const failedTickets = bookingStats[0]?.count || 0;

    // 7. Sales Velocity
    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const last7Days = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const last30Days = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    const velocityStats = await UserEventTicket.aggregate([
      {
        $match: {
          eventId: { $in: eventIds },
          status: { $ne: "CANCELLED" },
          createdAt: { $gte: last30Days },
        },
      },
      {
        $group: {
          _id: null,
          last24h: { $sum: { $cond: [{ $gte: ["$createdAt", yesterday] }, 1, 0] } },
          last7d: { $sum: { $cond: [{ $gte: ["$createdAt", last7Days] }, 1, 0] } },
          last30d: { $sum: 1 },
        },
      },
    ]);
    const salesVelocity = velocityStats[0] || { last24h: 0, last7d: 0, last30d: 0 };
    delete salesVelocity._id;

    // 7b. Pending Ticket Cancellation Refunds (for events owned by this organiser)
    const ownerEventIds = events.filter((e) => e.canManageRefunds).map((e) => e._id);
    let pendingCancellationRefunds = [];
    let pendingCancellationRefundCount = 0;
    const pendingRefundCountByEvent = new Map();

    if (ownerEventIds.length > 0) {
      const organiserMatchId = mongoose.Types.ObjectId.isValid(organiserId)
        ? new mongoose.Types.ObjectId(organiserId)
        : organiserId;
      const openRefundFilter = {
        eventId: { $in: ownerEventIds },
        organiser: organiserMatchId,
        status: { $ne: "CONFIRMED_BY_BUYER" },
      };

      const [totalOpenCount, perEventCounts, rawPendingRefunds] = await Promise.all([
        EventRefund.countDocuments(openRefundFilter),
        EventRefund.aggregate([
          { $match: openRefundFilter },
          { $group: { _id: "$eventId", count: { $sum: 1 } } },
        ]),
        EventRefund.find(openRefundFilter)
          .select("+bankDetails.accountNumber +bankDetails.bankCode")
          .populate("buyer", "firstName surname email profilePicture profileImage")
          .populate("eventId", "title schedule images status")
          .populate("ticketId", "ticketName ticketNumber ticketTypeId owner saleChannel walkInBuyer")
          .sort({ dueAt: 1, createdAt: -1 })
          .limit(100)
          .lean(),
      ]);

      pendingCancellationRefundCount = totalOpenCount;
      for (const row of perEventCounts) {
        pendingRefundCountByEvent.set(String(row._id), row.count || 0);
      }

      pendingCancellationRefunds = rawPendingRefunds.map((r) => {
        const hasBankDetails = Boolean(
          r.bankDetails?.accountName &&
            r.bankDetails?.accountNumber &&
            r.bankDetails?.bankCode,
        );
        const hasPreparedSettlement = Boolean(
          r.settlement?.id && r.settlement?.bankDetailsVersion === r.bankDetailsVersion,
        );
        const hasUploadedReceipt = Boolean(
          r.receipt?.uploadedAt &&
            r.receipt?.settlementId &&
            r.receipt?.settlementId === r.settlement?.id,
        );
        const guestName = r.buyer
          ? `${r.buyer.firstName || ""} ${r.buyer.surname || ""}`.trim() || "Ticket Holder"
          : "Ticket Holder";
        const eventDoc = r.eventId && typeof r.eventId === "object" ? r.eventId : null;
        const ticketDoc = r.ticketId && typeof r.ticketId === "object" ? r.ticketId : null;

        return {
          refundId: String(r._id),
          eventId: String(eventDoc?._id || r.eventId),
          eventTitle: eventDoc?.title || "Event",
          eventDate: eventDoc?.schedule?.from || null,
          eventEndDate: eventDoc?.schedule?.to || null,
          eventImage: eventDoc?.images?.[0]?.url || "",
          eventStatus: eventDoc?.status || "",
          bookingId: String(r.bookingId || ""),
          ticketId: String(ticketDoc?._id || r.ticketId || ""),
          ticketTypeId: ticketDoc?.ticketTypeId ? String(ticketDoc.ticketTypeId) : null,
          ticketName: ticketDoc?.ticketName || "",
          ticketNumber: ticketDoc?.ticketNumber || "",
          holderId: ticketDoc ? String(ticketDoc.owner || ticketDoc._id) : String(r.buyer?._id || r.buyer || ""),
          guestName,
          guestEmail: r.buyer?.email || "",
          guestImage: extractAvatar(r.buyer),
          saleChannel: ticketDoc?.saleChannel || "ONLINE",
          amountMinor: r.amountMinor || 0,
          currency: r.currency || "NGN",
          status: r.status,
          hasBankDetails,
          hasPreparedSettlement,
          hasUploadedReceipt,
          refundAccount: hasBankDetails
            ? {
                accountName: r.bankDetails.accountName || "",
                accountNumber: r.bankDetails.accountNumber || "",
                bankCode: r.bankDetails.bankCode || "",
                bankName: r.bankDetails.bankName || "",
              }
            : null,
          markedPaidAt: r.markedPaidAt || null,
          dueAt: r.dueAt || null,
          confirmationDueAt: r.confirmationDueAt || null,
          disputeReason: r.disputeReason || null,
          updatedAt: r.updatedAt || r.createdAt || null,
        };
      });

      const refundUrgencyTier = (item) => {
        if (item.status === "DISPUTED" || item.status === "OVERDUE") return 0;
        if (item.status === "DUE_FROM_ORGANISER") return 1;
        return 2;
      };
      const dueSubTier = (item) => {
        if (item.status !== "DUE_FROM_ORGANISER") return 0;
        if (item.hasUploadedReceipt) return 0;
        if (item.hasPreparedSettlement) return 1;
        if (item.hasBankDetails) return 2;
        return 3;
      };
      pendingCancellationRefunds.sort((a, b) => {
        const tierDiff = refundUrgencyTier(a) - refundUrgencyTier(b);
        if (tierDiff !== 0) return tierDiff;
        const subDiff = dueSubTier(a) - dueSubTier(b);
        if (subDiff !== 0) return subDiff;
        const dueA = a.dueAt ? new Date(a.dueAt).getTime() : Infinity;
        const dueB = b.dueAt ? new Date(b.dueAt).getTime() : Infinity;
        if (dueA !== dueB) return dueA - dueB;
        const updA = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
        const updB = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
        return updB - updA;
      });
    }

    // 8. Format Event List
    const eventList = events.map((event) => {
      const inv = inventoryMap[event._id.toString()] || { totalQuantity: 0, soldQuantity: 0, grossRevenueCents: 0 };
      const status = ticketStatusMap[event._id.toString()] || { redeemed: 0, cancelled: 0, expired: 0 };

      return {
        id: event._id,
        title: event.title,
        status: event.status,
        image: event.images?.[0]?.url || "",
        date: event.schedule?.from,
        endDate: event.schedule?.to,
        hasFinancePerm: event.hasFinancePerm,
        pendingCancellationRefundCount: pendingRefundCountByEvent.get(String(event._id)) || 0,
        tickets: {
          total: inv.totalQuantity,
          sold: inv.soldQuantity,
          remaining: Math.max(0, inv.totalQuantity - inv.soldQuantity),
          redeemed: status.redeemed,
          cancelled: status.cancelled,
          expired: status.expired,
          grossRevenue: event.hasFinancePerm ? inv.grossRevenueCents / 100 : null,
        },
      };
    });

    // 9. Final Response
    const avgTicketPrice = financeEventIds.length > 0 && paidQuantity > 0 ? (aggGrossRevenueCents / paidQuantity / 100).toFixed(2) : 0;
    const turnOutRate = aggTotalSold > 0 ? ((aggRedeemed / aggTotalSold) * 100).toFixed(1) + "%" : "0%";

    res.status(200).json({
      success: true,
      data: {
        aggregate: {
          totalCapacity: aggTotalCapacity,
          totalSold: aggTotalSold,
          remainingTickets: Math.max(0, aggTotalCapacity - aggTotalSold),
          totalRedeemed: aggRedeemed,
          turnOutRate,
          totalExpired: aggExpired,
          totalRefunded: aggCancelled,
          failedTickets,
          grossRevenue: financeEventIds.length > 0 ? aggGrossRevenueCents / 100 : null,
          netRevenue: financeEventIds.length > 0 ? aggNetRevenueCents / 100 : null,
          avgTicketPrice: financeEventIds.length > 0 ? Number(avgTicketPrice) : null,
          salesVelocity,
          hasGlobalFinancePerm: financeEventIds.length > 0,
          pendingCancellationRefunds,
          pendingCancellationRefundCount,
        },
        distribution,
        hourlyCheckIns,
        events: eventList,
      },
    });
  } catch (error) {
    console.error("[GET ORGANISER TICKET STATS ERROR]", error);
    res.status(500).json({ success: false, message: "Server error fetching statistics" });
  }
};



/**
 * @desc    Get detailed ticket statistics for a single event
 * @route   GET /api/organiser/ticket-stats/:eventId
 * @access  Private (Organiser/Co-organiser/Staff)
 */
const getSingleEventTicketStats = async (req, res) => {
  const { eventId } = req.params;
  const organiserId = req.user.id;

  try {
    // 1. Verify access to the event
    const event = await Event.findOne({
      _id: eventId,
      $or: [
        { createdBy: organiserId },
        { coOrganisers: organiserId },
        { staff: organiserId },
      ],
    }).select("_id title status occurrence schedule location images createdBy").lean();

    if (!event) {
      return res.status(404).json({ success: false, message: "Event not found or access denied" });
    }

    let hasFinancePerm = true;
    if (event.createdBy && event.createdBy.toString() !== organiserId.toString()) {
      const [coOrganiserInvite, staffInvite] = await Promise.all([
        CoOrganiserInvitation.findOne({ coOrganiser: organiserId, host: event.createdBy, status: "ACCEPTED", listings: { $elemMatch: { listingId: eventId, listingType: "Event" } } }).lean(),
        StaffInvitation.findOne({ staff: organiserId, organiser: event.createdBy, status: "ACCEPTED", listings: { $elemMatch: { listingId: eventId, listingType: "Event" } } }).lean(),
      ]);

      const userPerms = (coOrganiserInvite?.permissions || []).concat(staffInvite?.permissions || []);
      hasFinancePerm = userPerms.includes("VIEW_FINANCES") || userPerms.includes("ALL_ACCESS");
    }

    // 2. Aggregate Inventory and Revenue for this event
    const inventoryStats = await Ticket.aggregate([
      { $match: { eventId: event._id } },
      { $group: { _id: "$eventId", totalQuantity: { $sum: "$totalQuantity" }, soldQuantity: { $sum: "$soldQuantity" } } },
    ]);

    const revenues = await require("../../services/eventRevenue.service").getEventRevenue(hasFinancePerm ? [event._id] : []);
    const revenue = revenues.get(String(event._id));
    const inv = { ...(inventoryStats[0] || { totalQuantity: 0, soldQuantity: 0 }),
      grossRevenueCents: revenue?.grossRevenueCents || 0, netRevenueCents: revenue?.netRevenueCents || 0 };

    // 3. Aggregate Redemption, Refunds, Expirations
    const now = new Date();
    const currentOccurrence = event.occurrence || 0;
    const [ticketStats, currentOccurrenceTicketStats] = await Promise.all([
      UserEventTicket.aggregate([
        { $match: { eventId: event._id } },
        {
          $group: {
            _id: "$eventId",
            redeemed: { $sum: { $cond: [{ $eq: ["$status", "REDEEMED"] }, 1, 0] } },
            cancelled: { $sum: { $cond: [{ $eq: ["$status", "CANCELLED"] }, 1, 0] } },
            expired: {
              $sum: {
                $cond: [expiredTicketCondition(now), 1, 0],
              },
            },
          },
        },
      ]),
      UserEventTicket.aggregate([
        { $match: { eventId: event._id, ...occurrenceFilter(currentOccurrence) } },
        {
          $group: {
            _id: "$eventId",
            unredeemed: { $sum: { $cond: [{ $eq: ["$status", "UNREDEEMED"] }, 1, 0] } },
            redeemed: { $sum: { $cond: [{ $eq: ["$status", "REDEEMED"] }, 1, 0] } },
            cancelled: { $sum: { $cond: [{ $eq: ["$status", "CANCELLED"] }, 1, 0] } },
            expired: {
              $sum: {
                $cond: [expiredTicketCondition(now), 1, 0],
              },
            },
          },
        },
      ]),
    ]);

    const tStats = ticketStats[0] || { redeemed: 0, cancelled: 0, expired: 0 };
    const occStats = currentOccurrenceTicketStats[0] || {
      unredeemed: 0,
      redeemed: 0,
      cancelled: 0,
      expired: 0,
    };

    // 4. Distribution by Tier
    const distribution = await Ticket.find({ eventId: event._id })
      .select("name totalQuantity soldQuantity price ticketType commission")
      .lean();

    // Get redemption stats per ticket type
    const redemptionPerTier = await UserEventTicket.aggregate([
      { $match: { eventId: event._id } },
      {
        $group: {
          _id: "$ticketTypeId",
          redeemed: { $sum: { $cond: [{ $eq: ["$status", "REDEEMED"] }, 1, 0] } },
          cancelled: { $sum: { $cond: [{ $eq: ["$status", "CANCELLED"] }, 1, 0] } },
        }
      }
    ]);

    const redemptionMap = {};
    redemptionPerTier.forEach(r => {
      redemptionMap[r._id.toString()] = r;
    });

    const formattedDistribution = distribution.map(t => {
      const red = redemptionMap[t._id.toString()] || { redeemed: 0, cancelled: 0 };
      const price = (t.price?.amountCents || 0) / 100;
      const tierRevenue = revenue?.tiers.get(String(t._id));
      const grossRevenue = (tierRevenue?.grossRevenueCents || 0) / 100;
      const netRevenue = (tierRevenue?.netRevenueCents || 0) / 100;

      return {
        id: t._id,
        tier: t.name,
        sold: t.soldQuantity,
        total: t.totalQuantity,
        price: hasFinancePerm ? price : null,
        type: t.ticketType,
        redeemed: red.redeemed,
        cancelled: red.cancelled,
        grossRevenue: hasFinancePerm ? grossRevenue : null,
        netRevenue: hasFinancePerm ? netRevenue : null
      };
    });

    // 5. Sales Velocity for this event
    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const last7Days = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const last30Days = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    const velocityStats = await UserEventTicket.aggregate([
      {
        $match: {
          eventId: event._id,
          status: { $ne: "CANCELLED" },
          createdAt: { $gte: last30Days },
        },
      },
      {
        $group: {
          _id: null,
          last24h: { $sum: { $cond: [{ $gte: ["$createdAt", yesterday] }, 1, 0] } },
          last7d: { $sum: { $cond: [{ $gte: ["$createdAt", last7Days] }, 1, 0] } },
          last30d: { $sum: 1 },
        },
      },
    ]);
    const salesVelocity = velocityStats[0] || { last24h: 0, last7d: 0, last30d: 0 };
    delete salesVelocity._id;

    // 6. Financial Audit, Expenses & P&L for this event
    let eventExpensesTotal = 0;
    let eventMoneyAudit = [];
    let manualTicketsCount = 0;
    let compTicketsCount = 0;

    if (hasFinancePerm) {
      const [eventBookings, eventRefunds, eventExpenses] = await Promise.all([
        EventBooking.find({ eventId: event._id }).lean(),
        EventRefund.find({ eventId: event._id }).lean(),
        OrganiserExpense.find({ listingType: "Event", listingId: event._id, isDeleted: false })
          .select("amountMinor currency")
          .lean(),
      ]);
      const refundedIds = new Set(eventRefunds.map((f) => String(f.bookingId)));
      for (const b of eventBookings) {
        if (refundedIds.has(String(b._id))) b._hasRefundRecord = true;
        const qty = (b.items || []).reduce((s, i) => s + Number(i.quantity || 1), 0);
        if (b.saleChannel === "MANUAL" && b.paymentStatus === "COMPLETED") manualTicketsCount += qty;
        if (b.saleChannel === "COMP") compTicketsCount += qty;
      }
      eventMoneyAudit = eventMoneyBreakdown(eventBookings, eventRefunds);
      eventExpensesTotal = eventExpenses.reduce((sum, e) => sum + (e.amountMinor || 0), 0) / 100;
    }

    const avgTicketPrice = (revenue?.paidQuantity || 0) > 0 ? (inv.grossRevenueCents / revenue.paidQuantity / 100).toFixed(2) : 0;
    const turnOutRate = inv.soldQuantity > 0 ? ((tStats.redeemed / inv.soldQuantity) * 100).toFixed(1) + "%" : "0%";
    const netRevenueValue = inv.netRevenueCents / 100;
    const refundsSentTotal = eventMoneyAudit.reduce((sum, r) => sum + (r.refundsSent || 0), 0);
    const refundsOwedTotal = eventMoneyAudit.reduce((sum, r) => sum + (r.refundsOwed || 0), 0);
    const netProfitValue = Number((netRevenueValue - refundsSentTotal - eventExpensesTotal).toFixed(2));

    const canManageRefunds = String(event.createdBy) === String(organiserId);
    const pendingCancellationRefundCount = canManageRefunds
      ? await EventRefund.countDocuments({
          eventId: event._id,
          organiser: organiserId,
          status: { $ne: "CONFIRMED_BY_BUYER" },
        })
      : 0;

    res.status(200).json({
      success: true,
      data: {
        event: {
          id: event._id,
          title: event.title,
          status: event.status,
          occurrence: currentOccurrence,
          image: event.images?.[0]?.url || "",
          date: event.schedule?.from,
          endDate: event.schedule?.to,
        },
        currentOccurrence,
        currentOccurrenceStats: {
          occurrence: currentOccurrence,
          totalCapacity: inv.totalQuantity,
          totalSold: inv.soldQuantity,
          remainingTickets: Math.max(0, inv.totalQuantity - inv.soldQuantity),
          unredeemed: occStats.unredeemed,
          redeemed: occStats.redeemed,
          expired: occStats.expired,
          cancelled: occStats.cancelled,
        },
        stats: {
          totalCapacity: inv.totalQuantity,
          totalSold: inv.soldQuantity,
          remainingTickets: Math.max(0, inv.totalQuantity - inv.soldQuantity),
          totalRedeemed: tStats.redeemed,
          turnOutRate,
          totalExpired: tStats.expired,
          totalCancelled: tStats.cancelled,
          manualTicketsCount,
          compTicketsCount,
          grossRevenue: hasFinancePerm ? inv.grossRevenueCents / 100 : null,
          netRevenue: hasFinancePerm ? netRevenueValue : null,
          totalExpenses: hasFinancePerm ? eventExpensesTotal : null,
          refundsSent: hasFinancePerm ? refundsSentTotal : null,
          refundsOwed: hasFinancePerm ? refundsOwedTotal : null,
          netProfit: hasFinancePerm ? netProfitValue : null,
          avgTicketPrice: hasFinancePerm ? Number(avgTicketPrice) : null,
          salesVelocity,
        },
        moneyBreakdown: hasFinancePerm ? eventMoneyAudit : [],
        distribution: formattedDistribution,
        pendingCancellationRefundCount,
        canManageRefunds,
        hasFinancePerm
      },
    });
  } catch (error) {
    console.error("[GET SINGLE EVENT TICKET STATS ERROR]", error);
    res.status(500).json({ success: false, message: "Server error fetching statistics" });
  }
};

/**
 * @desc    Get list of attendees/tickets for a single event
 * @route   GET /api/organiser/ticket-stats/:eventId/attendees
 * @access  Private (Organiser/Co-organiser/Staff)
 */
const getEventAttendees = async (req, res) => {
  const { eventId } = req.params;
  const { tier, status, search, channel, page, limit } = req.query;
  const organiserId = req.user.id;

  try {
    // 1. Verify access to the event
    const event = await Event.findOne({
      _id: eventId,
      $or: [
        { createdBy: organiserId },
        { coOrganisers: organiserId },
        { staff: organiserId },
      ],
    }).select("_id title status createdBy").lean();

    if (!event) {
      return res.status(404).json({ success: false, message: "Event not found or access denied" });
    }

    // 2. Build Query
    const query = { eventId: event._id };
    if (tier && tier !== "All") query.ticketName = tier;
    if (channel && ["ONLINE", "MANUAL", "COMP"].includes(channel)) {
      query.saleChannel = channel === "ONLINE" ? { $in: ["ONLINE", null] } : channel;
    }

    if (status === "SCANNED") {
      query.status = "REDEEMED";
    } else if (status === "BOUGHT") {
      query.status = { $in: ["UNREDEEMED", "REDEEMED", "CANCELLED", "EXPIRED"] };
    } else if (status === "CANCELLED") {
      query.status = "CANCELLED";
    }

    const trimmedSearch = typeof search === "string" ? search.trim().slice(0, 100) : "";
    if (trimmedSearch) {
      const rx = new RegExp(trimmedSearch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      const matchingUsers = await User.find({
        $or: [{ firstName: rx }, { surname: rx }, { email: rx }, { phoneNumber: rx }],
      })
        .select("_id")
        .limit(200)
        .lean();
      const ownerIds = matchingUsers.map((u) => u._id);
      query.$or = [
        { ticketNumber: rx },
        { "guestDetails.fullName": rx },
        { "guestDetails.email": rx },
        { "guestDetails.phoneNumber": rx },
        ...(ownerIds.length > 0 ? [{ owner: { $in: ownerIds } }] : []),
      ];
    }

    const usePagination = page !== undefined || limit !== undefined;
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 30));

    let attendees;
    let totalCount = null;
    if (usePagination) {
      const skip = (pageNum - 1) * limitNum;
      [attendees, totalCount] = await Promise.all([
        UserEventTicket.find(query)
          .select("-qrPayload")
          .populate("owner", "firstName surname email phoneNumber profileImage")
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limitNum)
          .lean(),
        UserEventTicket.countDocuments(query),
      ]);
    } else {
      attendees = await UserEventTicket.find(query)
        .select("-qrPayload")
        .populate("owner", "firstName surname email phoneNumber profileImage")
        .sort({ createdAt: -1 })
        .lean();
    }

    const canManageRefunds = String(event.createdBy) === String(organiserId);
    const refunds = canManageRefunds
      ? await EventRefund.find({ eventId: event._id })
          .select("ticketId status").lean()
      : [];
    const refundsByTicket = new Map(refunds.map(refund => [String(refund.ticketId), {
      id: refund._id, status: refund.status,
    }]));

    const payload = {
      success: true,
      event: { id: event._id, title: event.title, status: event.status, canManageRefunds },
      data: attendees.map(attendee => ({
        ...attendee,
        ...(canManageRefunds ? { refund: refundsByTicket.get(String(attendee._id)) || null } : {}),
      })),
    };
    if (usePagination) {
      payload.pagination = {
        total: totalCount,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(totalCount / limitNum),
      };
    }
    res.status(200).json(payload);
  } catch (error) {
    console.error("[GET EVENT ATTENDEES ERROR]", error);
    res.status(500).json({ success: false, message: "Server error fetching attendees" });
  }
};

/**
 * @desc    Export list of attendees/tickets for a single event as CSV
 * @route   GET /api/ticket-dashboard/stats/:eventId/attendees/export
 * @access  Private (Organiser/Co-organiser/Staff)
 */
const exportEventAttendeesCSV = async (req, res) => {
  const { eventId } = req.params;
  const { tier, status } = req.query;
  const organiserId = req.user.id;

  try {
    // 1. Verify access to the event
    const event = await Event.findOne({
      _id: eventId,
      $or: [
        { createdBy: organiserId },
        { coOrganisers: organiserId },
        { staff: organiserId },
      ],
    }).select("_id title createdBy").lean();

    if (!event) {
      const [coOrganiserInvite, staffInvite] = await Promise.all([
        CoOrganiserInvitation.findOne({ coOrganiser: organiserId, status: "ACCEPTED", "listings.listingId": eventId }).lean(),
        StaffInvitation.findOne({ staff: organiserId, status: "ACCEPTED", "listings.listingId": eventId }).lean(),
      ]);
      if (!coOrganiserInvite && !staffInvite) {
        return res.status(404).json({ success: false, message: "Event not found or access denied" });
      }
    }

    const { canViewEventFinances } = require("../../services/eventFinanceAccess.service");
    const fullEvent = event || (await Event.findById(eventId).select("_id title createdBy").lean());
    const hasFinancePerm = fullEvent ? await canViewEventFinances(fullEvent, organiserId) : false;

    const eventTitle = fullEvent?.title || "Event";

    // 2. Build Query
    const query = { eventId };
    if (tier && tier !== "All") query.ticketName = tier;
    if (req.query.channel && ["ONLINE", "MANUAL", "COMP"].includes(req.query.channel)) {
      query.saleChannel = req.query.channel;
    }

    if (status === "SCANNED") {
      query.status = "REDEEMED";
    } else if (status === "BOUGHT") {
      query.status = { $in: ["UNREDEEMED", "REDEEMED", "CANCELLED", "EXPIRED"] };
    } else if (status === "CANCELLED") {
      query.status = "CANCELLED";
    }

    const { recordEventActivity } = require("../../services/recordAudit.service");
    recordEventActivity({
      event: eventId,
      eventDoc: fullEvent,
      action: "DATA_EXPORTED",
      actorId: organiserId,
      summary: `Exported event attendee CSV (${hasFinancePerm ? "full" : "price-redacted"})`,
      metadata: { exportType: "EVENT_ATTENDEES_CSV", tier: tier || "All", status: status || "All", hasFinancePerm },
      req,
    }).catch(() => {});

    // 3. Format filename safely
    const safeTitle = eventTitle.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 30);
    const dateStamp = new Date().toISOString().slice(0, 10);
    const filename = `guest_list_${safeTitle}_${dateStamp}.csv`;

    // 4. Set streaming headers
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");

    // Write UTF-8 BOM so Microsoft Excel and Apple Numbers properly render symbols (₦) and unicode names
    res.write("\uFEFF");

    // 5. CSV Header Row
    const headers = [
      "Ticket Number",
      "Full Name",
      "First Name",
      "Surname",
      "Email",
      "Phone Number",
      "Sale Channel",
      "Ticket Tier",
      "Ticket Type",
      "Price Amount",
      "Currency",
      "Ticket Status",
      "Checked In",
      "Check-In Time",
      "Check-In Method",
      "Order Date",
      "Booking Reference"
    ];
    res.write(formatCsvRow(headers) + "\r\n");

    // 6. Stream cursor in batches to keep memory usage minimal
    const cursor = UserEventTicket.find(query)
      .populate("owner", "firstName surname email phoneNumber")
      .sort({ createdAt: -1 })
      .cursor();

    for await (const doc of cursor) {
      const owner = doc.owner || {};
      const guest = doc.guestDetails || {};
      const firstName = guest.fullName ? guest.fullName.split(" ")[0] : owner.firstName || "";
      const surname = guest.fullName
        ? guest.fullName.split(" ").slice(1).join(" ")
        : owner.surname || owner.lastName || "";
      const fullName = guest.fullName || `${owner.firstName || ""} ${owner.surname || owner.lastName || ""}`.trim() || "Guest";
      const isCheckedIn = doc.status === "REDEEMED" || doc.checkIn?.isCheckedIn ? "Yes" : "No";
      const checkInTime = formatDateForCsv(doc.checkIn?.checkedInAt || doc.redeemedAt);
      const price =
        hasFinancePerm && doc.ticketSnapshot?.price?.amount !== undefined
          ? doc.ticketSnapshot.price.amount
          : "";
      const currency = hasFinancePerm ? doc.ticketSnapshot?.price?.currency || "NGN" : "";
      const orderDate = formatDateForCsv(doc.createdAt);

      const row = [
        doc.ticketNumber || "",
        fullName,
        firstName,
        surname,
        guest.email || owner.email || "",
        guest.phoneNumber || owner.phoneNumber || "",
        doc.saleChannel || "ONLINE",
        doc.ticketName || "",
        doc.ticketSnapshot?.ticketType || "",
        price,
        currency,
        doc.status || "",
        isCheckedIn,
        checkInTime,
        doc.checkIn?.method || "",
        orderDate,
        doc.bookingId ? doc.bookingId.toString() : ""
      ];

      res.write(formatCsvRow(row) + "\r\n");
    }

    res.end();
  } catch (error) {
    console.error("[EXPORT EVENT ATTENDEES ERROR]", error);
    if (!res.headersSent) {
      res.status(500).json({ success: false, message: "Server error exporting attendees" });
    } else {
      res.end();
    }
  }
};

/**
 * @desc    Issue manual / door sale or complimentary (VIP/sponsor) tickets for an event
 * @route   POST /api/ticket-dashboard/stats/:eventId/manual-tickets
 * @access  Private (Organiser or co-organiser with MANAGE_BOOKINGS / VIEW_FINANCES / ALL_ACCESS)
 */
const issueManualEventTickets = async (req, res) => {
  const { eventId } = req.params;
  const organiserId = req.user.id;
  const {
    ticketTypeId,
    quantity = 1,
    saleChannel = "MANUAL",
    paymentMethod = "CASH",
    unitPriceOverride,
    guestName,
    guestEmail = "",
    guestPhone = "",
    reference = "",
    notes = "",
  } = req.body || {};

  try {
    if (!mongoose.Types.ObjectId.isValid(eventId) || !mongoose.Types.ObjectId.isValid(ticketTypeId)) {
      return res.status(400).json({ success: false, message: "Valid event and ticket tier are required." });
    }
    const qty = Number(quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > 50) {
      return res.status(400).json({ success: false, message: "Quantity must be an integer between 1 and 50." });
    }
    if (!["MANUAL", "COMP"].includes(saleChannel)) {
      return res.status(400).json({ success: false, message: "Sale channel must be MANUAL or COMP." });
    }
    const resolvedMethod = saleChannel === "COMP" ? "FREE" : paymentMethod;
    if (!["CASH", "POS", "TRANSFER", "CARD", "FREE"].includes(resolvedMethod)) {
      return res.status(400).json({ success: false, message: "Invalid payment method." });
    }
    if (!guestName || typeof guestName !== "string" || !guestName.trim()) {
      return res.status(400).json({ success: false, message: "Guest full name is required." });
    }

    const event = await Event.findById(eventId)
      .populate("createdBy", "firstName surname email phoneNumber")
      .lean();
    if (!event) {
      return res.status(404).json({ success: false, message: "Event not found." });
    }
    if (["CANCELLED", "COMPLETED"].includes(event.status)) {
      return res.status(409).json({ success: false, message: "Cannot issue tickets for a cancelled or completed event." });
    }

    const isOwner = String(event.createdBy?._id || event.createdBy) === String(organiserId);
    if (!isOwner) {
      const hasPriceOverride =
        saleChannel === "MANUAL" &&
        unitPriceOverride != null &&
        Number.isFinite(Number(unitPriceOverride));
      const requiredPermissions = hasPriceOverride
        ? ["ALL_ACCESS", "VIEW_FINANCES"]
        : ["ALL_ACCESS", "VIEW_FINANCES", "MANAGE_TICKETS"];
      const invite = await CoOrganiserInvitation.findOne({
        coOrganiser: organiserId,
        host: event.createdBy?._id || event.createdBy,
        status: "ACCEPTED",
        listings: { $elemMatch: { listingId: event._id, listingType: "Event" } },
        permissions: { $in: requiredPermissions },
      }).lean();
      if (!invite) {
        return res.status(403).json({ success: false, message: "Not authorized to issue door or comp tickets for this event." });
      }
    }

    const normalizedEmail = String(guestEmail || "").trim().toLowerCase();
    const matchedUser = normalizedEmail
      ? await User.findOne({ email: normalizedEmail }).select("_id").lean()
      : null;
    const isWalkInBuyer = !matchedUser;
    const ownerId = matchedUser?._id || new mongoose.Types.ObjectId(organiserId);
    const trimmedName = guestName.trim().slice(0, 120);
    const trimmedPhone = String(guestPhone || "").trim().slice(0, 40);
    const paymentRef =
      String(reference || "").trim().slice(0, 120) ||
      `${saleChannel}_${Date.now().toString(36).toUpperCase()}_${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

    const { generateTicketNumber, generateQRPayload } = require("../../utils/qr");

    const issued = await mongoose.connection.transaction(async (session) => {
      // Reserve capacity atomically inside the transaction so manual issuance can never oversell or leak soldQuantity
      const tier = await Ticket.findOneAndUpdate(
        {
          _id: ticketTypeId,
          eventId: event._id,
          $expr: { $lte: [{ $add: ["$soldQuantity", qty] }, "$totalQuantity"] },
        },
        { $inc: { soldQuantity: qty } },
        { new: true, session },
      ).lean();

      if (!tier) {
        const err = new Error("Not enough remaining ticket capacity for this tier.");
        err.statusCode = 409;
        throw err;
      }

      const unitPriceCents =
        saleChannel === "COMP"
          ? 0
          : unitPriceOverride != null && Number.isFinite(Number(unitPriceOverride)) && Number(unitPriceOverride) >= 0
            ? Math.round(Number(unitPriceOverride) * 100)
            : tier.price?.amountCents || 0;
      const subtotalCents = unitPriceCents * qty;
      const currency = tier.currency?.code || "NGN";
      const symbol = tier.currency?.symbol || "₦";

      const [booking] = await EventBooking.create(
        [
          {
            occurrence: event.occurrence || 0,
            eventId: event._id,
            buyer: ownerId,
            walkInBuyer: isWalkInBuyer,
            guestDetails: {
              fullName: trimmedName,
              email: normalizedEmail,
              phoneNumber: trimmedPhone,
            },
            items: [
              {
                ticketId: tier._id,
                name: tier.name,
                quantity: qty,
                pricePerUnit: unitPriceCents,
                totalPrice: subtotalCents,
                subtotalAmount: subtotalCents,
                feeMode: "ABSORB_BY_ORGANISER",
                feeAmount: 0,
                buyerFeeAmount: 0,
                organiserFeeAmount: 0,
              },
            ],
            subtotalAmount: subtotalCents,
            platformFeeAmount: 0,
            buyerFeeAmount: 0,
            organiserFeeAmount: 0,
            organiserPayoutAmount: subtotalCents,
            feePercentage: 0,
            feeMode: "ABSORB_BY_ORGANISER",
            fixedFeeAmount: 0,
            totalAmount: subtotalCents,
            currency,
            paymentStatus: "COMPLETED",
            paymentMethod: resolvedMethod,
            saleChannel,
            issuedBy: new mongoose.Types.ObjectId(organiserId),
            notes: String(notes || "").trim().slice(0, 500),
            paymentReference: paymentRef,
            referralPaymentAt: new Date(),
            status: "ACTIVE",
          },
        ],
        { session },
      );

      const eventSnapshot = {
        title: event.title,
        shortDescription: event.shortDescription,
        coverImage: event.images?.[0]?.url || "",
        eventType: event.eventType,
        organiser: {
          name: `${event.createdBy?.firstName || ""} ${event.createdBy?.surname || ""}`.trim() || "Munasaba Organiser",
          email: event.createdBy?.email || "",
          phoneNumber: event.createdBy?.phoneNumber || "",
        },
        location: {
          addressString: event.location?.addressString || "",
          city: event.location?.city || "",
          state: event.location?.state || "",
          country: event.location?.country || "",
          coordinates: event.location?.coordinates,
        },
        schedule: {
          startDate: event.schedule?.from || new Date(),
          endDate: event.schedule?.to || new Date(),
        },
      };
      const ticketSnapshot = {
        name: tier.name,
        description: tier.description,
        additionalInstruction: tier.additionalInstruction,
        ticketType: saleChannel === "COMP" ? "FREE" : tier.ticketType,
        price: { amount: unitPriceCents / 100, currency, symbol },
      };

      const ticketDocs = [];
      for (let i = 0; i < qty; i++) {
        const ticketNumber = generateTicketNumber("MNB");
        const qrPayload = generateQRPayload(ticketNumber, event._id, "EVENT");
        ticketDocs.push({
          bookingId: booking._id,
          occurrence: event.occurrence || 0,
          validSchedule: event.schedule,
          eventId: event._id,
          ticketTypeId: tier._id,
          owner: ownerId,
          walkInBuyer: isWalkInBuyer,
          guestDetails: {
            fullName: trimmedName,
            email: normalizedEmail,
            phoneNumber: trimmedPhone,
          },
          saleChannel,
          ticketName: tier.name,
          ticketNumber,
          qrPayload,
          status: "UNREDEEMED",
          eventSnapshot,
          ticketSnapshot,
        });
      }

      const savedTickets = await UserEventTicket.insertMany(ticketDocs, { ordered: true, session });

      await EventActivity.create(
        [
          {
            event: event._id,
            action: saleChannel === "COMP" ? "COMP_TICKET_ISSUED" : "MANUAL_TICKET_ISSUED",
            performedBy: new mongoose.Types.ObjectId(organiserId),
            summary:
              saleChannel === "COMP"
                ? `Issued ${qty} complimentary ${tier.name} ticket(s) to ${trimmedName}`
                : `Recorded ${qty} door/manual ${tier.name} ticket(s) for ${trimmedName} via ${resolvedMethod}`,
            ticketNumber: savedTickets[0]?.ticketNumber || "",
            tierName: tier.name,
            guestName: trimmedName,
            quantity: qty,
            amountMinor: subtotalCents,
            currency,
            reason: String(notes || "").trim().slice(0, 500),
            metadata: {
              bookingId: booking._id,
              paymentMethod: resolvedMethod,
              paymentReference: paymentRef,
              walkInBuyer: isWalkInBuyer,
            },
          },
        ],
        { session },
      );

      return { booking, savedTickets, subtotalCents, currency };
    });

    const { booking, savedTickets, subtotalCents, currency } = issued;

    res.status(201).json({
      success: true,
      message: `${qty} ${saleChannel === "COMP" ? "complimentary" : "door"} ticket(s) issued successfully.`,
      data: {
        bookingId: booking._id,
        paymentReference: paymentRef,
        amount: subtotalCents / 100,
        currency,
        tickets: savedTickets.map((t) => ({
          _id: t._id,
          ticketNumber: t.ticketNumber,
          ticketName: t.ticketName,
          saleChannel: t.saleChannel,
          status: t.status,
        })),
      },
    });
  } catch (error) {
    if (error?.statusCode) {
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }
    console.error("[ISSUE MANUAL EVENT TICKETS ERROR]", error);
    res.status(500).json({ success: false, message: "Server error issuing tickets" });
  }
};

/**
 * @desc    Get immutable event audit activity timeline
 * @route   GET /api/ticket-dashboard/stats/:eventId/activity
 * @access  Private (Organiser/Co-organiser/Staff)
 */
const getEventActivity = async (req, res) => {
  const { eventId } = req.params;
  const { action, page = 1, limit = 25 } = req.query;
  const organiserId = req.user.id;

  try {
    if (!mongoose.Types.ObjectId.isValid(eventId)) {
      return res.status(400).json({ success: false, message: "Invalid event ID." });
    }
    const event = await Event.findOne({
      _id: eventId,
      $or: [{ createdBy: organiserId }, { coOrganisers: organiserId }, { staff: organiserId }],
    })
      .select("_id title")
      .lean();
    if (!event) {
      return res.status(404).json({ success: false, message: "Event not found or access denied" });
    }

    const query = { event: event._id };
    if (action) query.action = action;
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 25));
    const skip = (pageNum - 1) * limitNum;

    const [entries, total] = await Promise.all([
      EventActivity.find(query)
        .populate("performedBy", "firstName surname")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      EventActivity.countDocuments(query),
    ]);

    res.status(200).json({
      success: true,
      data: entries,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum),
      },
    });
  } catch (error) {
    console.error("[GET EVENT ACTIVITY ERROR]", error);
    res.status(500).json({ success: false, message: "Server error fetching event activity" });
  }
};

/**
 * @desc    Export order-level financial sales report CSV for a single event
 * @route   GET /api/ticket-dashboard/stats/:eventId/sales/export
 * @access  Private (Organiser or co-organiser with VIEW_FINANCES / ALL_ACCESS)
 */
const exportEventSalesCSV = async (req, res) => {
  const { eventId } = req.params;
  const organiserId = req.user.id;

  try {
    if (!mongoose.Types.ObjectId.isValid(eventId)) {
      return res.status(400).json({ success: false, message: "Invalid event ID." });
    }
    const event = await Event.findById(eventId).select("_id title createdBy coOrganisers").lean();
    if (!event) {
      return res.status(404).json({ success: false, message: "Event not found." });
    }
    const isOwner = String(event.createdBy) === String(organiserId);
    if (!isOwner) {
      const invite = await CoOrganiserInvitation.findOne({
        coOrganiser: organiserId,
        host: event.createdBy,
        status: "ACCEPTED",
        listings: { $elemMatch: { listingId: event._id, listingType: "Event" } },
        permissions: { $in: ["VIEW_FINANCES", "ALL_ACCESS"] },
      }).lean();
      if (!invite) {
        return res.status(403).json({ success: false, message: "Finance access is required to export event sales." });
      }
    }

    const [bookings, refunds] = await Promise.all([
      EventBooking.find({ eventId: event._id })
        .populate("buyer", "firstName surname email phoneNumber")
        .sort({ createdAt: -1 })
        .lean(),
      EventRefund.find({ eventId: event._id })
        .select("bookingId amountMinor status markedPaidAt")
        .lean(),
    ]);

    const refundByBooking = new Map();
    for (const f of refunds) {
      const key = String(f.bookingId);
      const prev = refundByBooking.get(key) || { sent: 0, owed: 0 };
      const isSent = Boolean(f.markedPaidAt) || f.status === "CONFIRMED_BY_BUYER";
      if (isSent) prev.sent += f.amountMinor || 0;
      else prev.owed += f.amountMinor || 0;
      refundByBooking.set(key, prev);
    }

    const safeTitle = (event.title || "event").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 30);
    const dateStamp = new Date().toISOString().slice(0, 10);

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="sales_report_${safeTitle}_${dateStamp}.csv"`);
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.write("\uFEFF");

    const headers = [
      "Order Date",
      "Order Reference",
      "Sale Channel",
      "Buyer Name",
      "Buyer Email",
      "Buyer Phone",
      "Ticket Items",
      "Total Qty",
      "Payment Method",
      "Payment Status",
      "Order Status",
      "Currency",
      "Gross Subtotal",
      "Platform Fee",
      "Organiser Net",
      "Refunds Sent",
      "Refunds Owed",
      "Notes",
    ];
    res.write(formatCsvRow(headers) + "\r\n");

    for (const b of bookings) {
      const buyerName =
        b.guestDetails?.fullName ||
        (b.buyer ? `${b.buyer.firstName || ""} ${b.buyer.surname || ""}`.trim() : "") ||
        "Buyer";
      const itemsText = (b.items || []).map((i) => `${i.name} x${i.quantity}`).join("; ");
      const qty = (b.items || []).reduce((s, i) => s + Number(i.quantity || 1), 0);
      const gross = (b.subtotalAmount ?? b.totalAmount ?? 0) / 100;
      const fee = (b.platformFeeAmount ?? ((b.buyerFeeAmount || 0) + (b.organiserFeeAmount || 0))) / 100;
      const net = (b.organiserPayoutAmount ?? b.subtotalAmount ?? b.totalAmount ?? 0) / 100;
      const refInfo = refundByBooking.get(String(b._id)) || { sent: 0, owed: 0 };

      res.write(
        formatCsvRow([
          formatDateForCsv(b.referralPaymentAt || b.createdAt),
          b.paymentReference || b.paystackReference || String(b._id),
          b.saleChannel || "ONLINE",
          buyerName,
          b.guestDetails?.email || b.buyer?.email || "",
          b.guestDetails?.phoneNumber || b.buyer?.phoneNumber || "",
          itemsText,
          qty,
          b.paymentMethod || "",
          b.paymentStatus || "",
          b.status || "",
          b.currency || "NGN",
          gross.toFixed(2),
          fee.toFixed(2),
          net.toFixed(2),
          (refInfo.sent / 100).toFixed(2),
          (refInfo.owed / 100).toFixed(2),
          b.notes || "",
        ]) + "\r\n",
      );
    }

    const { recordEventActivity } = require("../../services/recordAudit.service");
    recordEventActivity({
      event: event._id,
      eventDoc: event,
      action: "DATA_EXPORTED",
      actorId: organiserId,
      summary: `Exported event sales CSV (${bookings.length} order(s))`,
      metadata: { exportType: "EVENT_SALES_CSV", orderCount: bookings.length },
      req,
    }).catch(() => {});

    res.end();
  } catch (error) {
    console.error("[EXPORT EVENT SALES CSV ERROR]", error);
    if (!res.headersSent) {
      res.status(500).json({ success: false, message: "Server error exporting sales report" });
    } else {
      res.end();
    }
  }
};

module.exports = {
  getOrganiserTicketStats,
  getSingleEventTicketStats,
  getEventAttendees,
  exportEventAttendeesCSV,
  issueManualEventTickets,
  getEventActivity,
  exportEventSalesCSV,
};

