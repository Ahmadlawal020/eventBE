const User = require("../../models/client/user.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const EventCenterRefund = require("../../models/client/eventCenterRefund.schema");
const CoOrganiserInvitation = require("../../models/client/coOrganiserInvitation.schema");
const EventBooking = require("../../models/client/eventBooking.schema");
const EventRefund = require("../../models/client/eventRefund.schema");
const VenuePayout = require("../../models/client/venuePayout.schema");
const OrganiserExpense = require("../../models/client/organiserExpense.schema");
const { getPaymentGateway } = require("../../services/payment");
const { loadEventMoney } = require("../../services/eventMoney.service");
const { loadVenueMoney } = require("../../services/venueMoney.service");
const { venueFinanceSummary } = require("../../services/venueFinanceSummary.service");
const { getManualBookings } = require("../../services/manualBookingRead.service");
const { financialEvents } = require("../../services/eventFinanceAccess.service");
const {
  buildUnifiedLedgerEntries,
  filterLedgerEntries,
  summarizeLedgerEntries,
  buildAnnualTaxSummary,
  formatLedgerCsv,
  generateTaxStatementPDF,
} = require("../../services/financeLedger.service");
const bcrypt = require("bcrypt");
const mongoose = require("mongoose");

const gateway = getPaymentGateway();

/**
 * Shared loader for organiser financial context (owned + VIEW_FINANCES / ALL_ACCESS
 * co-organiser events and venues, bookings, refunds, operations, payouts, expenses).
 */
async function loadOrganiserFinanceContext(userId, { populateCustomers = false } = {}) {
  const userObjectId = new mongoose.Types.ObjectId(userId);
  const [user, userEvents, candidateVenues] = await Promise.all([
    User.findById(userId).select("firstName surname fullName email bankDetails vendorAccountCode").lean(),
    financialEvents(userObjectId),
    EventCenter.find({
      $or: [{ createdBy: userObjectId }, { coOrganisers: userObjectId }],
    })
      .select("_id venueName status createdBy availability basePrice images location createdAt updatedAt")
      .lean(),
  ]);

  const venueInvites = candidateVenues.some((v) => String(v.createdBy) !== String(userId))
    ? await CoOrganiserInvitation.find({
        coOrganiser: userObjectId,
        status: "ACCEPTED",
        permissions: { $in: ["VIEW_FINANCES", "ALL_ACCESS"] },
      })
        .select("host listings")
        .lean()
    : [];

  const ownedVenues = candidateVenues.filter((v) => {
    if (String(v.createdBy) === String(userId)) return true;
    return venueInvites.some(
      (inv) =>
        String(inv.host) === String(v.createdBy) &&
        (inv.listings || []).some((l) => String(l.listingId) === String(v._id)),
    );
  });

  const eventIds = userEvents.map((e) => e._id);
  const eventMap = new Map(userEvents.map((e) => [String(e._id), e.title]));
  const financeVenueIds = ownedVenues.map((v) => v._id);
  const venueNameById = new Map(ownedVenues.map((v) => [String(v._id), v.venueName || "Event Venue"]));
  const venueMatch =
    financeVenueIds.length > 0
      ? { $or: [{ organiser: userObjectId }, { eventCenter: { $in: financeVenueIds } }] }
      : { organiser: userObjectId };

  const expenseOr = [{ organiser: userObjectId }];
  if (eventIds.length > 0) expenseOr.push({ listingType: "Event", listingId: { $in: eventIds } });
  if (financeVenueIds.length > 0) expenseOr.push({ listingType: "EventCenter", listingId: { $in: financeVenueIds } });

  const [directBookings, eventMoneyData, venueBookingsForPayout, expenses] = await Promise.all([
    getManualBookings(ownedVenues),
    loadEventMoney(eventIds),
    financeVenueIds.length > 0
      ? EventCenterBooking.find(venueMatch).select("_id").lean()
      : [],
    OrganiserExpense.find({ isDeleted: false, $or: expenseOr })
      .sort({ incurredAt: -1 })
      .lean(),
  ]);

  const venueBookingIds = venueBookingsForPayout.map((b) => b._id);
  const payoutQuery =
    venueBookingIds.length > 0
      ? { $or: [{ organiser: userObjectId }, { booking: { $in: venueBookingIds } }] }
      : { organiser: userObjectId };

  const [venueMoneyData, payoutRecords] = await Promise.all([
    loadVenueMoney(financeVenueIds, directBookings),
    VenuePayout.find(payoutQuery)
      .populate({
        path: "booking",
        select: "eventCenter ticketNumber",
        populate: { path: "eventCenter", select: "venueName" },
      })
      .sort({ createdAt: -1 })
      .lean(),
  ]);

  let populatedVenueBookings = venueMoneyData.bookings || [];
  let populatedEventBookings = eventMoneyData.bookings || [];
  let populatedVenueRefunds = venueMoneyData.refunds || [];
  let populatedEventRefunds = eventMoneyData.refunds || [];

  if (populateCustomers) {
    const [vb, eb, vr, er] = await Promise.all([
      financeVenueIds.length > 0
        ? EventCenterBooking.find(venueMatch)
            .populate("eventCenter", "venueName")
            .populate("buyer", "firstName surname fullName email")
            .sort({ createdAt: -1 })
            .lean()
        : [],
      eventIds.length > 0
        ? EventBooking.find({ eventId: { $in: eventIds } })
            .populate("buyer", "firstName surname fullName email")
            .sort({ createdAt: -1 })
            .lean()
        : [],
      financeVenueIds.length > 0
        ? EventCenterRefund.find({
            $or: [{ organiser: userObjectId }, { eventCenterId: { $in: financeVenueIds } }],
            $and: [
              {
                $or: [
                  { markedPaidAt: { $type: "date" } },
                  { "installments.0": { $exists: true } },
                  { status: "CONFIRMED_BY_BUYER" },
                ],
              },
            ],
          })
            .select("eventCenterId buyer amountMinor sentMinor confirmedMinor installments currency markedPaidAt confirmedAt status organiserReference createdAt")
            .populate("eventCenterId", "venueName")
            .populate("buyer", "firstName surname fullName email")
            .sort({ updatedAt: -1 })
            .lean()
        : [],
      eventIds.length > 0
        ? EventRefund.find({
            eventId: { $in: eventIds },
            markedPaidAt: { $type: "date" },
          })
            .select("eventId buyer amountMinor currency markedPaidAt confirmedAt status organiserReference")
            .populate("eventId", "title")
            .populate("buyer", "firstName surname fullName email")
            .sort({ markedPaidAt: -1 })
            .lean()
        : [],
    ]);
    populatedVenueBookings = vb;
    populatedEventBookings = eb;
    populatedVenueRefunds = vr;
    populatedEventRefunds = er;
  }

  return {
    user,
    userObjectId,
    userEvents,
    ownedVenues,
    eventIds,
    financeVenueIds,
    eventMap,
    venueNameById,
    venueMatch,
    directBookings,
    eventMoneyData,
    venueMoneyData,
    payoutRecords,
    expenses,
    populatedVenueBookings,
    populatedEventBookings,
    populatedVenueRefunds,
    populatedEventRefunds,
  };
}

function combineCurrencyTotals(eventBreakdown = [], venueBreakdown = [], expenses = []) {
  const map = new Map();
  const get = (currency) => {
    const code = currency || "NGN";
    if (!map.has(code)) {
      map.set(code, {
        currency: code,
        ticketNetEarnings: 0,
        venueNetEarnings: 0,
        totalNetEarnings: 0,
        totalRefundsSent: 0,
        totalRefundsOwed: 0,
        totalExpenses: 0,
        netProfit: 0,
      });
    }
    return map.get(code);
  };

  for (const row of eventBreakdown) {
    const r = get(row.currency);
    r.ticketNetEarnings += Number(row.netEventEarnings || 0);
    r.totalRefundsSent += Number(row.refundsSent || 0);
    r.totalRefundsOwed += Number(row.refundsOwed || 0);
  }
  for (const row of venueBreakdown) {
    const r = get(row.currency);
    r.venueNetEarnings += Number(row.netOrganiserEarnings || 0);
    r.totalRefundsSent += Number(row.totalRefundsSent || 0);
    r.totalRefundsOwed += Number(row.totalRefundsOwed || 0);
  }
  for (const exp of expenses) {
    if (exp.isDeleted) continue;
    const r = get(exp.currency);
    r.totalExpenses += (exp.amountMinor || 0) / 100;
  }

  return [...map.values()].map((r) => {
    const totalNet = r.ticketNetEarnings + r.venueNetEarnings;
    return {
      currency: r.currency,
      ticketNetEarnings: Number(r.ticketNetEarnings.toFixed(2)),
      venueNetEarnings: Number(r.venueNetEarnings.toFixed(2)),
      totalNetEarnings: Number(totalNet.toFixed(2)),
      totalRefundsSent: Number(r.totalRefundsSent.toFixed(2)),
      totalRefundsOwed: Number(r.totalRefundsOwed.toFixed(2)),
      totalExpenses: Number(r.totalExpenses.toFixed(2)),
      netProfit: Number((totalNet - r.totalExpenses).toFixed(2)),
    };
  });
}

/**
 * @desc    Get finance stats, balance, weekly trends, and recent transactions
 * @route   GET /api/finance-dashboard/stats
 * @access  Private
 */
const getFinanceStats = async (req, res) => {
  const userId = req.user.id;

  try {
    const ctx = await loadOrganiserFinanceContext(userId, { populateCustomers: true });
    const {
      user,
      userEvents,
      ownedVenues,
      eventMap,
      venueNameById,
      directBookings,
      eventMoneyData,
      venueMoneyData,
      payoutRecords,
      expenses,
      populatedVenueBookings,
      populatedEventBookings,
      populatedVenueRefunds,
      populatedEventRefunds,
    } = ctx;

    // Date boundaries for analytics
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const dayOfWeek = now.getDay();
    const distanceToMonday = (dayOfWeek + 6) % 7;
    const startOfWeek = new Date(now.getFullYear(), now.getMonth(), now.getDate() - distanceToMonday);
    startOfWeek.setHours(0, 0, 0, 0);
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const venueFinance = venueFinanceSummary(payoutRecords, directBookings);
    const totalsByCurrency = combineCurrencyTotals(
      eventMoneyData.breakdown,
      venueMoneyData.breakdown,
      expenses,
    );

    const primaryCurrency =
      totalsByCurrency.find((r) => r.currency === "NGN")?.currency ||
      totalsByCurrency[0]?.currency ||
      "NGN";

    const moneyForCurrency = (rows = [], field = "netReceipts") =>
      rows.find((r) => r.currency === primaryCurrency)?.[field] || 0;

    const primaryVenueBreakdown = venueMoneyData.breakdown.find((r) => r.currency === primaryCurrency);
    const primaryEventBreakdown = eventMoneyData.breakdown.find((r) => r.currency === primaryCurrency);
    const primaryCombined = totalsByCurrency.find((r) => r.currency === primaryCurrency) || {
      ticketNetEarnings: 0,
      venueNetEarnings: 0,
      totalNetEarnings: 0,
      totalExpenses: 0,
      netProfit: 0,
      totalRefundsOwed: 0,
      totalRefundsSent: 0,
    };

    const venueTotalRevenue =
      primaryVenueBreakdown?.netOrganiserEarnings ?? moneyForCurrency(venueMoneyData.currencies);
    const ticketTotalRevenue = primaryEventBreakdown?.netEventEarnings ?? 0;
    const totalEarnings = Number((venueTotalRevenue + ticketTotalRevenue).toFixed(2));
    const totalExpenses = primaryCombined.totalExpenses;
    const netProfit = Number((totalEarnings - totalExpenses).toFixed(2));

    const venueMonthRev = moneyForCurrency(venueMoneyData.period(startOfMonth, now));
    const venueWeekRev = moneyForCurrency(venueMoneyData.period(startOfWeek, now));
    const venueTodayRev = moneyForCurrency(venueMoneyData.period(startOfToday, now));

    const ticketMonthRev = moneyForCurrency(eventMoneyData.period(startOfMonth, now));
    const ticketWeekRev = moneyForCurrency(eventMoneyData.period(startOfWeek, now));
    const ticketTodayRev = moneyForCurrency(eventMoneyData.period(startOfToday, now));

    const thisMonthEarnings = Number((venueMonthRev + ticketMonthRev).toFixed(2));
    const thisWeekEarnings = Number((venueWeekRev + ticketWeekRev).toFixed(2));
    const todayEarnings = Number((venueTodayRev + ticketTodayRev).toFixed(2));

    const primaryPayoutSummary = venueFinance.find((row) => row.currency === primaryCurrency);
    const pendingPayouts = primaryPayoutSummary?.pendingPayouts || 0;

    // Weekly Trends (Mon - Sun for current week, cash-basis across events + venues)
    const dayNames = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
    const weeklyTrends = [];

    for (let i = 0; i < 7; i++) {
      const dayDate = new Date(startOfWeek);
      dayDate.setDate(startOfWeek.getDate() + i);
      const dayEnd = new Date(dayDate);
      dayEnd.setDate(dayDate.getDate() + 1);
      const endMs = new Date(dayEnd.getTime() - 1);

      const dayVenueSum = moneyForCurrency(venueMoneyData.period(dayDate, endMs));
      const dayTicketSum = moneyForCurrency(eventMoneyData.period(dayDate, endMs));
      const dayTotal = Number((dayVenueSum + dayTicketSum).toFixed(2));

      const symbol = primaryCurrency === "NGN" ? "₦" : `${primaryCurrency} `;
      let formattedVal = `${symbol}0`;
      if (Math.abs(dayTotal) >= 1000000) {
        formattedVal = `${dayTotal < 0 ? "-" : ""}${symbol}${(Math.abs(dayTotal) / 1000000).toFixed(1)}M`;
      } else if (Math.abs(dayTotal) >= 1000) {
        formattedVal = `${dayTotal < 0 ? "-" : ""}${symbol}${Math.round(Math.abs(dayTotal) / 1000)}k`;
      } else if (dayTotal !== 0) {
        formattedVal = `${dayTotal < 0 ? "-" : ""}${symbol}${Math.abs(dayTotal)}`;
      }

      weeklyTrends.push({
        day: dayNames[i],
        date: dayDate.toISOString(),
        rawAmount: dayTotal,
        value: formattedVal,
      });
    }

    // Build full unified ledger (preview top 30 here, full paginated history at GET /ledger)
    const fullLedger = buildUnifiedLedgerEntries({
      eventBookings: populatedEventBookings,
      eventRefunds: populatedEventRefunds,
      venueBookings: populatedVenueBookings,
      venueRefunds: populatedVenueRefunds,
      manualBookings: directBookings,
      operations: venueMoneyData.allOperations || [],
      payouts: payoutRecords,
      expenses,
      eventMap,
      venueNameById,
      includePayouts: false,
      includeExpenses: false,
    });

    const payoutHistory = payoutRecords
      .filter((p) => p.status !== "CANCELLED")
      .map((p) => {
        const venueTitle = p.booking?.eventCenter?.venueName || "Venue booking";
        const normalizedStatus =
          p.status === "SUCCESS"
            ? "COMPLETED"
            : p.status === "FAILED" || p.status === "NEEDS_ATTENTION"
              ? "FAILED"
              : "PENDING";
        return {
          id: String(p._id),
          title: `Bank Payout - ${venueTitle}`,
          category: "VENUE_PAYOUT",
          date: p.updatedAt || p.createdAt,
          amount: (p.amountMinor || 0) / 100,
          currency: p.currency || "NGN",
          type: "out",
          status: normalizedStatus,
          rawStatus: p.status,
          reference: p.reference || `PAY_${String(p._id).slice(-6)}`,
        };
      });

    const refundOutflows = [
      ...populatedVenueRefunds.map((r) => ({
        id: String(r._id),
        title: "Cancellation Refund - " + (r.eventCenterId?.venueName || "Venue booking"),
        category: "VENUE_REFUND",
        subCategory: "CANCELLATION_REFUND",
        date: r.markedPaidAt,
        amount: (r.sentMinor ?? r.amountMinor ?? 0) / 100,
        currency: r.currency || "NGN",
        type: "out",
        status: r.status,
        reference: r.organiserReference || "DIRECT-" + r._id,
      })),
      ...populatedEventRefunds.map((r) => ({
        id: `ev-ref-${r._id}`,
        title: "Event Refund - " + (r.eventId?.title || "Event"),
        category: "EVENT_REFUND",
        subCategory: "EVENT_CANCELLATION_REFUND",
        date: r.markedPaidAt,
        amount: (r.amountMinor || 0) / 100,
        currency: r.currency || "NGN",
        type: "out",
        status: r.status,
        reference: r.organiserReference || "EVREF-" + r._id,
      })),
    ];

    const completedTicketOrders = eventMoneyData.breakdown.reduce(
      (sum, row) => sum + (row.completedOrdersCount || 0),
      0,
    );
    const completedVenueBookings =
      (venueMoneyData.bookings || []).filter((b) => b.paymentStatus === "COMPLETED").length +
      directBookings.filter((b) => b.status !== "CANCELLED" && (b.manualFinance?.grossCollectedMinor || 0) > 0).length;

    const activeUserEvents = userEvents.filter((e) => e.status !== "IN_PROGRESS");
    const activeOwnedVenues = ownedVenues.filter((v) => v.status !== "IN_PROGRESS");
    const hasDraftEvent = userEvents.some((e) => e.status === "IN_PROGRESS");
    const hasDraftEventCenter = ownedVenues.some((v) => v.status === "IN_PROGRESS");
    const hasEvents =
      activeUserEvents.length > 0 ||
      completedTicketOrders > 0 ||
      ticketTotalRevenue !== 0 ||
      populatedEventBookings.length > 0 ||
      populatedEventRefunds.length > 0;
    const hasEventCenters =
      activeOwnedVenues.length > 0 ||
      completedVenueBookings > 0 ||
      venueTotalRevenue !== 0 ||
      populatedVenueBookings.length > 0 ||
      directBookings.length > 0 ||
      payoutRecords.length > 0 ||
      populatedVenueRefunds.length > 0;

    res.status(200).json({
      success: true,
      data: {
        capabilities: {
          hasEvents,
          hasEventCenters,
          eventCount: activeUserEvents.length,
          eventCenterCount: activeOwnedVenues.length,
          hasDraftEvent,
          hasDraftEventCenter,
        },
        primaryCurrency,
        totalsByCurrency,
        balance: {
          available: null,
          totalEarnings,
          totalExpenses,
          netProfit,
          pendingPayouts,
          successfulPayouts: primaryPayoutSummary?.confirmedPayouts || 0,
          directCollections: primaryPayoutSummary?.directCollections || 0,
          outstandingDirect: primaryPayoutSummary?.outstandingDirect || 0,
          thisMonthEarnings,
          thisWeekEarnings,
          todayEarnings,
        },
        eventMoneyBreakdown: hasEvents ? eventMoneyData.breakdown : [],
        venueFinance: hasEventCenters ? venueFinance : [],
        venueMoneyByCurrency: hasEventCenters ? venueMoneyData.currencies : [],
        venueMoneyBreakdown: hasEventCenters ? venueMoneyData.breakdown : [],
        expensesSummary: {
          count: expenses.length,
          totalPrimaryCurrency: totalExpenses,
          currency: primaryCurrency,
        },
        reportingBasis:
          hasEvents && !hasEventCenters
            ? "Cash-basis net ticket earnings (platform fees excluded, recorded refunds deducted)."
            : !hasEvents && hasEventCenters
              ? "Cash-basis net venue earnings (platform fees excluded, recorded refunds deducted)."
              : "Cash-basis net organiser earnings (platform fees excluded, recorded refunds deducted).",
        breakdown: {
          ticketRevenue: ticketTotalRevenue,
          ticketSalesCount: completedTicketOrders,
          venueRevenue: venueTotalRevenue,
          venueBookingsCount: completedVenueBookings,
        },
        weeklyTrends,
        totalLedgerCount: fullLedger.length,
        transactions: fullLedger.slice(0, 30),
        payouts: [...payoutHistory, ...refundOutflows].sort(
          (a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime(),
        ),
        payoutMethod: user?.bankDetails && user?.vendorAccountCode ? user.bankDetails : null,
      },
    });
  } catch (error) {
    console.error("[GET FINANCE STATS ERROR]", error);
    res.status(500).json({ success: false, message: "Server error fetching finance stats" });
  }
};

/**
 * @desc    Full paginated, searchable, date-filterable financial ledger
 * @route   GET /api/finance-dashboard/ledger
 * @access  Private
 */
const getFinanceLedger = async (req, res) => {
  try {
    const ctx = await loadOrganiserFinanceContext(req.user.id, { populateCustomers: true });
    const includePayouts = req.query.includePayouts === "true" || String(req.query.category || "").toUpperCase() === "PAYOUTS";
    const includeExpenses = req.query.includeExpenses !== "false";

    const allEntries = buildUnifiedLedgerEntries({
      eventBookings: ctx.populatedEventBookings,
      eventRefunds: ctx.populatedEventRefunds,
      venueBookings: ctx.populatedVenueBookings,
      venueRefunds: ctx.populatedVenueRefunds,
      manualBookings: ctx.directBookings,
      operations: ctx.venueMoneyData.allOperations || [],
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
    const paginated = filtered.slice(skip, skip + limit);

    res.status(200).json({
      success: true,
      data: paginated,
      summary,
      pagination: {
        total: filtered.length,
        page,
        limit,
        totalPages: Math.ceil(filtered.length / limit),
      },
    });
  } catch (error) {
    console.error("[GET FINANCE LEDGER ERROR]", error);
    res.status(500).json({ success: false, message: "Server error fetching financial ledger" });
  }
};

/**
 * @desc    Export filtered full financial ledger as RFC 4180 CSV
 * @route   GET /api/finance-dashboard/export.csv
 * @access  Private
 */
const exportFinanceLedgerCSV = async (req, res) => {
  try {
    const ctx = await loadOrganiserFinanceContext(req.user.id, { populateCustomers: true });
    const allEntries = buildUnifiedLedgerEntries({
      eventBookings: ctx.populatedEventBookings,
      eventRefunds: ctx.populatedEventRefunds,
      venueBookings: ctx.populatedVenueBookings,
      venueRefunds: ctx.populatedVenueRefunds,
      manualBookings: ctx.directBookings,
      operations: ctx.venueMoneyData.allOperations || [],
      payouts: ctx.payoutRecords,
      expenses: ctx.expenses,
      eventMap: ctx.eventMap,
      venueNameById: ctx.venueNameById,
      includePayouts: req.query.includePayouts === "true",
      includeExpenses: req.query.includeExpenses !== "false",
    });

    const filtered = filterLedgerEntries(allEntries, req.query);
    const csv = formatLedgerCsv(filtered);
    const dateStamp = new Date().toISOString().slice(0, 10);

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="munasaba_financial_ledger_${dateStamp}.csv"`);
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.send(csv);
  } catch (error) {
    console.error("[EXPORT FINANCE LEDGER CSV ERROR]", error);
    res.status(500).json({ success: false, message: "Server error exporting financial ledger" });
  }
};

/**
 * @desc    Get real per-year earnings & tax summary records
 * @route   GET /api/finance-dashboard/tax-summary
 * @access  Private
 */
const getTaxSummary = async (req, res) => {
  try {
    const ctx = await loadOrganiserFinanceContext(req.user.id, { populateCustomers: true });
    const entries = buildUnifiedLedgerEntries({
      eventBookings: ctx.populatedEventBookings,
      eventRefunds: ctx.populatedEventRefunds,
      venueBookings: ctx.populatedVenueBookings,
      venueRefunds: ctx.populatedVenueRefunds,
      manualBookings: ctx.directBookings,
      operations: ctx.venueMoneyData.allOperations || [],
      payouts: ctx.payoutRecords,
      expenses: ctx.expenses,
      eventMap: ctx.eventMap,
      venueNameById: ctx.venueNameById,
      includePayouts: false,
      includeExpenses: true,
    });

    const statements = buildAnnualTaxSummary({ entries, payouts: ctx.payoutRecords });
    const requestedYear = req.query.year ? parseInt(req.query.year, 10) : null;
    const data = requestedYear
      ? statements.filter((s) => s.year === requestedYear)
      : statements;

    res.status(200).json({
      success: true,
      data: {
        generatedAt: new Date().toISOString(),
        statements: data,
      },
    });
  } catch (error) {
    console.error("[GET TAX SUMMARY ERROR]", error);
    res.status(500).json({ success: false, message: "Server error fetching tax summary" });
  }
};

/**
 * @desc    Export annual tax statement CSV (all line items for that fiscal year)
 * @route   GET /api/finance-dashboard/tax-summary/:year/export.csv
 * @access  Private
 */
const exportTaxSummaryCSV = async (req, res) => {
  try {
    const year = parseInt(req.params.year, 10);
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return res.status(400).json({ success: false, message: "Invalid fiscal year." });
    }
    const ctx = await loadOrganiserFinanceContext(req.user.id, { populateCustomers: true });
    const entries = buildUnifiedLedgerEntries({
      eventBookings: ctx.populatedEventBookings,
      eventRefunds: ctx.populatedEventRefunds,
      venueBookings: ctx.populatedVenueBookings,
      venueRefunds: ctx.populatedVenueRefunds,
      manualBookings: ctx.directBookings,
      operations: ctx.venueMoneyData.allOperations || [],
      payouts: ctx.payoutRecords,
      expenses: ctx.expenses,
      eventMap: ctx.eventMap,
      venueNameById: ctx.venueNameById,
      includePayouts: true,
      includeExpenses: true,
    });

    const yearEntries = filterLedgerEntries(entries, {
      from: `${year}-01-01`,
      to: `${year}-12-31`,
    });
    const csv = formatLedgerCsv(yearEntries);

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="munasaba_tax_records_${year}.csv"`);
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.send(csv);
  } catch (error) {
    console.error("[EXPORT TAX CSV ERROR]", error);
    res.status(500).json({ success: false, message: "Server error exporting tax records" });
  }
};

/**
 * @desc    Export annual tax statement as formatted PDF
 * @route   GET /api/finance-dashboard/tax-summary/:year/export.pdf
 * @access  Private
 */
const exportTaxSummaryPDF = async (req, res) => {
  try {
    const year = parseInt(req.params.year, 10);
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return res.status(400).json({ success: false, message: "Invalid fiscal year." });
    }
    const ctx = await loadOrganiserFinanceContext(req.user.id, { populateCustomers: true });
    const entries = buildUnifiedLedgerEntries({
      eventBookings: ctx.populatedEventBookings,
      eventRefunds: ctx.populatedEventRefunds,
      venueBookings: ctx.populatedVenueBookings,
      venueRefunds: ctx.populatedVenueRefunds,
      manualBookings: ctx.directBookings,
      operations: ctx.venueMoneyData.allOperations || [],
      payouts: ctx.payoutRecords,
      expenses: ctx.expenses,
      eventMap: ctx.eventMap,
      venueNameById: ctx.venueNameById,
      includePayouts: false,
      includeExpenses: true,
    });

    const statements = buildAnnualTaxSummary({ entries, payouts: ctx.payoutRecords });
    const statement =
      statements.find((s) => s.year === year) || {
        year,
        label: String(year),
        primaryCurrency: "NGN",
        currencies: [
          {
            currency: "NGN",
            grossRevenue: 0,
            platformFeesDeducted: 0,
            ticketNetRevenue: 0,
            venueNetRevenue: 0,
            directCollections: 0,
            refundsSent: 0,
            totalExpenses: 0,
            netEarningsBeforeExpenses: 0,
            netTaxableIncome: 0,
            payoutsSettled: 0,
            transactionCount: 0,
          },
        ],
      };

    const organiserName =
      ctx.user?.fullName ||
      `${ctx.user?.firstName || ""} ${ctx.user?.surname || ""}`.trim() ||
      "Munasaba Host";

    const pdfBuffer = await generateTaxStatementPDF({
      statement,
      organiserName,
      organiserEmail: ctx.user?.email || "",
      entries,
    });

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="munasaba_tax_statement_${year}.pdf"`);
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.send(pdfBuffer);
  } catch (error) {
    console.error("[EXPORT TAX PDF ERROR]", error);
    res.status(500).json({ success: false, message: "Server error generating tax statement PDF" });
  }
};

/**
 * @desc    Get list of banks from Paystack
 * @route   GET /api/finance-dashboard/banks
 * @access  Private
 */
const getBanksList = async (req, res) => {
  try {
    const banks = await gateway.getBanks();
    res.status(200).json({ success: true, data: banks });
  } catch (error) {
    console.error("[GET BANKS ERROR]", error);
    res.status(500).json({ success: false, message: "Error fetching banks" });
  }
};

/**
 * @desc    Verify bank account details
 * @route   POST /api/finance-dashboard/verify-account
 * @access  Private
 */
const verifyAccount = async (req, res) => {
  const { accountNumber, bankCode } = req.body;
  if (!accountNumber || !bankCode) {
    return res.status(400).json({ success: false, message: "Account number and bank code required" });
  }

  try {
    const accountInfo = await gateway.resolveBankAccount(accountNumber, bankCode);
    res.status(200).json({ success: true, data: accountInfo });
  } catch (error) {
    console.error("[VERIFY ACCOUNT ERROR]", error);
    res.status(400).json({ success: false, message: "Could not verify account details" });
  }
};

/**
 * @desc    Verify user password for sensitive operations
 * @route   POST /api/finance-dashboard/verify-password
 * @access  Private
 */
const verifyPassword = async (req, res) => {
  const userId = req.user.id;
  const { password } = req.body;

  try {
    const user = await User.findById(userId).select("password authProvider");
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    if (user.authProvider === "google" && !user.password) {
      return res.status(200).json({
        success: true,
        message: "Identity verified via Google authentication",
        isGoogleUser: true,
      });
    }

    if (!password) {
      return res.status(400).json({ success: false, message: "Password is required" });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(401).json({ success: false, message: "Incorrect password" });
    }

    res.status(200).json({ success: true, message: "Password verified successfully" });
  } catch (error) {
    console.error("[VERIFY PASSWORD ERROR]", error);
    res.status(500).json({ success: false, message: "Server error verifying password" });
  }
};

/**
 * @desc    Setup Paystack Subaccount
 * @route   POST /api/finance-dashboard/setup-subaccount
 * @access  Private
 */
const setupSubaccount = async (req, res) => {
  const userId = req.user.id;
  const { bankCode, accountNumber, accountName, bankName } = req.body;

  try {
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ success: false, message: "User not found" });

    if (user.vendorAccountCode) {
      return res.status(400).json({
        success: false,
        message: "An existing payout method must be removed before adding a new one.",
      });
    }

    const PlatformFees = require("../../models/management/platformFees.schema");
    const fees = await PlatformFees.findOne({ key: "platform_fees" }).lean();
    const platformFeePercent = Number(fees?.eventCenterCommission ?? fees?.eventCommission ?? 10);

    const vendorData = await gateway.createVendorAccount({
      businessName: user.fullName || accountName,
      bankCode: bankCode,
      accountNumber: accountNumber,
      platformFeePercent,
    });

    user.vendorAccountCode = vendorData.vendorCode;
    user.bankDetails = {
      accountName,
      accountNumber,
      bankName,
      bankCode,
    };
    await user.save();
    try {
      const { syncUserEvents } = require("./event.controller");
      const { syncUserEventCenters } = require("./eventCenter.controller");
      await Promise.allSettled([
        syncUserEvents(userId),
        syncUserEventCenters(userId),
      ]);
    } catch (syncErr) {
      console.error("[SETUP SUBACCOUNT SYNC ERROR]", syncErr);
    }

    res.status(200).json({
      success: true,
      message: "Payout method connected successfully",
      data: user.bankDetails,
    });
  } catch (error) {
    console.error("[SETUP SUBACCOUNT ERROR]", error);
    res.status(500).json({ success: false, message: error.message || "Failed to setup payout method" });
  }
};

/**
 * @desc    Remove Paystack Subaccount / payout method (requires prior password verification)
 * @route   DELETE /api/finance-dashboard/remove-subaccount
 * @access  Private
 */
const removeSubaccount = async (req, res) => {
  const userId = req.user.id;

  try {
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ success: false, message: "User not found" });

    if (!user.vendorAccountCode && !user.bankDetails) {
      return res.status(400).json({ success: false, message: "No payout method linked to remove" });
    }

    if (user.vendorAccountCode) {
      try {
        await gateway.deactivateVendorAccount(user.vendorAccountCode);
      } catch (gatewayError) {
        console.error("[GATEWAY DEACTIVATE VENDOR ACCOUNT ERROR]", gatewayError.message || gatewayError);
      }
    }

    await User.findByIdAndUpdate(userId, {
      $unset: { vendorAccountCode: 1, bankDetails: 1 },
    });
    try {
      const { syncUserEvents } = require("./event.controller");
      const { syncUserEventCenters } = require("./eventCenter.controller");
      await Promise.allSettled([
        syncUserEvents(userId),
        syncUserEventCenters(userId),
      ]);
    } catch (syncErr) {
      console.error("[REMOVE SUBACCOUNT SYNC ERROR]", syncErr);
    }

    res.status(200).json({
      success: true,
      message: "Payout method removed and deactivated successfully",
    });
  } catch (error) {
    console.error("[REMOVE SUBACCOUNT ERROR]", error);
    res.status(500).json({ success: false, message: "Failed to remove payout method" });
  }
};

module.exports = {
  getFinanceStats,
  getFinanceLedger,
  exportFinanceLedgerCSV,
  getTaxSummary,
  exportTaxSummaryCSV,
  exportTaxSummaryPDF,
  getBanksList,
  verifyAccount,
  verifyPassword,
  setupSubaccount,
  removeSubaccount,
};
