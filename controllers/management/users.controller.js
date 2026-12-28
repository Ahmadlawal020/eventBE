const User = require("../../models/client/user.schema");
const mongoose = require("mongoose");
const Event = require("../../models/client/event.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const EventBooking = require("../../models/client/eventBooking.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const EventRefund = require("../../models/client/eventRefund.schema");
const EventCenterRefund = require("../../models/client/eventCenterRefund.schema");
const ReferralEarning = require("../../models/client/referralEarning.schema");
const ReferralPayout = require("../../models/client/referralPayout.schema");
const UserEventTicket = require("../../models/client/userEventTicket.schema");
const AdminAuditLog = require("../../models/management/adminAuditLog.schema");
const {
  recordAdminAction,
} = require("../../services/management/adminAudit.service");
const {
  loadOrganiserFinanceContext,
  combineCurrencyTotals,
} = require("../../services/organiserFinanceContext.service");
const { venueFinanceSummary } = require("../../services/venueFinanceSummary.service");
const {
  buildUnifiedLedgerEntries,
  filterLedgerEntries,
  summarizeLedgerEntries,
  buildAnnualTaxSummary,
  formatLedgerCsv,
} = require("../../services/financeLedger.service");

const escapeRegex = (value = "") =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const getUsers = async (req, res) => {
  try {
    const { search, role, status, page = 1, limit = 20 } = req.query;
    const query = {};
    const pageNumber = Math.max(1, Number(page) || 1);
    const limitNumber = Math.min(100, Math.max(1, Number(limit) || 20));

    if (search) {
      const safeSearch = escapeRegex(search);
      query.$or = [
        { firstName: new RegExp(safeSearch, "i") },
        { surname: new RegExp(safeSearch, "i") },
        { email: new RegExp(safeSearch, "i") },
        { phoneNumber: new RegExp(safeSearch, "i") },
      ];
    }

    if (role) query.roles = role;
    if (status === "active") query.isActive = true;
    if (status === "suspended") query.isActive = false;

    const skip = (pageNumber - 1) * limitNumber;
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    const [
      users,
      total,
      allUsers,
      activeUsers,
      verifiedUsers,
      organisers,
      newUsers,
    ] = await Promise.all([
      User.find(query)
        .select("-password -refreshToken -merchantRefreshToken")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNumber)
        .lean(),
      User.countDocuments(query),
      User.countDocuments(),
      User.countDocuments({ isActive: true }),
      User.countDocuments({ isIdentityVerified: true }),
      User.countDocuments({ roles: "organiser" }),
      User.countDocuments({ createdAt: { $gte: thirtyDaysAgo } }),
    ]);

    res.status(200).json({
      success: true,
      data: {
        users,
        metrics: {
          total: allUsers,
          active: activeUsers,
          suspended: allUsers - activeUsers,
          identityVerified: verifiedUsers,
          organisers,
          newLast30Days: newUsers,
        },
        pagination: {
          total,
          page: pageNumber,
          pages: Math.ceil(total / limitNumber),
        },
      },
    });
  } catch (error) {
    console.error("[ADMIN GET USERS ERROR]", error);
    res
      .status(500)
      .json({ success: false, message: "Server error fetching users" });
  }
};

