const PDFDocument = require("pdfkit");
const { formatCsvRow, formatDateForCsv } = require("./csvExport.service");

const isValidDate = (v) => {
  if (!v) return false;
  const d = new Date(v);
  return Number.isFinite(d.getTime());
};

const LEDGER_CHANNEL_MAP = {
  bank_transfer: "BANK_TRANSFER",
  card: "CARD",
  ussd: "USSD",
  bank: "BANK",
  qr: "QR",
  mobile_money: "MOBILE_MONEY",
  apple_pay: "APPLE_PAY",
};

function formatLedgerPaymentMethod(record, fallback = "PAYSTACK") {
  const saleChannel = String(record?.saleChannel || "").toUpperCase();
  if (saleChannel === "COMP") return "COMP";
  if (saleChannel === "MANUAL" || saleChannel === "MERCHANT") {
    return record?.customerPaymentMethod || record?.paymentMethod || saleChannel;
  }
  const channel = String(record?.paymentChannel || "").trim().toLowerCase();
  if (channel) {
    return LEDGER_CHANNEL_MAP[channel] || channel.toUpperCase();
  }
  return record?.paymentMethod || fallback;
}

/**
 * Build complete normalized financial ledger entries from all organiser revenue,
 * refund, payout, and expense streams. Pure function so it is deterministic and
 * unit-testable without a live database.
 */
