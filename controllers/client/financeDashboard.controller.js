const User = require("../../models/client/user.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const EventCenterRefund = require("../../models/client/eventCenterRefund.schema");
const CoOrganiserInvitation = require("../../models/client/coOrganiserInvitation.schema");
const EventBooking = require("../../models/client/eventBooking.schema");
const EventRefund = require("../../models/client/eventRefund.schema");
const Event = require("../../models/client/event.schema");
const EventPayout = require("../../models/client/eventPayout.schema");
const VenuePayout = require("../../models/client/venuePayout.schema");
const OrganiserExpense = require("../../models/client/organiserExpense.schema");
const { getPaymentGateway } = require("../../services/payment");
const { evaluateBankAccountNameMatch } = require("../../utils/bankAccountNameMatch");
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

const RESOLVED_BANK_CACHE_TTL_MS = 15 * 60 * 1000;
const RESOLVED_BANK_CACHE_MAX_SIZE = 500;
const resolvedBankAccountCache = new Map();

function makeBankCacheKey(userId, bankCode, accountNumber) {
  return `${String(userId)}:${String(bankCode).trim()}:${String(accountNumber).trim()}`;
}

function getCachedResolvedBankAccount(userId, bankCode, accountNumber) {
  const key = makeBankCacheKey(userId, bankCode, accountNumber);
  const entry = resolvedBankAccountCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    resolvedBankAccountCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCachedResolvedBankAccount(userId, bankCode, accountNumber, data) {
  if (resolvedBankAccountCache.size >= RESOLVED_BANK_CACHE_MAX_SIZE) {
    const oldestKey = resolvedBankAccountCache.keys().next().value;
    if (oldestKey !== undefined) resolvedBankAccountCache.delete(oldestKey);
  }
  resolvedBankAccountCache.set(makeBankCacheKey(userId, bankCode, accountNumber), {
    data,
    expiresAt: Date.now() + RESOLVED_BANK_CACHE_TTL_MS,
  });
}

function deleteCachedResolvedBankAccount(userId, bankCode, accountNumber) {
  resolvedBankAccountCache.delete(makeBankCacheKey(userId, bankCode, accountNumber));
}

const { loadOrganiserFinanceContext, combineCurrencyTotals } = require("../../services/organiserFinanceContext.service");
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
      eventPayoutRecords = [],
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
    const EVENT_READY_STATUSES = new Set([
      "READY",
      "PREPARING",
      "SUBMITTING",
      "PENDING",
      "FAILED",
      "NEEDS_ATTENTION",
    ]);
    const round2 = (v) => Math.round(Number(v || 0) * 100) / 100;

    let holdingInEscrow = 0;
    let holdingCount = 0;
    let readyForRelease = 0;
    let readyCount = 0;
    let frozenInEscrow = 0;
    let frozenCount = 0;
    let releasedFromEscrow = 0;
    let releasedCount = 0;

    const trackedEventBookingIds = new Set();

    const tallyPayout = (p) => {
      if (!p || p.status === "CANCELLED") return;
      if ((p.currency || "NGN") !== primaryCurrency) return;
      const major = (p.amountMinor || 0) / 100;
      if (p.status === "SUCCESS") {
        releasedFromEscrow += major;
        releasedCount += 1;
      } else if (p.status === "HOLDING") {
        holdingInEscrow += major;
        holdingCount += 1;
      } else if (p.status === "FROZEN") {
        frozenInEscrow += major;
        frozenCount += 1;
      } else if (EVENT_READY_STATUSES.has(p.status)) {
        readyForRelease += major;
        readyCount += 1;
      }
    };

    for (const vp of payoutRecords || []) {
      tallyPayout(vp);
    }
    for (const ep of eventPayoutRecords || []) {
      tallyPayout(ep);
      if ((ep.currency || "NGN") === primaryCurrency && ep.status !== "CANCELLED") {
        for (const bid of ep.bookingIds || []) {
          trackedEventBookingIds.add(String(bid));
        }
      }
    }

    // Include newly completed ESCROW ticket sales not yet rolled into an EventPayout doc
    const unsyncedGroups = new Map();
    for (const b of populatedEventBookings || []) {
      if (b.settlementModel !== "ESCROW") continue;
      if (b.paymentStatus !== "COMPLETED" || b.status !== "ACTIVE") continue;
      if (b.paymentResolutionRequired === true || b.refund?.state) continue;
      if ((b.currency || "NGN") !== primaryCurrency) continue;
      if (trackedEventBookingIds.has(String(b._id))) continue;

      const netMinor = Number.isFinite(b.organiserPayoutAmount)
        ? Math.max(0, Math.round(b.organiserPayoutAmount))
        : Math.max(
            0,
            Math.round((b.subtotalAmount ?? b.totalAmount ?? 0) - (b.organiserFeeAmount || 0)),
          );
      if (netMinor <= 0) continue;

      const key = `${b.eventId}:${b.occurrence || 0}`;
      const existing = unsyncedGroups.get(key) || {
        key,
        eventId: b.eventId,
        occurrence: b.occurrence || 0,
        amountMinor: 0,
        bookingCount: 0,
        latestDate: b.referralPaymentAt || b.createdAt,
      };
      existing.amountMinor += netMinor;
      existing.bookingCount += 1;
      const d = b.referralPaymentAt || b.createdAt;
      if (d && (!existing.latestDate || new Date(d) > new Date(existing.latestDate))) {
        existing.latestDate = d;
      }
      unsyncedGroups.set(key, existing);
    }

    const unsyncedEscrowItems = [...unsyncedGroups.values()].map((g) => {
      const amount = round2(g.amountMinor / 100);
      holdingInEscrow += amount;
      holdingCount += 1;
      const eventTitle = eventMap.get(String(g.eventId)) || "Event";
      return {
        id: `unsynced-${g.key}`,
        title: `Event Escrow - ${eventTitle}`,
        category: "EVENT_PAYOUT",
        amount,
        currency: primaryCurrency,
        status: "HOLDING",
        rawStatus: "HOLDING",
        date: g.latestDate || now,
        releaseEligibleAt: null,
        settledAt: null,
        hasReceipt: false,
        freezeReason: null,
        bookingCount: g.bookingCount,
        isUnsynced: true,
      };
    });

    holdingInEscrow = round2(holdingInEscrow);
    readyForRelease = round2(readyForRelease);
    frozenInEscrow = round2(frozenInEscrow);
    releasedFromEscrow = round2(releasedFromEscrow);
    const totalInEscrow = round2(holdingInEscrow + readyForRelease + frozenInEscrow);
    const pendingPayouts = totalInEscrow;
    const successfulPayouts = releasedFromEscrow;
    const directReceived = round2(Math.max(0, totalEarnings - totalInEscrow - releasedFromEscrow));
    const totalReceived = round2(Math.max(0, totalEarnings - totalInEscrow));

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

      const symbol = primaryCurrency === "NGN" ? "\u20A6" : `${primaryCurrency} `;
      const absTotal = Math.abs(dayTotal);
      let formattedVal = `${symbol}0`;
      if (absTotal >= 1000000) {
        formattedVal = `${dayTotal < 0 ? "-" : ""}${symbol}${(absTotal / 1000000).toFixed(1).replace(/\.0$/, "")}M`;
      } else if (absTotal >= 1000) {
        formattedVal = `${dayTotal < 0 ? "-" : ""}${symbol}${Math.round(absTotal / 1000)}k`;
      } else if (dayTotal !== 0) {
        const smallVal = absTotal < 1 ? Number(absTotal.toFixed(2)) : Math.round(absTotal);
        formattedVal = `${dayTotal < 0 ? "-" : ""}${symbol}${smallVal}`;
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

    const normalizePayoutStatus = (status) => {
      if (status === "SUCCESS") return "COMPLETED";
      if (status === "FAILED" || status === "NEEDS_ATTENTION") return "FAILED";
      if (status === "FROZEN") return "FROZEN";
      if (status === "HOLDING") return "HOLDING";
      return "PENDING";
    };

    const payoutHistory = payoutRecords
      .filter((p) => p.status !== "CANCELLED")
      .map((p) => {
        const venueTitle = p.booking?.eventCenter?.venueName || "Venue booking";
        return {
          id: String(p._id),
          title: `Bank Payout - ${venueTitle}`,
          category: "VENUE_PAYOUT",
          date: p.settledAt || p.updatedAt || p.createdAt,
          amount: (p.amountMinor || 0) / 100,
          currency: p.currency || "NGN",
          type: "out",
          status: normalizePayoutStatus(p.status),
          rawStatus: p.status,
          reference: p.settlementReference || p.reference || `PAY_${String(p._id).slice(-6)}`,
          notes: p.notes || "",
          hasReceipt: Boolean(p.receipt?.uploadedAt),
          receiptUploadedAt: p.receipt?.uploadedAt || null,
          releaseEligibleAt: p.releaseEligibleAt || null,
          fallbackReleaseAt: p.fallbackReleaseAt || null,
          checkedInAt: p.checkedInAt || null,
          holdReason: p.holdReason || null,
          freezeReason: p.freezeReason || null,
          frozenAt: p.frozenAt || null,
        };
      });

    const eventPayoutHistory = (eventPayoutRecords || [])
      .filter((p) => p.status !== "CANCELLED")
      .map((p) => {
        const eventTitle = p.event?.title || eventMap.get(String(p.event)) || "Event";
        return {
          id: String(p._id),
          title: `Event Escrow Payout - ${eventTitle}`,
          category: "EVENT_PAYOUT",
          date: p.settledAt || p.releaseEligibleAt || p.updatedAt || p.createdAt,
          amount: (p.amountMinor || 0) / 100,
          currency: p.currency || "NGN",
          type: "out",
          status: normalizePayoutStatus(p.status),
          rawStatus: p.status,
          reference: p.settlementReference || p.reference || `EVPAY_${String(p._id).slice(-6)}`,
          notes: p.notes || "",
          hasReceipt: Boolean(p.receipt?.uploadedAt),
          receiptUploadedAt: p.receipt?.uploadedAt || null,
          releaseEligibleAt: p.releaseEligibleAt || null,
          holdReason: p.holdReason || null,
          freezeReason: p.freezeReason || null,
          frozenAt: p.frozenAt || null,
          occurrence: p.occurrence ?? null,
          bookingCount: p.bookingCount ?? 0,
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
      (venueMoneyData.bookings || []).filter(
        (b) =>
          b.paymentStatus === "COMPLETED" &&
          !b.paymentResolutionRequired &&
          !["CANCELLED", "PENDING_REVIEW"].includes(b.status),
      ).length +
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
      populatedEventRefunds.length > 0 ||
      (eventPayoutRecords || []).length > 0;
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
          successfulPayouts,
          totalInEscrow,
          holdingInEscrow,
          readyForRelease,
          frozenInEscrow,
          releasedFromEscrow,
          directReceived,
          totalReceived,
          directCollections: primaryPayoutSummary?.directCollections || 0,
          outstandingDirect: primaryPayoutSummary?.outstandingDirect || 0,
          thisMonthEarnings,
          thisWeekEarnings,
          todayEarnings,
        },
        escrowSummary: {
          currency: primaryCurrency,
          holdingInEscrow,
          holdingCount,
          readyForRelease,
          readyCount,
          frozenInEscrow,
          frozenCount,
          totalInEscrow,
          releasedFromEscrow,
          releasedCount,
          directReceived,
          totalReceived,
          totalEarnings,
          items: [
            ...unsyncedEscrowItems,
            ...eventPayoutHistory
              .filter((p) => (p.currency || "NGN") === primaryCurrency)
              .map((p) => ({
                id: p.id,
                title: p.title,
                category: p.category,
                amount: p.amount,
                currency: p.currency,
                status: p.status,
                rawStatus: p.rawStatus,
                date: p.date,
                releaseEligibleAt: p.releaseEligibleAt,
                settledAt: p.rawStatus === "SUCCESS" ? p.date : null,
                hasReceipt: p.hasReceipt,
                freezeReason: p.freezeReason,
                bookingCount: p.bookingCount,
                isUnsynced: false,
              })),
            ...payoutHistory
              .filter((p) => (p.currency || "NGN") === primaryCurrency)
              .map((p) => ({
                id: p.id,
                title: p.title,
                category: p.category,
                amount: p.amount,
                currency: p.currency,
                status: p.status,
                rawStatus: p.rawStatus,
                date: p.date,
                releaseEligibleAt: p.releaseEligibleAt,
                settledAt: p.rawStatus === "SUCCESS" ? p.date : null,
                hasReceipt: p.hasReceipt,
                freezeReason: p.freezeReason,
                bookingCount: 1,
                isUnsynced: false,
              })),
          ]
            .sort((a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime())
            .slice(0, 10),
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
        payouts: [...payoutHistory, ...eventPayoutHistory, ...refundOutflows].sort(
          (a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime(),
        ),
        payoutMethod: user?.bankDetails?.accountNumber ? user.bankDetails : null,
        hasSubaccount: Boolean(user?.vendorAccountCode),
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
    const includeExpenses = false;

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
      includeExpenses: false,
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
      includeExpenses: false,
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
      includeExpenses: false,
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
      includeExpenses: false,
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
    const cachedAccount = getCachedResolvedBankAccount(req.user.id, bankCode, accountNumber);
    const [accountInfo, user] = await Promise.all([
      cachedAccount
        ? Promise.resolve(cachedAccount)
        : gateway.resolveBankAccount(accountNumber, bankCode),
      User.findById(req.user.id).select("firstName surname isIdentityVerified").lean(),
    ]);

    if (!cachedAccount && accountInfo?.account_name) {
      setCachedResolvedBankAccount(req.user.id, bankCode, accountNumber, accountInfo);
    }

    const match = evaluateBankAccountNameMatch({
      accountName: accountInfo?.account_name,
      firstName: user?.firstName,
      surname: user?.surname,
    });

    res.status(200).json({
      success: true,
      data: {
        ...accountInfo,
        nameMatchesProfile: match.matches,
        profileLegalName: match.legalFullName,
        isIdentityVerified: Boolean(user?.isIdentityVerified),
      },
    });
  } catch (error) {
    console.error("[VERIFY ACCOUNT ERROR]", error);
    if (error?.response?.status === 429) {
      return res.status(429).json({
        success: false,
        message:
          error?.response?.data?.message ||
          "Bank account verification limit reached temporarily. Please try again later.",
      });
    }
    res.status(400).json({
      success: false,
      message: error?.response?.data?.message || "Could not verify account details",
    });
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

    if (["google", "apple"].includes(user.authProvider) && !user.password) {
      return res.status(200).json({
        success: true,
        message: `Identity verified via ${user.authProvider} authentication`,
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
  const { bankCode, accountNumber, bankName } = req.body;

  if (!bankCode || !accountNumber) {
    return res.status(400).json({
      success: false,
      message: "Bank code and account number are required.",
    });
  }

  try {
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ success: false, message: "User not found" });

    if (user.vendorAccountCode || (req.body?.purpose === "referral" && user.bankDetails?.accountNumber)) {
      return res.status(400).json({
        success: false,
        message: "An existing payout method must be removed before adding a new one.",
      });
    }

    const isReferralBankOnly =
      req.body?.purpose === "referral" && !user.roles?.includes("organiser");

    let resolvedAccount = getCachedResolvedBankAccount(userId, bankCode, accountNumber);
    if (!resolvedAccount) {
      try {
        resolvedAccount = await gateway.resolveBankAccount(accountNumber, bankCode);
      } catch (resolveErr) {
        const isRateLimited = resolveErr?.response?.status === 429;
        if (isRateLimited && !isReferralBankOnly) {
          console.warn(
            "[SETUP SUBACCOUNT RESOLVE RATE LIMITED]",
            resolveErr?.response?.data?.message || resolveErr?.message,
          );
          resolvedAccount = null;
        } else if (isRateLimited) {
          return res.status(429).json({
            success: false,
            message:
              resolveErr?.response?.data?.message ||
              "Bank account verification limit reached temporarily. Please try again later.",
          });
        } else {
          console.error("[SETUP SUBACCOUNT RESOLVE ERROR]", resolveErr);
          return res.status(400).json({
            success: false,
            message:
              resolveErr?.response?.data?.message ||
              "Could not verify bank account details. Please check the account number and bank.",
          });
        }
      }
    }

    let resolvedAccountName = String(resolvedAccount?.account_name || "").trim();
    if (resolvedAccount && !resolvedAccountName) {
      return res.status(400).json({
        success: false,
        message: "Could not resolve bank account holder name.",
      });
    }

    if (!isReferralBankOnly) {
      const PlatformFees = require("../../models/management/platformFees.schema");
      const fees = await PlatformFees.findOne({ key: "platform_fees" }).lean();
      const platformFeePercent = Number(fees?.eventCenterCommission ?? fees?.eventCommission ?? 10);

      const vendorData = await gateway.createVendorAccount({
        businessName: user.fullName || resolvedAccountName || "Munasaba Organiser",
        bankCode: bankCode,
        accountNumber: accountNumber,
        platformFeePercent,
      });

      user.vendorAccountCode = vendorData.vendorCode;
      if (!resolvedAccountName) {
        resolvedAccountName = String(vendorData?.accountName || "").trim();
      }
    }

    if (!resolvedAccountName) {
      return res.status(400).json({
        success: false,
        message: "Could not resolve bank account holder name.",
      });
    }

    const match = evaluateBankAccountNameMatch({
      accountName: resolvedAccountName,
      firstName: user.firstName,
      surname: user.surname,
    });

    user.bankDetails = {
      accountName: resolvedAccountName,
      accountNumber: String(resolvedAccount?.account_number || accountNumber).trim(),
      bankName,
      bankCode,
    };
    await user.save();
    deleteCachedResolvedBankAccount(userId, bankCode, accountNumber);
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
      nameMatchesProfile: match.matches,
      data: user.bankDetails,
    });
  } catch (error) {
    console.error("[SETUP SUBACCOUNT ERROR]", error);
    const providerStatus = error?.response?.status;
    const statusCode = providerStatus >= 400 && providerStatus < 500 ? providerStatus : 500;
    const message =
      error?.response?.data?.message || error.message || "Failed to setup payout method";
    res.status(statusCode).json({ success: false, message });
  }
};

/**
 * @desc    Remove Paystack Subaccount / payout method (requires prior password verification)
 * @route   DELETE /api/finance-dashboard/remove-subaccount
 * @access  Private
 */
const removeSubaccount = async (req, res) => {
  const userId = req.user.id;
  const password = req.body?.password;

  try {
    const user = await User.findById(userId).select("+password authProvider vendorAccountCode bankDetails");
    if (!user) return res.status(404).json({ success: false, message: "User not found" });

    if (!(["google", "apple"].includes(user.authProvider) && !user.password)) {
      if (!password || typeof password !== "string") {
        return res.status(400).json({ success: false, message: "Password is required to remove your payout method" });
      }
      const isMatch = await bcrypt.compare(password, user.password);
      if (!isMatch) {
        return res.status(401).json({ success: false, message: "Incorrect password" });
      }
    }

    if (!user.vendorAccountCode && !user.bankDetails?.accountNumber) {
      return res.status(400).json({ success: false, message: "No payout method linked to remove" });
    }

    const inFlightCheckout = await EventCenterBooking.exists({
      organiser: userId,
      bookingMode: "INSTANT",
      status: "ACTIVE",
      paymentStatus: "PENDING",
      reservationExpiresAt: { $gt: new Date() },
    });
    if (inFlightCheckout) {
      return res.status(409).json({
        success: false,
        message: "A guest checkout is currently in progress for one of your venues. Wait a few minutes and try again.",
      });
    }

    const organiserEvents = await Event.find({ createdBy: userId }).select("_id").lean();
    const organiserEventIds = organiserEvents.map((e) => e._id);
    const inFlightEventCheckout = organiserEventIds.length
      ? await EventBooking.exists({
          eventId: { $in: organiserEventIds },
          status: "ACTIVE",
          paymentStatus: "PENDING",
          reservationExpiresAt: { $gt: new Date() },
        })
      : false;
    if (inFlightEventCheckout) {
      return res.status(409).json({
        success: false,
        message: "A guest ticket checkout is currently in progress for one of your events. Wait a few minutes and try again.",
      });
    }

    const ReferralPayout = require("../../models/client/referralPayout.schema");
    const openReferralPayout = await ReferralPayout.exists({
      referrer: userId,
      status: "REQUESTED",
    });
    if (openReferralPayout) {
      return res.status(409).json({
        success: false,
        message:
          "You have a pending referral payout request. Wait for management to process it before removing or changing your bank account.",
      });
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

const getOrganiserVenuePayoutReceipt = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid payout ID" });
    }
    const payout = await VenuePayout.findById(req.params.id)
      .select("+receipt.publicId")
      .populate({ path: "booking", select: "eventCenter" })
      .lean();
    if (!payout) {
      return res.status(404).json({ success: false, message: "Payout not found" });
    }
    let authorized = String(payout.organiser) === String(req.user.id);
    if (!authorized && payout.booking?.eventCenter) {
      const venue = await EventCenter.findById(payout.booking.eventCenter).select("_id createdBy").lean();
      authorized = await require("../../services/venueAccess.service").hasVenuePermission(
        req.user.id,
        venue,
        ["VIEW_FINANCES", "ALL_ACCESS"],
      );
    }
    if (!authorized) {
      return res.status(403).json({ success: false, message: "Not authorized to view this payout receipt" });
    }
    if (!payout.receipt?.publicId) {
      return res.status(404).json({ success: false, message: "No settlement receipt uploaded for this payout yet." });
    }
    const { getSignedReceiptUrl } = require("../../services/management/settlementReceipt.service");
    res.set("Cache-Control", "no-store");
    return res.json({
      success: true,
      data: {
        url: getSignedReceiptUrl(payout.receipt),
        uploadedAt: payout.receipt.uploadedAt,
        settlementReference: payout.settlementReference || payout.reference || "",
      },
    });
  } catch (error) {
    console.error("[GET ORGANISER VENUE PAYOUT RECEIPT]", error);
    return res.status(500).json({ success: false, message: "Could not load payout receipt" });
  }
};

const getOrganiserEventPayoutReceipt = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid payout ID" });
    }
    const payout = await EventPayout.findById(req.params.id)
      .select("+receipt.publicId")
      .lean();
    if (!payout) {
      return res.status(404).json({ success: false, message: "Payout not found" });
    }
    let authorized = String(payout.organiser) === String(req.user.id);
    if (!authorized && payout.event) {
      const event = await Event.findById(payout.event).select("_id createdBy").lean();
      if (event && String(event.createdBy) === String(req.user.id)) {
        authorized = true;
      } else if (event) {
        const invite = await CoOrganiserInvitation.findOne({
          host: event.createdBy,
          coOrganiser: req.user.id,
          status: "ACCEPTED",
          permissions: { $in: ["VIEW_FINANCES", "ALL_ACCESS"] },
          "listings.listingId": event._id,
        })
          .select("_id")
          .lean();
        authorized = Boolean(invite);
      }
    }
    if (!authorized) {
      return res.status(403).json({ success: false, message: "Not authorized to view this payout receipt" });
    }
    if (!payout.receipt?.publicId) {
      return res.status(404).json({ success: false, message: "No settlement receipt uploaded for this payout yet." });
    }
    const { getSignedReceiptUrl } = require("../../services/management/settlementReceipt.service");
    res.set("Cache-Control", "no-store");
    return res.json({
      success: true,
      data: {
        url: getSignedReceiptUrl(payout.receipt),
        uploadedAt: payout.receipt.uploadedAt,
        settlementReference: payout.settlementReference || payout.reference || "",
      },
    });
  } catch (error) {
    console.error("[GET ORGANISER EVENT PAYOUT RECEIPT]", error);
    return res.status(500).json({ success: false, message: "Could not load payout receipt" });
  }
};

const submitBuyerPlatformRefundBankDetails = async (req, res) => {
  try {
    const { kind, id } = req.params;
    const { bankCode, bankName, accountNumber } = req.body || {};
    if (!["event", "event-center"].includes(kind) || !mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid payment reference" });
    }
    if (!bankCode || !accountNumber) {
      return res.status(400).json({ success: false, message: "Bank code and 10-digit account number are required." });
    }
    const Model = kind === "event-center" ? EventCenterBooking : EventBooking;
    let booking = await Model.findOne({ _id: id, buyer: req.user.id });
    if (!booking && kind === "event-center") {
      const VenueRescheduleCheckout = require("../../models/client/venueRescheduleCheckout.schema");
      booking = await VenueRescheduleCheckout.findOne({ _id: id, buyer: req.user.id });
    }
    if (!booking) {
      return res.status(404).json({ success: false, message: "Payment record not found." });
    }
    if (kind === "event" && booking.settlementModel === "ESCROW") {
      return res.status(409).json({
        success: false,
        message: "Escrow event refunds are returned automatically to your original payment channel via Paystack. Only transferred tickets require bank details inside the ticket screen.",
      });
    }
    const needsRefund =
      booking.paymentResolutionRequired ||
      booking.paymentStatus === "FAILED_REFUND" ||
      ["PENDING_APPROVAL", "QUEUED", "PENDING", "NEEDS_ATTENTION"].includes(booking.refund?.state || "");
    if (!needsRefund || booking.paymentStatus === "REFUNDED") {
      return res.status(409).json({
        success: false,
        message: "This payment is not awaiting refund bank details.",
      });
    }

    let resolvedAccount;
    try {
      resolvedAccount = await gateway.resolveBankAccount(String(accountNumber).trim(), String(bankCode).trim());
    } catch {
      return res.status(400).json({
        success: false,
        message: "Could not verify bank account details. Check the account number and selected bank.",
      });
    }
    const resolvedAccountName = String(resolvedAccount?.account_name || "").trim();
    if (!resolvedAccountName) {
      return res.status(400).json({ success: false, message: "Could not resolve bank account holder name." });
    }

    const prev = booking.paymentResolution?.toObject?.() || booking.paymentResolution || {};
    booking.paymentResolution = {
      ...prev,
      refundBankDetails: {
        bankName: String(bankName || bankCode).trim(),
        bankCode: String(bankCode).trim(),
        accountName: resolvedAccountName,
        accountNumber: String(resolvedAccount?.account_number || accountNumber).trim(),
        submittedAt: new Date(),
      },
    };
    await booking.save();

    return res.json({
      success: true,
      message: "Refund bank details saved. Management will process your transfer and upload the receipt.",
      data: booking.paymentResolution.refundBankDetails,
    });
  } catch (error) {
    console.error("[SUBMIT BUYER PLATFORM REFUND BANK]", error);
    return res.status(500).json({ success: false, message: "Could not save refund bank details." });
  }
};

const getBuyerPlatformRefundReceipt = async (req, res) => {
  try {
    const { kind, id } = req.params;
    if (!["event", "event-center"].includes(kind) || !mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid payment reference" });
    }
    const Model = kind === "event-center" ? EventCenterBooking : EventBooking;
    let booking = await Model.findOne({ _id: id, buyer: req.user.id })
      .select("+paymentResolution.receipt.publicId")
      .lean();
    if (!booking && kind === "event-center") {
      const VenueRescheduleCheckout = require("../../models/client/venueRescheduleCheckout.schema");
      booking = await VenueRescheduleCheckout.findOne({ _id: id, buyer: req.user.id })
        .select("+paymentResolution.receipt.publicId")
        .lean();
    }
    if (!booking) {
      return res.status(404).json({ success: false, message: "Payment record not found." });
    }
    const receipt = booking.paymentResolution?.receipt;
    if (!receipt?.publicId) {
      return res.status(404).json({ success: false, message: "No refund receipt has been uploaded yet." });
    }
    const { getSignedReceiptUrl } = require("../../services/management/settlementReceipt.service");
    res.set("Cache-Control", "no-store");
    return res.json({
      success: true,
      data: {
        url: getSignedReceiptUrl(receipt),
        uploadedAt: receipt.uploadedAt,
        settlementReference: booking.paymentResolution?.settlementReference || "",
      },
    });
  } catch (error) {
    console.error("[GET BUYER PLATFORM REFUND RECEIPT]", error);
    return res.status(500).json({ success: false, message: "Could not load refund receipt." });
  }
};

module.exports = {
  loadOrganiserFinanceContext,
  combineCurrencyTotals,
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
  getOrganiserVenuePayoutReceipt,
  getOrganiserEventPayoutReceipt,
  submitBuyerPlatformRefundBankDetails,
  getBuyerPlatformRefundReceipt,
  getCachedResolvedBankAccount,
  deleteCachedResolvedBankAccount,
};