const getUserDetails = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid user ID" });
    }
    const userObjectId = new mongoose.Types.ObjectId(id);
    const userObjectIdStr = String(id);

    // 1. Fetch user record
    const user = await User.findById(id)
      .select("-password -refreshToken -merchantRefreshToken")
      .populate("referredBy", "firstName surname email referralCode")
      .lean();

    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }

    // 2. Initial parallel queries: events, centers, customer bookings, referrals, tickets, and audit logs
    const [
      events,
      eventCenters,
      customerEventBookings,
      customerVenueBookings,
      referralEarnings,
      referredUsersCount,
      recentReferredUsers,
      scansPerformed,
      userTicketsOwned,
      auditLogs,
    ] = await Promise.all([
      Event.find({
        $or: [{ createdBy: userObjectId }, { coOrganisers: userObjectId }, { staff: userObjectId }],
      })
        .select("title status schedule performance createdAt coOrganisers staff createdBy location coverImage eventType category")
        .populate("coOrganisers", "firstName surname email")
        .populate("staff", "firstName surname email")
        .populate("createdBy", "firstName surname email")
        .sort({ createdAt: -1 })
        .lean(),
      EventCenter.find({
        $or: [{ createdBy: userObjectId }, { coOrganisers: userObjectId }, { staff: userObjectId }],
      })
        .select("venueName status performance createdAt coOrganisers staff createdBy address city state capacity media contact")
        .populate("coOrganisers", "firstName surname email")
        .populate("staff", "firstName surname email")
        .populate("createdBy", "firstName surname email")
        .sort({ createdAt: -1 })
        .lean(),
      EventBooking.find({ buyer: userObjectId })
        .select("eventId totalAmount subtotalAmount currency paymentStatus status items createdAt paymentMethod")
        .populate("eventId", "title schedule location")
        .sort({ createdAt: -1 })
        .limit(15)
        .lean(),
      EventCenterBooking.find({ buyer: userObjectId })
        .select("eventCenter totalPrice subtotalPrice paymentStatus status selectedDates bookingUnit duration createdAt")
        .populate("eventCenter", "venueName address city state")
        .sort({ createdAt: -1 })
        .limit(15)
        .lean(),
      ReferralEarning.find({ referrer: userObjectId })
        .populate("referredUser", "firstName surname email createdAt")
        .populate("eventId", "title")
        .populate("eventCenterId", "venueName")
        .sort({ createdAt: -1 })
        .limit(50)
        .lean(),
      User.countDocuments({ referredBy: userObjectId }),
      User.find({ referredBy: userObjectId })
        .select("firstName surname email createdAt isActive lastLoginAt")
        .sort({ createdAt: -1 })
        .limit(10)
        .lean(),
      UserEventTicket.find({ "checkIn.checkedInBy": userObjectId, "checkIn.isCheckedIn": true })
        .select("ticketNumber ticketName checkIn eventId owner createdAt")
        .populate("eventId", "title schedule")
        .populate("owner", "firstName surname email")
        .sort({ "checkIn.checkedInAt": -1 })
        .limit(20)
        .lean(),
      UserEventTicket.find({ owner: userObjectId })
        .select("ticketNumber ticketName status checkIn eventId ticketSnapshot createdAt")
        .populate("eventId", "title schedule location")
        .sort({ createdAt: -1 })
        .limit(20)
        .lean(),
      AdminAuditLog.find({ targetId: userObjectId, targetType: "User" })
        .populate("admin", "firstName surname email role")
        .sort({ createdAt: -1 })
        .limit(10)
        .lean(),
    ]);

    // 3. Extract organised event and center IDs
    const organisedEventIds = events
      .filter((e) => {
        const isCreator = String(e.createdBy?._id || e.createdBy) === userObjectIdStr;
        const isCo = Array.isArray(e.coOrganisers) && e.coOrganisers.some((co) => String(co?._id || co) === userObjectIdStr);
        return isCreator || isCo;
      })
      .map((e) => e._id);

    const organisedCenterIds = eventCenters
      .filter((c) => {
        const isCreator = String(c.createdBy?._id || c.createdBy) === userObjectIdStr;
        const isCo = Array.isArray(c.coOrganisers) && c.coOrganisers.some((co) => String(co?._id || co) === userObjectIdStr);
        return isCreator || isCo;
      })
      .map((c) => c._id);

    // 4. Unified Organiser Finance & Accounting Oversight (exact parity with Organiser Dashboard & Ledger)
    const [
      financeCtx,
      referralEarningAgg,
      referralPayoutAgg,
      openEventRefunds,
      openVenueRefunds,
    ] = await Promise.all([
      loadOrganiserFinanceContext(userObjectId, {
        populateCustomers: true,
        includeManualBookings: false,
      }),
      ReferralEarning.aggregate([
        { $match: { referrer: userObjectId } },
        {
          $group: {
            _id: null,
            completed: { $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, "$commissionAmount", 0] } },
            pending: { $sum: { $cond: [{ $eq: ["$status", "PENDING"] }, "$commissionAmount", 0] } },
            refunded: { $sum: { $cond: [{ $eq: ["$status", "REFUNDED"] }, "$commissionAmount", 0] } },
          },
        },
      ]),
      ReferralPayout.aggregate([
        { $match: { referrer: userObjectId } },
        {
          $group: {
            _id: null,
            paidOut: { $sum: { $cond: [{ $eq: ["$status", "PAID"] }, "$amount", 0] } },
            requested: { $sum: { $cond: [{ $eq: ["$status", "REQUESTED"] }, "$amount", 0] } },
          },
        },
      ]),
      organisedEventIds.length > 0
        ? EventRefund.find({
            eventId: { $in: organisedEventIds },
            status: { $nin: ["CONFIRMED_BY_BUYER", "CANCELLED"] },
          })
            .select("_id eventId buyer amountMinor currency status dueAt markedPaidAt organiserReference")
            .populate("eventId", "title")
            .populate("buyer", "firstName surname email")
            .sort({ dueAt: 1 })
            .limit(30)
            .lean()
        : [],
      EventCenterRefund.find({
        $or: [
          { organiser: userObjectId },
          ...(organisedCenterIds.length ? [{ eventCenterId: { $in: organisedCenterIds } }] : []),
        ],
        status: { $nin: ["CONFIRMED_BY_BUYER", "CANCELLED"] },
      })
        .select("_id eventCenterId buyer amountMinor sentMinor currency status dueAt markedPaidAt organiserReference")
        .populate("eventCenterId", "venueName")
        .populate("buyer", "firstName surname email")
        .sort({ dueAt: 1 })
        .limit(30)
        .lean(),
    ]);
    const allExpensesWithDeleted = [];

    const totalsByCurrency = combineCurrencyTotals(
      financeCtx.eventMoneyData.breakdown,
      financeCtx.venueMoneyData.breakdown,
      financeCtx.expenses,
    );
    const primaryCurrency =
      totalsByCurrency.find((r) => r.currency === "NGN")?.currency ||
      totalsByCurrency[0]?.currency ||
      "NGN";

    const primaryEventMoney =
      financeCtx.eventMoneyData.breakdown.find((r) => r.currency === primaryCurrency) || null;
    const primaryVenueMoney =
      financeCtx.venueMoneyData.breakdown.find((r) => r.currency === primaryCurrency) || null;
    const venuePayoutSummary = venueFinanceSummary(
      financeCtx.payoutRecords,
      financeCtx.directBookings,
    );

    const recentTicketOrders = (financeCtx.populatedEventBookings || []).slice(0, 20);
    const pendingTicketCount = (financeCtx.populatedEventBookings || []).filter(
      (b) => b.paymentStatus === "PENDING",
    ).length;
    const totalTicketsSold = (financeCtx.populatedEventBookings || [])
      .filter(
        (b) =>
          b.paymentStatus === "COMPLETED" &&
          !b.paymentResolutionRequired &&
          b.status !== "CANCELLED" &&
          b.saleChannel !== "COMP",
      )
      .reduce(
        (sum, b) =>
          sum +
          (Array.isArray(b.items)
            ? b.items.reduce((s, it) => s + (Number(it.quantity) || 0), 0)
            : 1),
        0,
      );

    const ticketSalesStats = {
      grossRevenue: Number((primaryEventMoney?.totalGrossSales || 0).toFixed(2)),
      netPayout: Number((primaryEventMoney?.netEventEarnings || 0).toFixed(2)),
      platformFees: Number((primaryEventMoney?.totalPlatformFees || 0).toFixed(2)),
      onlineNetReceived: Number((primaryEventMoney?.onlineNetReceived || 0).toFixed(2)),
      manualDoorSales: Number((primaryEventMoney?.manualDoorSales || 0).toFixed(2)),
      refundsSent: Number((primaryEventMoney?.refundsSent || 0).toFixed(2)),
      refundsOwed: Number((primaryEventMoney?.refundsOwed || 0).toFixed(2)),
      compTicketsCount: primaryEventMoney?.compTicketsCount || 0,
      completedOrdersCount: primaryEventMoney?.completedOrdersCount || 0,
      pendingOrdersCount: pendingTicketCount,
      totalTicketsSold,
      recentOrders: recentTicketOrders.map((o) => ({
        _id: o._id,
        eventId: o.eventId ? { _id: o.eventId, title: financeCtx.eventMap.get(String(o.eventId)) || "Event" } : null,
        buyer: o.buyer || o.guestDetails,
        quantity: Array.isArray(o.items)
          ? o.items.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0)
          : 1,
        totalAmount: (o.totalAmount || 0) / 100,
        currency: o.currency || "NGN",
        paymentStatus: o.paymentStatus,
        status: o.paymentResolutionRequired ? "UNDER_REVIEW" : o.status,
        saleChannel: o.saleChannel || "ONLINE",
        createdAt: o.createdAt,
      })),
    };

    const completedVenueCount =
      (financeCtx.venueMoneyData.bookings || []).filter(
        (b) =>
          b.paymentStatus === "COMPLETED" &&
          !b.paymentResolutionRequired &&
          !["CANCELLED", "PENDING_REVIEW"].includes(b.status),
      ).length +
      (financeCtx.directBookings || []).filter(
        (b) => b.status !== "CANCELLED" && (b.manualFinance?.grossCollectedMinor || 0) > 0,
      ).length;
    const pendingVenueCount = (financeCtx.populatedVenueBookings || []).filter(
      (b) => b.paymentStatus === "PENDING" || b.status === "PENDING_REVIEW",
    ).length;
    const primaryVenueGrossRow = (financeCtx.venueMoneyData.currencies || []).find(
      (r) => r.currency === primaryCurrency,
    );

    const venueBookingsStats = {
      grossRevenue: Number((primaryVenueGrossRow?.grossCollections || 0).toFixed(2)),
      netPayout: Number((primaryVenueMoney?.netOrganiserEarnings || 0).toFixed(2)),
      platformFees: Number((primaryVenueGrossRow?.fees || 0).toFixed(2)),
      platformTotalReceived: Number((primaryVenueMoney?.platformTotalReceived || 0).toFixed(2)),
      directTotalReceived: Number((primaryVenueMoney?.directTotalReceived || 0).toFixed(2)),
      outstandingDirectBalance: Number((primaryVenueMoney?.outstandingDirectBalance || 0).toFixed(2)),
      pendingReviewEscrow: Number((primaryVenueMoney?.pendingReviewEscrow || 0).toFixed(2)),
      totalRefundsSent: Number((primaryVenueMoney?.totalRefundsSent || 0).toFixed(2)),
      totalRefundsOwed: Number((primaryVenueMoney?.totalRefundsOwed || 0).toFixed(2)),
      completedBookingsCount: completedVenueCount,
      pendingBookingsCount: pendingVenueCount,
      recentBookings: (financeCtx.populatedVenueBookings || []).slice(0, 20).map((b) => ({
        _id: b._id,
        eventCenter: b.eventCenter,
        buyer: b.buyer || b.guestDetails,
        amount: b.totalPrice?.amount ?? 0,
        currency: b.totalPrice?.currency || "NGN",
        paymentStatus: b.paymentStatus,
        status: b.paymentResolutionRequired ? "UNDER_REVIEW" : b.status,
        bookingUnit: b.bookingUnit,
        duration: b.duration,
        selectedDates: b.selectedDates,
        createdAt: b.createdAt,
      })),
    };

    const refCompleted = Number((referralEarningAgg[0]?.completed || 0).toFixed(2));
    const refPending = Number((referralEarningAgg[0]?.pending || 0).toFixed(2));
    const refRefunded = Number((referralEarningAgg[0]?.refunded || 0).toFixed(2));
    const refPaidOut = Number((referralPayoutAgg[0]?.paidOut || 0).toFixed(2));
    const refRequested = Number((referralPayoutAgg[0]?.requested || 0).toFixed(2));
    const refUnpaid = Math.max(0, Number((refCompleted - refPaidOut).toFixed(2)));

    // 6. Aggregate Affiliation / Referral Program
    const affiliationStats = {
      referralCode: user.referralCode || "",
      totalEarnings: refCompleted,
      pendingEarnings: refPending,
      refundedEarnings: refRefunded,
      paidOut: refPaidOut,
      requestedPayouts: refRequested,
      unpaidBalance: refUnpaid,
      referredUsersCount,
      recentReferredUsers,
      recentEarnings: referralEarnings.map((r) => ({
        _id: r._id,
        bookingReference: r.bookingReference,
        sourceType: r.sourceType,
        referredUser: r.referredUser,
        eventId: r.eventId,
        eventCenterId: r.eventCenterId,
        totalAmount: r.totalAmount,
        commissionPercentage: r.commissionPercentage,
        commissionAmount: r.commissionAmount,
        status: r.status,
        currency: r.currency || "NGN",
        createdAt: r.createdAt,
      })),
    };

    const fullUnifiedEntries = buildUnifiedLedgerEntries({
      eventBookings: financeCtx.populatedEventBookings,
      eventRefunds: financeCtx.populatedEventRefunds,
      venueBookings: financeCtx.populatedVenueBookings,
      venueRefunds: financeCtx.populatedVenueRefunds,
      manualBookings: [],
      operations: [],
      payouts: financeCtx.payoutRecords,
      expenses: financeCtx.expenses,
      eventMap: financeCtx.eventMap,
      venueNameById: financeCtx.venueNameById,
      includePayouts: false,
      includeExpenses: false,
    });
    const taxStatements = buildAnnualTaxSummary({
      entries: fullUnifiedEntries,
      payouts: financeCtx.payoutRecords,
    });

    const directRefundItems = [
      ...openEventRefunds.map((r) => ({
        _id: String(r._id),
        kind: "EVENT_REFUND",
        title: r.eventId?.title || "Event Cancellation Refund",
        buyerName: r.buyer ? `${r.buyer.firstName || ""} ${r.buyer.surname || ""}`.trim() || r.buyer.email : "Buyer",
        amount: Number(((r.amountMinor || 0) / 100).toFixed(2)),
        unpaidAmount: r.markedPaidAt ? 0 : Number(((r.amountMinor || 0) / 100).toFixed(2)),
        currency: r.currency || "NGN",
        status: r.status,
        dueAt: r.dueAt || null,
      })),
      ...openVenueRefunds.map((r) => {
        const sent = r.sentMinor ?? (r.markedPaidAt ? r.amountMinor || 0 : 0);
        const unpaid = Math.max(0, (r.amountMinor || 0) - sent);
        return {
          _id: String(r._id),
          kind: "VENUE_REFUND",
          title: r.eventCenterId?.venueName || "Venue Cancellation Refund",
          buyerName: r.buyer ? `${r.buyer.firstName || ""} ${r.buyer.surname || ""}`.trim() || r.buyer.email : "Guest",
          amount: Number(((r.amountMinor || 0) / 100).toFixed(2)),
          unpaidAmount: Number((unpaid / 100).toFixed(2)),
          currency: r.currency || "NGN",
          status: r.status,
          dueAt: r.dueAt || null,
        };
      }),
    ];

    const { bookingNetMinor } = require("../../services/eventMoney.service");
    const EVENT_READY_PAYOUT_STATUSES = new Set(["READY", "PREPARING", "SUBMITTING", "PENDING"]);
    const round2 = (v) => Math.round(Number(v || 0) * 100) / 100;
    const trackedEventBookingIds = new Set();
    let evHolding = 0;
    let evReady = 0;
    let evFrozen = 0;
    let evSettled = 0;
    let evPayoutCount = 0;

    for (const p of financeCtx.eventPayoutRecords || []) {
      if (!p || p.status === "CANCELLED") continue;
      const curr = p.currency || "NGN";
      if (curr === primaryCurrency) {
        evPayoutCount += 1;
        const major = (p.amountMinor || 0) / 100;
        if (p.status === "SUCCESS") evSettled += major;
        else if (p.status === "HOLDING") evHolding += major;
        else if (p.status === "FROZEN") evFrozen += major;
        else if (EVENT_READY_PAYOUT_STATUSES.has(p.status)) evReady += major;
      }
      for (const bid of p.bookingIds || []) {
        trackedEventBookingIds.add(String(bid));
      }
    }

    const unsyncedEventEscrowBookings = [];
    let evUnsynced = 0;
    for (const b of financeCtx.eventMoneyData.bookings || []) {
      if (b.settlementModel !== "ESCROW") continue;
      if (b.paymentStatus !== "COMPLETED" || b.status !== "ACTIVE") continue;
      if (b.paymentResolutionRequired === true || b.refund?.state) continue;
      if (trackedEventBookingIds.has(String(b._id))) continue;
      const netMinor = bookingNetMinor(b);
      if (netMinor <= 0) continue;
      const amount = round2(netMinor / 100);
      const curr = b.currency || "NGN";
      if (curr === primaryCurrency) evUnsynced += amount;
      unsyncedEventEscrowBookings.push({
        _id: String(b._id),
        eventId: String(b.eventId?._id || b.eventId || ""),
        eventTitle:
          financeCtx.eventMap?.get(String(b.eventId?._id || b.eventId)) ||
          b.eventId?.title ||
          "Event",
        paymentReference: b.paymentReference || String(b._id),
        amount,
        currency: curr,
        createdAt: b.createdAt,
      });
    }

    evHolding = round2(evHolding);
    evReady = round2(evReady);
    evFrozen = round2(evFrozen);
    evSettled = round2(evSettled);
    evUnsynced = round2(evUnsynced);

    const eventEscrowSummary = {
      currency: primaryCurrency,
      holding: evHolding,
      ready: evReady,
      frozen: evFrozen,
      settled: evSettled,
      unsynced: evUnsynced,
      totalInEscrow: round2(evHolding + evReady + evFrozen + evUnsynced),
      unsyncedCount: unsyncedEventEscrowBookings.length,
      payoutCount: evPayoutCount,
    };

    const organiserFinanceAudit = {
      primaryCurrency,
      payoutAccount: {
        hasSubaccount: Boolean(user.vendorAccountCode),
        vendorAccountCode: user.vendorAccountCode || null,
        hasBankAccount: Boolean(user.bankDetails?.accountNumber),
        bankDetails: user.bankDetails?.accountNumber
          ? {
              bankName: user.bankDetails.bankName || "",
              bankCode: user.bankDetails.bankCode || "",
              accountName: user.bankDetails.accountName || "",
              accountNumber: user.bankDetails.accountNumber || "",
            }
          : null,
      },
      totalsByCurrency,
      eventMoneyBreakdown: financeCtx.eventMoneyData.breakdown,
      venueMoneyBreakdown: financeCtx.venueMoneyData.breakdown,
      eventEscrowSummary,
      eventPayouts: (financeCtx.eventPayoutRecords || []).slice(0, 30).map((p) => ({
        _id: String(p._id),
        reference: p.settlementReference || p.reference || String(p._id),
        eventId: String(p.event?._id || p.event || ""),
        eventTitle:
          p.event?.title ||
          financeCtx.eventMap?.get(String(p.event?._id || p.event)) ||
          "Event",
        occurrence: p.occurrence ?? 0,
        amount: round2((p.amountMinor || 0) / 100),
        grossAmount: round2((p.grossMinor || 0) / 100),
        platformFee: round2((p.platformFeeMinor || 0) / 100),
        bookingCount: p.bookingCount ?? 0,
        currency: p.currency || "NGN",
        status: p.status,
        releaseEligibleAt: p.releaseEligibleAt || null,
        frozenAt: p.frozenAt || null,
        freezeReason: p.freezeReason || null,
        hasReceipt: Boolean(p.receipt?.uploadedAt),
        settledAt: p.settledAt || null,
        createdAt: p.createdAt,
      })),
      unsyncedEventEscrowBookings,
      venuePayoutSummary,
      venuePayouts: (financeCtx.payoutRecords || []).slice(0, 30).map((p) => ({
        _id: String(p._id),
        reference: p.settlementReference || p.reference || String(p._id),
        venueName: p.booking?.eventCenter?.venueName || "Venue Booking",
        amount: Number(((p.amountMinor || 0) / 100).toFixed(2)),
        currency: p.currency || "NGN",
        status: p.status,
        hasReceipt: Boolean(p.receipt?.uploadedAt),
        settledAt: p.settledAt || null,
        createdAt: p.createdAt,
      })),
      directRefundObligations: {
        openCount: directRefundItems.length,
        overdueOrDisputedCount: directRefundItems.filter((i) =>
          ["OVERDUE", "DISPUTED"].includes(i.status),
        ).length,
        totalUnpaidAmount: Number(
          directRefundItems.reduce((s, i) => s + i.unpaidAmount, 0).toFixed(2),
        ),
        items: directRefundItems.slice(0, 20),
      },
      expenses: {
        activeCount: financeCtx.expenses.length,
        deletedCount: allExpensesWithDeleted.filter((e) => e.isDeleted).length,
        recent: allExpensesWithDeleted.map((e) => ({
          _id: String(e._id),
          title: e.title,
          category: e.category,
          listingType: e.listingType,
          listingTitle: e.listingTitle || "General",
          vendorName: e.vendorName || "",
          paymentMethod: e.paymentMethod || "",
          reference: e.reference || "",
          amount: Number(((e.amountMinor || 0) / 100).toFixed(2)),
          currency: e.currency || "NGN",
          incurredAt: e.incurredAt || e.createdAt,
          isDeleted: Boolean(e.isDeleted),
          deletedReason: e.deletedReason || "",
        })),
      },
      taxStatements,
      totalLedgerCount: fullUnifiedEntries.length,
    };

    // 7. Aggregate Ticket Scans & Check-In Analytics
    const [venueScansPerformedCount, totalEventScansCount, attendeeEventScansCount, totalEventTicketsIssued, attendeeVenueScansCount] = await Promise.all([
      EventCenterBooking.countDocuments({
        "checkIn.checkedInBy": userObjectId,
        "checkIn.isCheckedIn": true,
      }),
      UserEventTicket.countDocuments({
        "checkIn.checkedInBy": userObjectId,
        "checkIn.isCheckedIn": true,
      }),
      organisedEventIds.length
        ? UserEventTicket.countDocuments({
            eventId: { $in: organisedEventIds },
            "checkIn.isCheckedIn": true,
          })
        : 0,
      organisedEventIds.length
        ? UserEventTicket.countDocuments({
            eventId: { $in: organisedEventIds },
          })
        : 0,
      organisedCenterIds.length
        ? EventCenterBooking.countDocuments({
            eventCenter: { $in: organisedCenterIds },
            "checkIn.isCheckedIn": true,
          })
        : 0,
    ]);

    const totalScansPerformed = totalEventScansCount + venueScansPerformedCount;
    const userTicketsCheckedInCount = userTicketsOwned.filter((t) => t.checkIn?.isCheckedIn || t.status === "REDEEMED").length;

    const ticketScansStats = {
      scansPerformedCount: totalScansPerformed,
      attendeeEventScansCount,
      totalEventTicketsIssued,
      attendeeVenueScansCount,
      userTicketsOwnedCount: userTicketsOwned.length,
      userTicketsCheckedInCount,
      recentScansPerformed: scansPerformed.map((s) => ({
        _id: s._id,
        ticketNumber: s.ticketNumber,
        ticketName: s.ticketName,
        eventId: s.eventId,
        attendee: s.owner,
        checkedInAt: s.checkIn?.checkedInAt || s.createdAt,
        method: s.checkIn?.method || "QR",
      })),
      userTickets: userTicketsOwned.map((t) => ({
        _id: t._id,
        ticketNumber: t.ticketNumber,
        ticketName: t.ticketName,
        status: t.status,
        eventId: t.eventId,
        isCheckedIn: Boolean(t.checkIn?.isCheckedIn || t.status === "REDEEMED"),
        checkedInAt: t.checkIn?.checkedInAt,
        price: t.ticketSnapshot?.price,
        createdAt: t.createdAt,
      })),
    };

    // 8. Annotate user's events and venues with roles
    const annotatedEvents = events.map((event) => {
      const isCreator = String(event.createdBy?._id || event.createdBy) === userObjectIdStr;
      const isCo = Array.isArray(event.coOrganisers) && event.coOrganisers.some((co) => String(co?._id || co) === userObjectIdStr);
      return {
        ...event,
        userRole: isCreator ? "Creator" : isCo ? "Co-organiser" : "Staff",
      };
    });

    const annotatedEventCenters = eventCenters.map((center) => {
      const isCreator = String(center.createdBy?._id || center.createdBy) === userObjectIdStr;
      const isCo = Array.isArray(center.coOrganisers) && center.coOrganisers.some((co) => String(co?._id || co) === userObjectIdStr);
      return {
        ...center,
        userRole: isCreator ? "Owner" : isCo ? "Co-manager" : "Staff",
      };
    });

    // 9. High-level Summary Metrics (redact financial figures unless caller has finance/audit/super role)
    const callerRoles = (req.managementStaff?.roles || req.user?.roles || []).map((r) =>
      String(r).toLowerCase(),
    );
    const canViewFinancials =
      !req.managementStaff?.dataRestrictions?.includes("financial_data") &&
      callerRoles.some((r) =>
        [
          "admin",
          "super_admin",
          "superadmin",
          "compliance_auditor",
          "auditor",
          "finance_admin",
          "finance_manager",
          "finance",
          "finance_ops",
        ].includes(r),
      );

    const summary = {
      dayJoined: user.createdAt,
      lastLoginAt: user.lastLoginAt,
      isActive: user.isActive,
      authProvider: user.authProvider || "local",
      isEmailVerified: user.isEmailVerified,
      isPhoneVerified: user.isPhoneVerified,
      isIdentityVerified: user.isIdentityVerified,
      totalEventsOrganised: annotatedEvents.length,
      totalEventCentersOwned: annotatedEventCenters.length,
      totalTicketSalesRevenue: canViewFinancials ? ticketSalesStats.grossRevenue : 0,
      totalTicketSalesNet: canViewFinancials ? ticketSalesStats.netPayout : 0,
      totalTicketsSold: ticketSalesStats.totalTicketsSold,
      totalVenueBookingRevenue: canViewFinancials ? venueBookingsStats.grossRevenue : 0,
      totalVenueBookingNet: canViewFinancials ? venueBookingsStats.netPayout : 0,
      totalVenueBookingsCount: venueBookingsStats.completedBookingsCount,
      totalReferralEarnings: canViewFinancials ? affiliationStats.totalEarnings : 0,
      totalReferredUsers: affiliationStats.referredUsersCount,
      totalScansPerformed: ticketScansStats.scansPerformedCount,
      totalAttendeeScansReceived: attendeeEventScansCount + attendeeVenueScansCount,
    };

    res.status(200).json({
      success: true,
      data: {
        user,
        summary,
        events: annotatedEvents,
        eventCenters: annotatedEventCenters,
        earnings: canViewFinancials
          ? {
              ticketSales: ticketSalesStats,
              venueBookings: venueBookingsStats,
              affiliation: affiliationStats,
              organiserFinanceAudit,
            }
          : null,
        ticketScans: ticketScansStats,
        customerActivity: {
          eventBookings: customerEventBookings,
          venueBookings: customerVenueBookings,
        },
        auditLogs,
        // Legacy compatibility properties
        eventBookings: customerEventBookings,
        venueBookings: customerVenueBookings,
      },
    });
  } catch (error) {
    console.error("[ADMIN GET USER DETAILS ERROR]", error);
    res
      .status(500)
      .json({ success: false, message: "Server error fetching user details" });
  }
};

const updateUserStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { isActive, reason } = req.body;

    if (!mongoose.isValidObjectId(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid user ID" });
    }

    if (typeof isActive !== "boolean") {
      return res
        .status(400)
        .json({ success: false, message: "isActive boolean is required" });
    }

    if (!isActive && !reason?.trim()) {
      return res.status(400).json({
        success: false,
        message: "A suspension reason is required",
      });
    }

    if (!isActive && String(id) === String(req.user?.id)) {
      return res.status(400).json({
        success: false,
        message: "You cannot suspend your own account",
      });
    }

    const user = await User.findById(id);
    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }

    const previousValue = { isActive: user.isActive };
    user.isActive = isActive;
    if (!isActive) {
      user.refreshToken = "";
      user.merchantRefreshToken = "";
      user.$inc("sessionVersion", 1);
    }
    await user.save();

    await recordAdminAction({
      req,
      action: isActive ? "USER_REACTIVATED" : "USER_SUSPENDED",
      targetType: "User",
      targetId: user._id,
      previousValue,
      newValue: { isActive },
      metadata: { reason },
    });

    res.status(200).json({
      success: true,
      message: isActive ? "User reactivated" : "User suspended",
      data: { user: { id: user._id, isActive: user.isActive } },
    });
  } catch (error) {
    console.error("[ADMIN UPDATE USER STATUS ERROR]", error);
    res
      .status(500)
      .json({ success: false, message: "Server error updating user status" });
  }
};

const updateUserMerchantStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status, reason } = req.body;

    if (!mongoose.isValidObjectId(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid user ID" });
    }

    if (!["ACTIVE", "SUSPENDED"].includes(status)) {
      return res
        .status(400)
        .json({ success: false, message: "status must be ACTIVE or SUSPENDED" });
    }

    if (status === "SUSPENDED" && !reason?.trim()) {
      return res.status(400).json({
        success: false,
        message: "A suspension reason is required",
      });
    }

    if (status === "SUSPENDED" && String(id) === String(req.user?.id)) {
      return res.status(400).json({
        success: false,
        message: "You cannot suspend your own merchant access",
      });
    }

    const user = await User.findById(id);
    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }

    if (!Array.isArray(user.roles) || !user.roles.includes("merchant")) {
      return res.status(400).json({
        success: false,
        message: "This user does not have a merchant account",
      });
    }

    const existingProfile =
      typeof user.merchantProfile?.toObject === "function"
        ? user.merchantProfile.toObject()
        : { ...(user.merchantProfile || {}) };
    const previousValue = {
      merchantStatus: existingProfile.status || "ACTIVE",
    };

    user.merchantProfile = {
      ...existingProfile,
      status,
    };
    if (status === "SUSPENDED") {
      user.merchantRefreshToken = "";
    }
    await user.save();

    await recordAdminAction({
      req,
      action:
        status === "SUSPENDED" ? "MERCHANT_SUSPENDED" : "MERCHANT_REACTIVATED",
      targetType: "User",
      targetId: user._id,
      previousValue,
      newValue: { merchantStatus: status },
      metadata: { reason: reason?.trim() || null },
    });

    return res.status(200).json({
      success: true,
      message:
        status === "SUSPENDED"
          ? "Merchant access suspended"
          : "Merchant access reactivated",
      data: {
        user: {
          id: user._id,
          merchantProfile: user.merchantProfile,
        },
      },
    });
  } catch (error) {
    console.error("[ADMIN UPDATE MERCHANT STATUS ERROR]", error);
    return res.status(500).json({
      success: false,
      message: "Server error updating merchant status",
    });
  }
};