function buildUnifiedLedgerEntries({
  eventBookings = [],
  eventRefunds = [],
  venueBookings = [],
  venueRefunds = [],
  manualBookings = [],
  operations = [],
  payouts = [],
  expenses = [],
  eventMap = new Map(),
  venueNameById = new Map(),
  includePayouts = false,
  includeExpenses = false,
}) {
  const entries = [];
  const opsByBookingId = new Map(operations.map((o) => [String(o.bookingId), o]));
  const eventRefundBookingIds = new Set(
    (eventRefunds || []).map((r) => String(r.bookingId || "")).filter(Boolean),
  );

  // 1. Event Ticket Sales (Online, Manual/Door, Comp)
  for (const t of eventBookings) {
    const eventTitle = eventMap.get(String(t.eventId?._id || t.eventId)) || t.eventId?.title || "Event";
    const channel = t.saleChannel || "ONLINE";
    const isComp = channel === "COMP";
    const totalTicketsCount = (t.items || []).reduce((sum, item) => sum + (item.quantity || 1), 0);
    const netAmount = isComp
      ? 0
      : (t.organiserPayoutAmount ?? t.subtotalAmount ?? t.totalAmount ?? 0) / 100;
    const grossAmount = isComp ? 0 : (t.subtotalAmount ?? t.totalAmount ?? 0) / 100;
    const feeAmount = isComp
      ? 0
      : (t.organiserFeeAmount != null
          ? t.organiserFeeAmount
          : t.platformFeeAmount ?? 0) / 100;
    const labelPrefix =
      isComp ? "Comp Ticket" : channel === "MANUAL" ? "Door / Manual Ticket" : channel === "MERCHANT" ? "Merchant Ticket" : "Ticket";
    const settledBeforeEventCancel =
      t.status === "CANCELLED" &&
      t.paymentStatus === "COMPLETED" &&
      !t.paymentResolutionRequired &&
      (Boolean(t._hasRefundRecord) || eventRefundBookingIds.has(String(t._id)));
    entries.push({
      id: String(t._id),
      title: `${labelPrefix} - ${eventTitle}`,
      listingId: String(t.eventId?._id || t.eventId || ""),
      listingType: "Event",
      listingTitle: eventTitle,
      category: "TICKET_SALE",
      subCategory:
        isComp ? "COMP_TICKET" : channel === "MANUAL" ? "MANUAL_TICKET" : channel === "MERCHANT" ? "MERCHANT_TICKET" : "ONLINE_TICKET",
      date: t.referralPaymentAt || t.createdAt,
      amount: netAmount,
      grossAmount,
      platformFee: feeAmount,
      currency: t.currency || "NGN",
      type: "in",
      paymentMethod: isComp ? "COMP" : formatLedgerPaymentMethod(t, "PAYSTACK"),
      status: t.paymentResolutionRequired
        ? "UNDER_REVIEW"
        : settledBeforeEventCancel
          ? "COMPLETED"
          : t.status === "CANCELLED"
            ? "CANCELLED"
            : t.paymentStatus || "COMPLETED",
      reference: t.paymentReference || t.paystackReference || `TCK_${String(t._id).slice(-6)}`,
      customerName:
        t.guestDetails?.fullName ||
        (t.buyer?.fullName || `${t.buyer?.firstName || ""} ${t.buyer?.surname || ""}`.trim()) ||
        "Ticket Buyer",
      customerEmail: t.guestDetails?.email || t.buyer?.email || "",
      ticketCount: totalTicketsCount,
      items: t.items || [],
      notes: settledBeforeEventCancel
        ? [t.notes, "Event later cancelled; direct refund tracked separately"].filter(Boolean).join(" • ")
        : t.notes || "",
    });
  }

  // 2. Event Cancellation Refunds (sent / confirmed / disputed)
  for (const r of eventRefunds) {
    if (!r.markedPaidAt && r.status !== "CONFIRMED_BY_BUYER") continue;
    const eventTitle = r.eventId?.title || eventMap.get(String(r.eventId?._id || r.eventId)) || "Event";
    const buyerName = r.buyer
      ? `${r.buyer.firstName || ""} ${r.buyer.surname || ""}`.trim() || r.buyer.fullName || "Ticket Holder"
      : "Ticket Holder";
    entries.push({
      id: `ev-ref-${r._id}`,
      title: `Event Refund - ${eventTitle}`,
      listingId: String(r.eventId?._id || r.eventId || ""),
      listingType: "Event",
      listingTitle: eventTitle,
      category: "EVENT_REFUND",
      subCategory: "EVENT_CANCELLATION_REFUND",
      date: r.markedPaidAt || r.confirmedAt || r.updatedAt || r.createdAt,
      amount: (r.amountMinor || 0) / 100,
      grossAmount: (r.amountMinor || 0) / 100,
      platformFee: 0,
      currency: r.currency || "NGN",
      type: "out",
      paymentMethod: "BANK_TRANSFER",
      status: r.status || "MARKED_PAID",
      reference: r.organiserReference || `EVREF-${String(r._id).slice(-6)}`,
      customerName: buyerName,
      customerEmail: r.buyer?.email || "",
      notes: "",
    });
  }

  // 3. Platform Venue Bookings
  for (const b of venueBookings) {
    const vName =
      b.eventCenter?.venueName || venueNameById.get(String(b.eventCenter?._id || b.eventCenter)) || "Event Venue";
    const netAmount =
      b.organiserPayoutAmount ??
      b.subtotalPrice?.amount ??
      Math.max(
        0,
        (b.totalPrice?.amount ?? 0) -
          (b.platformFeeAmount ?? 0) -
          (b.buyerGatewayFeeAmount ?? 0),
      );
    const rawGross = b.totalPrice?.amount ?? netAmount;
    const grossAmount = Math.max(0, rawGross - (b.buyerGatewayFeeAmount ?? 0));
    const feeAmount = b.platformFeeAmount ?? Math.max(0, grossAmount - netAmount);
    const modeLabel = b.bookingMode === "REVIEW" ? "Review Booking" : "Instant Booking";
    const payerGuest = b.originalGuestDetails?.fullName ? b.originalGuestDetails : b.guestDetails;
    const buyerName =
      payerGuest?.fullName ||
      b.buyer?.fullName ||
      `${b.buyer?.firstName || ""} ${b.buyer?.surname || ""}`.trim() ||
      "Guest Customer";
    const resolvedVenueBookingStatus = b.paymentResolutionRequired
      ? "UNDER_REVIEW"
      : b.status === "PENDING_REVIEW"
        ? "PENDING_REVIEW"
        : b.status === "CANCELLED"
          ? b.cancellation?.refundMode === "DIRECT" && b.paymentStatus === "COMPLETED"
            ? "COMPLETED"
            : "CANCELLED"
          : b.paymentStatus || "COMPLETED";
    entries.push({
      id: String(b._id),
      title: `${modeLabel} - ${vName}`,
      listingId: String(b.eventCenter?._id || b.eventCenter || ""),
      listingType: "EventCenter",
      listingTitle: vName,
      category: "VENUE_BOOKING",
      subCategory: b.bookingMode === "REVIEW" ? "REVIEW_BOOKING" : "INSTANT_BOOKING",
      date: b.referralPaymentAt || b.createdAt,
      amount: netAmount,
      grossAmount,
      platformFee: feeAmount,
      currency: b.totalPrice?.currency || "NGN",
      type: "in",
      paymentMethod: formatLedgerPaymentMethod(b, "PAYSTACK"),
      status: resolvedVenueBookingStatus,
      reference: b.paymentReference || b.paystackReference || `VEN_${String(b._id).slice(-6)}`,
      customerName: buyerName,
      customerEmail: payerGuest?.email || b.buyer?.email || "",
      bookingUnit: b.bookingUnit || "day",
      duration: b.duration || 1,
      notes: "",
    });
  }

  // 4. Venue Cancellation Refunds (supports multi-installment settlements accurately by date)
  for (const r of venueRefunds) {
    const vName =
      r.eventCenterId?.venueName ||
      venueNameById.get(String(r.eventCenterId?._id || r.eventCenterId)) ||
      "Venue booking";
    const customerName =
      r.buyer?.fullName ||
      `${r.buyer?.firstName || ""} ${r.buyer?.surname || ""}`.trim() ||
      "Guest";
    const customerEmail = r.buyer?.email || "";

    if (Array.isArray(r.installments) && r.installments.length > 0) {
      r.installments.forEach((inst, idx) => {
        const instDate = inst.markedPaidAt || inst.confirmedAt || inst.paidAt || r.createdAt;
        const instMinor = inst.amountMinor ?? 0;
        if (!instMinor) return;
        entries.push({
          id: `${r._id}-inst-${inst.settlementId || idx}`,
          title: `Cancellation Refund (Installment ${idx + 1}) - ${vName}`,
          listingId: String(r.eventCenterId?._id || r.eventCenterId || ""),
          listingType: "EventCenter",
          listingTitle: vName,
          category: "VENUE_REFUND",
          subCategory: "CANCELLATION_REFUND",
          date: instDate,
          amount: instMinor / 100,
          grossAmount: instMinor / 100,
          platformFee: 0,
          currency: r.currency || "NGN",
          type: "out",
          paymentMethod: "BANK_TRANSFER",
          status: inst.confirmedAt ? "CONFIRMED_BY_BUYER" : "MARKED_PAID",
          reference: inst.organiserReference || r.organiserReference || `DIRECT-${r._id}-${idx + 1}`,
          customerName,
          customerEmail,
          notes: "",
        });
      });
      continue;
    }

    if (!r.markedPaidAt && r.status !== "CONFIRMED_BY_BUYER") continue;
    entries.push({
      id: String(r._id),
      title: `Cancellation Refund - ${vName}`,
      listingId: String(r.eventCenterId?._id || r.eventCenterId || ""),
      listingType: "EventCenter",
      listingTitle: vName,
      category: "VENUE_REFUND",
      subCategory: "CANCELLATION_REFUND",
      date: r.markedPaidAt || r.confirmedAt || r.createdAt,
      amount: (r.sentMinor ?? r.amountMinor ?? 0) / 100,
      grossAmount: (r.sentMinor ?? r.amountMinor ?? 0) / 100,
      platformFee: 0,
      currency: r.currency || "NGN",
      type: "out",
      paymentMethod: "BANK_TRANSFER",
      status: r.status || "MARKED_PAID",
      reference: r.organiserReference || `DIRECT-${r._id}`,
      customerName,
      customerEmail,
      notes: "",
    });
  }

  // 5. Manual Venue Booking Opening Deposits
  for (const b of manualBookings) {
    const op = opsByBookingId.get(String(b._id || b.bookingId));
    const openingMinor =
      op?.openingPaidMinor ??
      Math.round((b.paymentStatus === "COMPLETED" ? b.totalPrice?.amount || 0 : b.depositAmount || 0) * 100);
    if (openingMinor <= 0) continue;
    const vId = String(b.eventCenter?._id || b.eventCenter || "");
    const vName = b.eventCenter?.venueName || venueNameById.get(vId) || "Event Venue";
    entries.push({
      id: `manual-open-${b._id}`,
      title: `Manual Booking - ${vName}`,
      listingId: vId,
      listingType: "EventCenter",
      listingTitle: vName,
      category: "VENUE_BOOKING",
      subCategory: "MANUAL_BOOKING",
      date: b.createdAt || op?.createdAt || b.dates?.[0]?.date || new Date(),
      amount: openingMinor / 100,
      grossAmount: openingMinor / 100,
      platformFee: 0,
      currency: b.totalPrice?.currency || "NGN",
      type: "in",
      paymentMethod: "DIRECT",
      status: "COMPLETED",
      reference: String(b._id),
      customerName: b.guestName || b.guestDetails?.fullName || "Walk-in Client",
      customerEmail: b.guestDetails?.email || "",
      notes: "",
    });
  }

  // 6. Booking Operations Payments (Installments, Reschedule Top-ups, Retained Deposits, Manual/Reschedule Refunds)
  const platformVenueBookingById = new Map(venueBookings.map((b) => [String(b._id), b]));
  for (const op of operations) {
    const vId = String(op.eventCenter || "");
    const vName = venueNameById.get(vId) || "Event Venue";
    const isManualBooking = String(op.bookingId || "").startsWith("manual-");
    const matchedPlatform = platformVenueBookingById.get(String(op.bookingId || ""));
    const guestName =
      op.bookingSnapshot?.guestName ||
      op.bookingSnapshot?.guestDetails?.fullName ||
      matchedPlatform?.guestDetails?.fullName ||
      (matchedPlatform?.buyer
        ? `${matchedPlatform.buyer.firstName || ""} ${matchedPlatform.buyer.surname || ""}`.trim()
        : "") ||
      "Client";
    const guestEmail =
      op.bookingSnapshot?.guestDetails?.email ||
      matchedPlatform?.guestDetails?.email ||
      matchedPlatform?.buyer?.email ||
      "";
    const currency =
      op.agreedPrice?.currency ||
      op.bookingSnapshot?.totalPrice?.currency ||
      matchedPlatform?.totalPrice?.currency ||
      "NGN";

    for (const p of op.payments || []) {
      if (!["PAYMENT", "REFUND", "SECURITY_FORFEIT"].includes(p.kind)) continue;
      const isRefund = p.kind === "REFUND";
      const isForfeit = p.kind === "SECURITY_FORFEIT";
      const grossMinor = p.amountMinor || 0;
      const feeMinor = isRefund || isForfeit ? 0 : p.platformFeeMinor || 0;
      const netMinor = isRefund || isForfeit ? grossMinor : Math.max(0, grossMinor - feeMinor);
      const isPaystackReschedule = !isRefund && !isForfeit && String(p.method || "").toUpperCase() === "PAYSTACK";
      const title = isRefund
        ? `${op.rescheduleAdjustment ? "Reschedule Refund" : "Manual Refund"} - ${vName}`
        : isForfeit
          ? `Retained Security Deposit - ${vName}`
          : op.rescheduleAdjustment
            ? `${isPaystackReschedule ? "Instant Reschedule Top-up" : "Direct Reschedule Payment"} - ${vName}`
            : `Manual Booking Payment - ${vName}`;
      entries.push({
        id: `op-${op._id}-${p.id}`,
        title,
        listingId: vId,
        listingType: "EventCenter",
        listingTitle: vName,
        category: isRefund ? "VENUE_REFUND" : "VENUE_BOOKING",
        subCategory: isRefund
          ? op.rescheduleAdjustment
            ? "RESCHEDULE_REFUND"
            : "MANUAL_REFUND"
          : isForfeit
            ? "DIRECT_PAYMENT"
            : op.rescheduleAdjustment
              ? isPaystackReschedule
                ? "RESCHEDULE_PLATFORM"
                : "RESCHEDULE_DIRECT"
              : isManualBooking
                ? "MANUAL_BOOKING"
                : "DIRECT_PAYMENT",
        date: p.at || op.updatedAt || new Date(),
        amount: netMinor / 100,
        grossAmount: grossMinor / 100,
        platformFee: feeMinor / 100,
        currency,
        type: isRefund ? "out" : "in",
        paymentMethod: p.method || "DIRECT",
        status: "COMPLETED",
        reference: p.reference || p.id,
        customerName: guestName,
        customerEmail: guestEmail,
        notes: p.reason || "",
      });
    }
  }

  // 7. Venue Bank Payouts (optional in main ledger, included when requested)
  if (includePayouts) {
    for (const p of payouts) {
      if (p.status === "CANCELLED") continue;
      const vName = p.booking?.eventCenter?.venueName || "Venue booking";
      const normalizedStatus =
        p.status === "SUCCESS"
          ? "COMPLETED"
          : p.status === "FAILED" || p.status === "NEEDS_ATTENTION"
            ? "FAILED"
            : "PENDING";
      entries.push({
        id: `payout-${p._id}`,
        payoutId: String(p._id),
        title: `Bank Payout - ${vName}`,
        listingId: String(p.booking?.eventCenter?._id || ""),
        listingType: "EventCenter",
        listingTitle: vName,
        category: "VENUE_PAYOUT",
        subCategory: "BANK_PAYOUT",
        date: p.settledAt || p.updatedAt || p.createdAt,
        amount: (p.amountMinor || 0) / 100,
        grossAmount: (p.amountMinor || 0) / 100,
        platformFee: 0,
        currency: p.currency || "NGN",
        type: "out",
        paymentMethod: "BANK_TRANSFER",
        status: normalizedStatus,
        rawStatus: p.status,
        reference: p.settlementReference || p.reference || `PAY_${String(p._id).slice(-6)}`,
        hasReceipt: Boolean(p.receipt?.uploadedAt),
        customerName: "",
        customerEmail: "",
        notes: p.notes || "",
      });
    }
  }

  // 8. Logged Operating Expenses
  if (includeExpenses) {
    for (const exp of expenses) {
      if (exp.isDeleted) continue;
      entries.push({
        id: `exp-${exp._id}`,
        title: `Expense - ${exp.title}`,
        listingId: exp.listingId ? String(exp.listingId) : "",
        listingType: exp.listingType || "General",
        listingTitle: exp.listingTitle || "General Operations",
        category: "EXPENSE",
        subCategory: exp.category || "OTHER",
        date: exp.incurredAt || exp.createdAt,
        amount: (exp.amountMinor || 0) / 100,
        grossAmount: (exp.amountMinor || 0) / 100,
        platformFee: 0,
        currency: exp.currency || "NGN",
        type: "out",
        paymentMethod: exp.paymentMethod || "BANK_TRANSFER",
        status: "RECORDED",
        reference: exp.reference || `EXP_${String(exp._id).slice(-6)}`,
        customerName: exp.vendorName || "",
        customerEmail: "",
        notes: exp.notes || "",
      });
    }
  }

  return entries.sort((a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime());
}

function filterLedgerEntries(entries = [], query = {}) {
  const {
    category = "ALL",
    search = "",
    from,
    to,
    listingId,
    listingType,
    currency,
  } = query;

  const startMs = isValidDate(from) ? new Date(from).getTime() : null;
  let endMs = null;
  if (isValidDate(to)) {
    const end = new Date(to);
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(to))) end.setUTCHours(23, 59, 59, 999);
    endMs = end.getTime();
  }
  const needle = String(search || "").trim().toLowerCase();
  const upperCat = String(category || "ALL").toUpperCase();
  const upperCurr = currency ? String(currency).trim().toUpperCase() : "";

  return entries.filter((t) => {
    if (startMs !== null || endMs !== null) {
      const ts = new Date(t.date || 0).getTime();
      if (startMs !== null && ts < startMs) return false;
      if (endMs !== null && ts > endMs) return false;
    }
    if (listingId && String(t.listingId) !== String(listingId)) return false;
    if (listingType && t.listingType !== listingType) return false;
    if (upperCurr && (t.currency || "NGN").toUpperCase() !== upperCurr) return false;

    if (upperCat === "TICKETS" && t.category !== "TICKET_SALE") return false;
    if (upperCat === "TICKET_COMPLETED" && (t.category !== "TICKET_SALE" || String(t.status || "").toUpperCase() !== "COMPLETED")) return false;
    if (upperCat === "TICKET_PENDING" && (t.category !== "TICKET_SALE" || String(t.status || "").toUpperCase() === "COMPLETED")) return false;
    if (upperCat === "EVENT_REFUNDS" && t.category !== "EVENT_REFUND") return false;
    if (
      upperCat === "VENUES" &&
      !(["VENUE_BOOKING", "VENUE_REFUND", "VENUE_PAYOUT"].includes(t.category) || ["INSTANT_BOOKING", "REVIEW_BOOKING"].includes(t.subCategory))
    ) {
      return false;
    }
    if (
      upperCat === "MANUAL" &&
      !["MANUAL_BOOKING", "DIRECT_PAYMENT", "DIRECT_RESCHEDULE", "RESCHEDULE_DIRECT", "MANUAL_TICKET", "COMP_TICKET"].includes(t.subCategory)
    ) {
      return false;
    }
    if (
      upperCat === "RESCHEDULE" &&
      !["INSTANT_RESCHEDULE", "DIRECT_RESCHEDULE", "RESCHEDULE_PLATFORM", "RESCHEDULE_DIRECT", "RESCHEDULE_REFUND"].includes(t.subCategory)
    ) {
      return false;
    }
    if (
      upperCat === "REFUNDS" &&
      !(
        ["VENUE_REFUND", "EVENT_REFUND"].includes(t.category) ||
        ["CANCELLATION_REFUND", "RESCHEDULE_REFUND", "EVENT_CANCELLATION_REFUND"].includes(t.subCategory)
      )
    ) {
      return false;
    }
    if (upperCat === "PAYOUTS" && t.category !== "VENUE_PAYOUT") return false;
    if (upperCat === "EXPENSES" && t.category !== "EXPENSE") return false;

    if (needle) {
      const hay = [t.title, t.customerName, t.customerEmail, t.reference, t.listingTitle, t.notes]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

function summarizeLedgerEntries(entries = []) {
  const byCurrency = new Map();
  const getRow = (currency) => {
    const code = currency || "NGN";
    if (!byCurrency.has(code)) {
      byCurrency.set(code, {
        currency: code,
        totalIn: 0,
        totalRefunds: 0,
        totalExpenses: 0,
        totalOut: 0,
        net: 0,
        count: 0,
      });
    }
    return byCurrency.get(code);
  };

  for (const item of entries) {
    // Only sum confirmed/completed inflows and recorded outflows (skip failed/cancelled/pending inflows)
    const status = String(item.status || "").toUpperCase();
    const isCountedInflow = item.type === "in" && status === "COMPLETED";
    const isCountedOutflow =
      item.type === "out" &&
      item.category !== "VENUE_PAYOUT" &&
      !["FAILED", "CANCELLED"].includes(status);

    const row = getRow(item.currency || "NGN");
    row.count += 1;
    if (isCountedInflow) {
      row.totalIn += Number(item.amount || 0);
    } else if (isCountedOutflow) {
      const amt = Number(item.amount || 0);
      row.totalOut += amt;
      if (item.category === "EXPENSE") row.totalExpenses += amt;
      else row.totalRefunds += amt;
    }
  }

  const rows = [...byCurrency.values()].map((r) => ({
    ...r,
    totalIn: Number(r.totalIn.toFixed(2)),
    totalRefunds: Number(r.totalRefunds.toFixed(2)),
    totalExpenses: Number(r.totalExpenses.toFixed(2)),
    totalOut: Number(r.totalOut.toFixed(2)),
    net: Number((r.totalIn - r.totalOut).toFixed(2)),
  }));

  const primary = rows.find((r) => r.currency === "NGN") || rows[0] || {
    currency: "NGN",
    totalIn: 0,
    totalRefunds: 0,
    totalExpenses: 0,
    totalOut: 0,
    net: 0,
    count: 0,
  };

  return {
    count: entries.length,
    primaryCurrency: primary.currency,
    totalIn: primary.totalIn,
    totalOut: primary.totalOut,
    totalRefunds: primary.totalRefunds,
    totalExpenses: primary.totalExpenses,
    net: primary.net,
    byCurrency: rows,
  };
}

/**
 * Compute real annual tax & earnings statements across every fiscal year with
 * recorded activity (plus the current calendar year YTD).
 */
function buildAnnualTaxSummary({
  entries = [],
  payouts = [],
  currentYear = new Date().getUTCFullYear(),
}) {
  const years = new Set([currentYear]);
  for (const e of entries) {
    if (isValidDate(e.date)) years.add(new Date(e.date).getUTCFullYear());
  }
  for (const p of payouts) {
    const dt = p.settledAt || p.updatedAt || p.createdAt;
    if (isValidDate(dt)) years.add(new Date(dt).getUTCFullYear());
  }

  const sortedYears = [...years].sort((a, b) => b - a);
  const statements = [];

  for (const year of sortedYears) {
    const start = Date.UTC(year, 0, 1, 0, 0, 0, 0);
    const end = Date.UTC(year, 11, 31, 23, 59, 59, 999);
    const inYear = (d) => {
      if (!isValidDate(d)) return false;
      const t = new Date(d).getTime();
      return t >= start && t <= end;
    };

    const byCurrency = new Map();
    const get = (currency) => {
      const code = currency || "NGN";
      if (!byCurrency.has(code)) {
        byCurrency.set(code, {
          currency: code,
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
        });
      }
      return byCurrency.get(code);
    };

    for (const item of entries) {
      if (!inYear(item.date)) continue;
      if (item.category === "VENUE_PAYOUT" || item.subCategory === "COMP_TICKET") continue;
      const status = String(item.status || "").toUpperCase();
      const row = get(item.currency || "NGN");

      if (item.type === "in" && status === "COMPLETED") {
        row.grossRevenue += Number(item.grossAmount ?? item.amount ?? 0);
        row.platformFeesDeducted += Number(item.platformFee || 0);
        row.transactionCount += 1;
        if (item.category === "TICKET_SALE") {
          row.ticketNetRevenue += Number(item.amount || 0);
        } else if (item.category === "VENUE_BOOKING") {
          row.venueNetRevenue += Number(item.amount || 0);
        }
        if (
          ["MANUAL_BOOKING", "DIRECT_PAYMENT", "RESCHEDULE_DIRECT", "MANUAL_TICKET"].includes(
            item.subCategory,
          )
        ) {
          row.directCollections += Number(item.amount || 0);
        }
      } else if (item.type === "out" && !["FAILED", "CANCELLED"].includes(status)) {
        row.transactionCount += 1;
        if (item.category === "EXPENSE") {
          row.totalExpenses += Number(item.amount || 0);
        } else {
          row.refundsSent += Number(item.amount || 0);
        }
      }
    }

    for (const p of payouts) {
      if (p.status !== "SUCCESS") continue;
      if (!inYear(p.settledAt || p.updatedAt || p.createdAt)) continue;
      const row = get(p.currency || "NGN");
      row.payoutsSettled += (p.amountMinor || 0) / 100;
    }

    if (byCurrency.size === 0) {
      get("NGN");
    }

    const currencies = [...byCurrency.values()].map((r) => {
      const netBeforeExp = r.ticketNetRevenue + r.venueNetRevenue - r.refundsSent;
      const netTaxable = netBeforeExp - r.totalExpenses;
      return {
        ...r,
        grossRevenue: Number(r.grossRevenue.toFixed(2)),
        platformFeesDeducted: Number(r.platformFeesDeducted.toFixed(2)),
        ticketNetRevenue: Number(r.ticketNetRevenue.toFixed(2)),
        venueNetRevenue: Number(r.venueNetRevenue.toFixed(2)),
        directCollections: Number(r.directCollections.toFixed(2)),
        refundsSent: Number(r.refundsSent.toFixed(2)),
        totalExpenses: Number(r.totalExpenses.toFixed(2)),
        netEarningsBeforeExpenses: Number(netBeforeExp.toFixed(2)),
        netTaxableIncome: Number(netTaxable.toFixed(2)),
        payoutsSettled: Number(r.payoutsSettled.toFixed(2)),
      };
    });

    const primary = currencies.find((c) => c.currency === "NGN") || currencies[0];
    statements.push({
      year,
      label: year === currentYear ? `${year} (Year to Date)` : String(year),
      isYearToDate: year === currentYear,
      primaryCurrency: primary.currency,
      ...primary,
      currencies,
    });
  }

  return statements;
}

function formatLedgerCsv(entries = []) {
  const headers = [
    "Date",
    "Direction",
    "Category",
    "Sub-Category",
    "Description",
    "Listing Type",
    "Listing",
    "Customer / Vendor",
    "Email",
    "Payment Method",
    "Status",
    "Reference",
    "Gross Amount",
    "Platform Fee",
    "Net Amount",
    "Currency",
    "Notes",
  ];
  const lines = ["\uFEFF" + formatCsvRow(headers)];
  for (const e of entries) {
    lines.push(
      formatCsvRow([
        formatDateForCsv(e.date),
        e.type === "out" ? "OUTFLOW" : "INFLOW",
        e.category || "",
        e.subCategory || "",
        e.title || "",
        e.listingType || "",
        e.listingTitle || "",
        e.customerName || "",
        e.customerEmail || "",
        e.paymentMethod || "",
        e.status || "",
        e.reference || "",
        Number(e.grossAmount ?? e.amount ?? 0).toFixed(2),
        Number(e.platformFee || 0).toFixed(2),
        (e.type === "out" ? -Math.abs(Number(e.amount || 0)) : Number(e.amount || 0)).toFixed(2),
        e.currency || "NGN",
        e.notes || "",
      ]),
    );
  }
  return lines.join("\r\n") + "\r\n";
}

function generateTaxStatementPDF({ statement, organiserName, organiserEmail, entries = [] }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 50 });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const pageWidth = doc.page.width - 100;
    const fmt = (val, curr) =>
      `${curr || statement.primaryCurrency || "NGN"} ${Number(val || 0).toLocaleString("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}`;

    // Header
    doc.fontSize(22).font("Helvetica-Bold").fillColor("#111111").text("Munasaba", 50, 50);
    doc
      .fontSize(10)
      .font("Helvetica")
      .fillColor("#666666")
      .text("Annual Earnings & Tax Summary Statement", 50, 76);

    doc
      .fontSize(12)
      .font("Helvetica-Bold")
      .fillColor("#111111")
      .text(`Fiscal Year: ${statement.label}`, 300, 52, { width: 245, align: "right" });
    doc
      .fontSize(9)
      .font("Helvetica")
      .fillColor("#666666")
      .text(`Generated: ${new Date().toISOString().slice(0, 10)}`, 300, 70, { width: 245, align: "right" });

    doc.moveTo(50, 102).lineTo(50 + pageWidth, 102).strokeColor("#E5E7EB").lineWidth(1).stroke();

    // Account Holder
    doc.fontSize(9).font("Helvetica-Bold").fillColor("#6B7280").text("ACCOUNT HOLDER", 50, 118);
    doc.fontSize(11).font("Helvetica-Bold").fillColor("#111111").text(organiserName || "Munasaba Host", 50, 132);
    if (organiserEmail) {
      doc.fontSize(9).font("Helvetica").fillColor("#4B5563").text(organiserEmail, 50, 147);
    }

    let y = 178;

    for (const currRow of statement.currencies || [statement]) {
      if (y > 660) {
        doc.addPage();
        y = 50;
      }
      doc
        .fontSize(12)
        .font("Helvetica-Bold")
        .fillColor("#111111")
        .text(`Financial Summary (${currRow.currency})`, 50, y);
      y += 22;

      const rows = [
        ["Gross Booking & Ticket Revenue", fmt(currRow.grossRevenue, currRow.currency)],
        ["Less: Munasaba Platform Fees", `-${fmt(currRow.platformFeesDeducted, currRow.currency)}`],
        ["Net Ticket Sales Collections", fmt(currRow.ticketNetRevenue, currRow.currency)],
        ["Net Venue Booking Collections", fmt(currRow.venueNetRevenue, currRow.currency)],
        ["Direct / Manual Offline Collections (included above)", fmt(currRow.directCollections, currRow.currency)],
        ["Less: Recorded Refunds Sent", `-${fmt(currRow.refundsSent, currRow.currency)}`],
        ...(currRow.totalExpenses > 0
          ? [
              ["Net Earnings Before Operating Expenses", fmt(currRow.netEarningsBeforeExpenses, currRow.currency)],
              ["Less: Logged Operating Expenses", `-${fmt(currRow.totalExpenses, currRow.currency)}`],
            ]
          : []),
        ["Estimated Net Taxable Income (P&L)", fmt(currRow.netTaxableIncome, currRow.currency), true],
        ["Venue Bank Payouts Settled", fmt(currRow.payoutsSettled, currRow.currency)],
        ["Total Recorded Ledger Entries", String(currRow.transactionCount || 0)],
      ];

      for (const [label, value, highlight] of rows) {
        if (highlight) {
          doc.rect(50, y - 4, pageWidth, 24).fill("#F3F4F6");
        }
        doc
          .fontSize(highlight ? 10.5 : 9.5)
          .font(highlight ? "Helvetica-Bold" : "Helvetica")
          .fillColor("#111111")
          .text(label, 58, y + 2, { width: 320 });
        doc
          .fontSize(highlight ? 10.5 : 9.5)
          .font("Helvetica-Bold")
          .fillColor(highlight ? "#047857" : "#111111")
          .text(value, 380, y + 2, { width: pageWidth - 338, align: "right" });
        y += 24;
        doc.moveTo(50, y - 2).lineTo(50 + pageWidth, y - 2).strokeColor("#F3F4F6").lineWidth(0.5).stroke();
      }
      y += 18;
    }

    // Recent ledger lines (up to 20 most recent for this fiscal year)
    const yearEntries = entries
      .filter((e) => isValidDate(e.date) && new Date(e.date).getUTCFullYear() === statement.year)
      .slice(0, 20);

    if (yearEntries.length > 0) {
      if (y > 600) {
        doc.addPage();
        y = 50;
      }
      doc.fontSize(11).font("Helvetica-Bold").fillColor("#111111").text(`Activity Excerpt (Latest ${yearEntries.length} Entries)`, 50, y);
      y += 18;
      doc.fontSize(8).font("Helvetica-Bold").fillColor("#6B7280");
      doc.text("DATE", 50, y, { width: 70 });
      doc.text("DESCRIPTION", 125, y, { width: 220 });
      doc.text("STATUS", 350, y, { width: 75 });
      doc.text("NET AMOUNT", 430, y, { width: pageWidth - 380, align: "right" });
      y += 14;
      doc.moveTo(50, y).lineTo(50 + pageWidth, y).strokeColor("#D1D5DB").lineWidth(0.8).stroke();
      y += 6;

      for (const item of yearEntries) {
        if (y > 740) {
          doc.addPage();
          y = 50;
        }
        const dateStr = isValidDate(item.date) ? new Date(item.date).toISOString().slice(0, 10) : "-";
        const sign = item.type === "out" ? "-" : "+";
        doc.fontSize(8).font("Helvetica").fillColor("#111111");
        doc.text(dateStr, 50, y, { width: 70 });
        doc.text(String(item.title || "").slice(0, 46), 125, y, { width: 220 });
        doc.text(String(item.status || ""), 350, y, { width: 75 });
        doc.font("Helvetica-Bold").text(`${sign}${fmt(item.amount, item.currency)}`, 430, y, {
          width: pageWidth - 380,
          align: "right",
        });
        y += 16;
      }
    }

    // Legal Disclaimer Footer
    const footerY = Math.min(Math.max(y + 20, 720), doc.page.height - 65);
    doc
      .fontSize(7.5)
      .font("Helvetica")
      .fillColor("#6B7280")
      .text(
        "Tax Compliance Notice: Munasaba operates as a marketplace technology intermediary and does not withhold or remit income taxes on your behalf. Export the full CSV ledger for complete line-item records and consult a qualified accountant for tax filing.",
        50,
        footerY,
        { width: pageWidth, align: "left" },
      );

    doc.end();
  });
}

module.exports = {
  buildUnifiedLedgerEntries,
  filterLedgerEntries,
  summarizeLedgerEntries,
  buildAnnualTaxSummary,
  formatLedgerCsv,
  generateTaxStatementPDF,
};