const updateUserVerification = async (req, res) => {
  try {
    const { id } = req.params;
    const { isEmailVerified, isPhoneVerified, isIdentityVerified } = req.body;

    if (!mongoose.isValidObjectId(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid user ID" });
    }

    if (
      ![isEmailVerified, isPhoneVerified, isIdentityVerified].some(
        (value) => typeof value === "boolean",
      )
    ) {
      return res.status(400).json({
        success: false,
        message: "At least one verification field is required",
      });
    }

    const user = await User.findById(id);
    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }

    const previousValue = {
      isEmailVerified: user.isEmailVerified,
      isPhoneVerified: user.isPhoneVerified,
      isIdentityVerified: user.isIdentityVerified,
    };

    if (typeof isEmailVerified === "boolean") {
      user.isEmailVerified = isEmailVerified;
      user.emailVerifiedAt = isEmailVerified ? new Date() : null;
    }
    if (typeof isPhoneVerified === "boolean") {
      user.isPhoneVerified = isPhoneVerified;
      user.phoneVerifiedAt = isPhoneVerified ? new Date() : null;
    }
    if (typeof isIdentityVerified === "boolean") {
      user.isIdentityVerified = isIdentityVerified;
    }

    await user.save();

    if (typeof isIdentityVerified === "boolean") {
      if (!isIdentityVerified) {
        const IdentityVerification = require("../../models/client/identityVerification.schema");
        await IdentityVerification.updateMany(
          { userId: user._id, status: "approved" },
          { $set: { status: "superseded", supersededAt: new Date() } },
        );
      }
      const { syncUserListingsCompliance } = require("../../services/listingComplianceSync.service");
      await syncUserListingsCompliance(user._id, { throwOnError: true });
    }

    await recordAdminAction({
      req,
      action: "USER_VERIFICATION_UPDATED",
      targetType: "User",
      targetId: user._id,
      previousValue,
      newValue: {
        isEmailVerified: user.isEmailVerified,
        isPhoneVerified: user.isPhoneVerified,
        isIdentityVerified: user.isIdentityVerified,
      },
    });

    res.status(200).json({ success: true, message: "Verification updated" });
  } catch (error) {
    console.error("[ADMIN UPDATE USER VERIFICATION ERROR]", error);
    res
      .status(500)
      .json({ success: false, message: "Server error updating verification" });
  }
};

const updateUserLegalIdentity = async (req, res) => {
  try {
    const { id } = req.params;
    const { firstName, surname, dob, reason, requireReverification } = req.body || {};

    if (!mongoose.isValidObjectId(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid user ID" });
    }

    if (typeof firstName !== "string" || !firstName.trim()) {
      return res
        .status(400)
        .json({ success: false, message: "Legal first name is required" });
    }

    if (typeof surname !== "string" || !surname.trim()) {
      return res
        .status(400)
        .json({ success: false, message: "Legal surname is required" });
    }

    if (typeof reason !== "string" || reason.trim().length < 5) {
      return res.status(400).json({
        success: false,
        message: "Provide an audit reason (at least 5 characters) for changing legal identity details",
      });
    }

    let parsedDob;
    if (dob !== undefined) {
      if (dob === null || dob === "") {
        parsedDob = null;
      } else {
        parsedDob = new Date(dob);
        if (Number.isNaN(parsedDob.getTime())) {
          return res
            .status(400)
            .json({ success: false, message: "Invalid date of birth" });
        }
      }
    }

    const user = await User.findById(id);
    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }

    const nextFirstName = firstName.trim();
    const nextSurname = surname.trim();
    const currDobMs = user.dob ? new Date(user.dob).getTime() : null;
    const nextDobMs =
      parsedDob === undefined
        ? currDobMs
        : parsedDob === null
          ? null
          : parsedDob.getTime();

    const changed =
      nextFirstName !== (user.firstName || "").trim() ||
      nextSurname !== (user.surname || "").trim() ||
      currDobMs !== nextDobMs;

    if (!changed) {
      return res.status(400).json({
        success: false,
        message: "Enter a changed legal name or date of birth",
      });
    }

    const shouldReverify = requireReverification !== false;
    const payoutUnlinked = false;

    const previousValue = {
      firstName: user.firstName,
      surname: user.surname,
      dob: user.dob || null,
      isIdentityVerified: user.isIdentityVerified,
    };

    user.firstName = nextFirstName;
    user.surname = nextSurname;
    if (parsedDob !== undefined) {
      user.dob = parsedDob;
    }
    if (shouldReverify) {
      user.isIdentityVerified = false;
    }

    await user.save();

    if (shouldReverify) {
      const IdentityVerification = require("../../models/client/identityVerification.schema");
      await IdentityVerification.updateMany(
        { userId: user._id, status: { $in: ["pending", "approved"] } },
        { $set: { status: "superseded", supersededAt: new Date() } },
      );
    }

    if (shouldReverify) {
      const { syncUserListingsCompliance } = require("../../services/listingComplianceSync.service");
      await syncUserListingsCompliance(user._id, { throwOnError: true });
    }

    await recordAdminAction({
      req,
      action: "USER_LEGAL_IDENTITY_UPDATED",
      targetType: "User",
      targetId: user._id,
      previousValue,
      newValue: {
        firstName: user.firstName,
        surname: user.surname,
        dob: user.dob || null,
        isIdentityVerified: user.isIdentityVerified,
      },
      metadata: {
        reason: reason.trim(),
        requireReverification: shouldReverify,
        payoutUnlinked,
      },
    });

    try {
      const {
        notifyLegalIdentityUpdated,
      } = require("../../services/notification/notification.service");
      await notifyLegalIdentityUpdated({
        userId: user._id,
        fullName: `${user.firstName} ${user.surname}`.trim(),
        requireReverification: shouldReverify,
        payoutUnlinked,
      });
    } catch (notifErr) {
      console.error("[LEGAL IDENTITY NOTIFICATION ERROR]", notifErr);
    }

    const messageParts = [
      shouldReverify
        ? "Legal identity updated and KYC verification reset."
        : "Legal identity updated.",
    ];

    res.status(200).json({
      success: true,
      message: messageParts.join(" "),
      data: {
        user: {
          id: user._id,
          firstName: user.firstName,
          surname: user.surname,
          dob: user.dob,
          isIdentityVerified: user.isIdentityVerified,
        },
        payoutUnlinked,
      },
    });
  } catch (error) {
    console.error("[ADMIN UPDATE USER LEGAL IDENTITY ERROR]", error);
    res.status(500).json({
      success: false,
      message: "Server error updating legal identity",
    });
  }
};

const getAdminOrganiserFinanceLedger = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid user ID" });
    }
    const exists = await User.exists({ _id: id });
    if (!exists) {
      return res.status(404).json({ success: false, message: "User not found" });
    }
    const ctx = await loadOrganiserFinanceContext(id, {
      populateCustomers: true,
      includeManualBookings: false,
    });
    const includePayouts =
      req.query.includePayouts !== "false" ||
      String(req.query.category || "").toUpperCase() === "PAYOUTS";
    const includeExpenses = false;

    const allEntries = buildUnifiedLedgerEntries({
      eventBookings: ctx.populatedEventBookings,
      eventRefunds: ctx.populatedEventRefunds,
      venueBookings: ctx.populatedVenueBookings,
      venueRefunds: ctx.populatedVenueRefunds,
      manualBookings: [],
      operations: [],
      payouts: ctx.payoutRecords,
      expenses: ctx.expenses,
      eventMap: ctx.eventMap,
      venueNameById: ctx.venueNameById,
      includePayouts,
      includeExpenses,
    });

    const filtered = filterLedgerEntries(allEntries, req.query);
    const summary = summarizeLedgerEntries(filtered);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
    const skip = (page - 1) * limit;

    return res.status(200).json({
      success: true,
      data: {
        entries: filtered.slice(skip, skip + limit),
        summary,
        pagination: {
          total: filtered.length,
          page,
          limit,
          pages: Math.ceil(filtered.length / limit),
        },
      },
    });
  } catch (error) {
    console.error("[ADMIN ORGANISER FINANCE LEDGER ERROR]", error);
    return res
      .status(500)
      .json({ success: false, message: "Could not load organiser financial ledger" });
  }
};

const exportAdminOrganiserFinanceLedgerCsv = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid user ID" });
    }
    const exists = await User.exists({ _id: id });
    if (!exists) {
      return res.status(404).json({ success: false, message: "User not found" });
    }
    const ctx = await loadOrganiserFinanceContext(id, {
      populateCustomers: true,
      includeManualBookings: false,
    });
    const allEntries = buildUnifiedLedgerEntries({
      eventBookings: ctx.populatedEventBookings,
      eventRefunds: ctx.populatedEventRefunds,
      venueBookings: ctx.populatedVenueBookings,
      venueRefunds: ctx.populatedVenueRefunds,
      manualBookings: [],
      operations: [],
      payouts: ctx.payoutRecords,
      expenses: ctx.expenses,
      eventMap: ctx.eventMap,
      venueNameById: ctx.venueNameById,
      includePayouts: req.query.includePayouts !== "false",
      includeExpenses: false,
    });
    const filtered = filterLedgerEntries(allEntries, req.query);
    const csv = formatLedgerCsv(filtered);

    await recordAdminAction({
      req,
      action: "EXPORT_ORGANISER_FINANCE_LEDGER",
      targetType: "User",
      targetId: id,
      metadata: { count: filtered.length, filters: req.query },
    });

    const dateStamp = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="munasaba_organiser_ledger_${id}_${dateStamp}.csv"`,
    );
    res.setHeader("Cache-Control", "no-store");
    return res.send(csv);
  } catch (error) {
    console.error("[ADMIN EXPORT ORGANISER LEDGER CSV ERROR]", error);
    return res
      .status(500)
      .json({ success: false, message: "Could not export organiser ledger CSV" });
  }
};

module.exports = {
  getUsers,
  getUserDetails,
  getAdminOrganiserFinanceLedger,
  exportAdminOrganiserFinanceLedgerCsv,
  updateUserStatus,
  updateUserMerchantStatus,
  updateUserVerification,
  updateUserLegalIdentity,
};
