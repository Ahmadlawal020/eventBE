const EventBooking = require("../models/client/eventBooking.schema");
const EventRefund = require("../models/client/eventRefund.schema");

const intMinor = (n) => Math.round(Number(n || 0));

function bookingNetMinor(b) {
  if (Number.isFinite(b.organiserPayoutAmount)) return intMinor(b.organiserPayoutAmount);
  if (Number.isFinite(b.subtotalAmount)) {
    const orgFee = Number.isFinite(b.organiserFeeAmount) ? intMinor(b.organiserFeeAmount) : 0;
    return Math.max(0, intMinor(b.subtotalAmount) - orgFee);
  }
  return Math.max(0, intMinor(b.totalAmount) - intMinor(b.platformFeeAmount) - intMinor(b.buyerGatewayFeeAmount));
}

function bookingGrossMinor(b) {
  if (Number.isFinite(b.subtotalAmount)) return intMinor(b.subtotalAmount);
  return intMinor(b.totalAmount);
}

function bookingPlatformFeeMinor(b) {
  if (Number.isFinite(b.platformFeeAmount)) return intMinor(b.platformFeeAmount);
  const buyerFee = Number.isFinite(b.buyerFeeAmount) ? intMinor(b.buyerFeeAmount) : 0;
  const orgFee = Number.isFinite(b.organiserFeeAmount) ? intMinor(b.organiserFeeAmount) : 0;
  return buyerFee + orgFee;
}

function isCountedEventBooking(b) {
  return (
    b.paymentStatus === "COMPLETED" &&
    b.paymentResolutionRequired !== true &&
    b.status !== "CANCELLED"
  );
}

/**
 * Full per-currency financial audit for Events (mirroring venueMoneyBreakdown).
 * All inputs are in integer minor units (kobo/cents) and outputs are converted
 * to major units.
 */
function eventMoneyBreakdown(bookings = [], refunds = []) {
  const rows = new Map();
  const row = (currency) => {
    const code = currency || "NGN";
    if (!rows.has(code)) {
      rows.set(code, {
        currency: code,
        onlineGrossSales: 0,
        onlinePlatformFees: 0,
        onlineNetReceived: 0,
        manualDoorSales: 0,
        compTicketsCount: 0,
        totalGrossSales: 0,
        totalPlatformFees: 0,
        totalOrganiserCollections: 0,
        refundsSent: 0,
        refundsConfirmed: 0,
        refundsOwed: 0,
        refundsDisputed: 0,
        refundsOverdue: 0,
        netEventEarnings: 0,
        completedOrdersCount: 0,
        manualOrdersCount: 0,
      });
    }
    return rows.get(code);
  };

  for (const b of bookings) {
    // Include completed bookings (and bookings whose event was later cancelled, since
    // direct refund obligations are tracked separately in EventRefund).
    if (b.paymentStatus !== "COMPLETED" || b.paymentResolutionRequired === true) continue;
    const r = row(b.currency || "NGN");
    const channel = b.saleChannel || "ONLINE";
    const net = bookingNetMinor(b);
    const gross = bookingGrossMinor(b);
    const fee = bookingPlatformFeeMinor(b);
    const itemQty = (b.items || []).reduce((sum, it) => sum + Number(it.quantity || 1), 0);

    if (channel === "COMP") {
      r.compTicketsCount += itemQty;
      continue;
    }

    // If an individual non-event-cancelled booking was marked CANCELLED without an EventRefund
    // (e.g. legacy cancelled booking), don't inflate active revenue unless a refund tracks it.
    if (b.status === "CANCELLED" && !b._hasRefundRecord) continue;

    if (channel === "MANUAL") {
      r.manualDoorSales += net;
      r.totalGrossSales += gross;
      r.manualOrdersCount += 1;
      r.completedOrdersCount += 1;
    } else {
      r.onlineGrossSales += gross;
      r.onlinePlatformFees += fee;
      r.onlineNetReceived += net;
      r.totalGrossSales += gross;
      r.totalPlatformFees += fee;
      r.completedOrdersCount += 1;
    }
  }

  for (const f of refunds) {
    const r = row(f.currency || "NGN");
    const amount = intMinor(f.amountMinor);
    const isSent = Boolean(f.markedPaidAt) || f.status === "CONFIRMED_BY_BUYER";
    const isConfirmed = f.status === "CONFIRMED_BY_BUYER";
    if (isSent) {
      r.refundsSent += amount;
    } else {
      r.refundsOwed += amount;
    }
    if (isConfirmed) {
      r.refundsConfirmed += amount;
    }
    if (f.status === "DISPUTED") {
      r.refundsDisputed += amount;
    }
    if (f.status === "OVERDUE" && !isSent) {
      r.refundsOverdue += amount;
    }
  }

  return [...rows.values()].map((r) => {
    r.totalOrganiserCollections = r.onlineNetReceived + r.manualDoorSales;
    r.netEventEarnings = r.totalOrganiserCollections - r.refundsSent;
    const countFields = new Set(["compTicketsCount", "completedOrdersCount", "manualOrdersCount"]);
    return Object.fromEntries(
      Object.entries(r).map(([k, v]) => [
        k,
        typeof v === "number" && !countFields.has(k) ? v / 100 : v,
      ]),
    );
  });
}

/**
 * Cash-basis event net receipts within [start, end].
 * Attributes sales to referralPaymentAt || createdAt, and refunds to markedPaidAt.
 */
function eventPeriodMoney(bookings = [], refunds = [], start, end = new Date()) {
  const inPeriod = (value) => {
    if (!value) return false;
    const t = new Date(value).getTime();
    return Number.isFinite(t) && t >= start.getTime() && t <= end.getTime();
  };
  const rows = new Map();
  const row = (currency) => {
    const code = currency || "NGN";
    if (!rows.has(code)) {
      rows.set(code, {
        currency: code,
        grossCollections: 0,
        fees: 0,
        refundsSent: 0,
        netReceipts: 0,
      });
    }
    return rows.get(code);
  };

  for (const b of bookings) {
    if (b.paymentStatus !== "COMPLETED" || b.paymentResolutionRequired === true) continue;
    if ((b.saleChannel || "ONLINE") === "COMP") continue;
    if (b.status === "CANCELLED" && !b._hasRefundRecord) continue;
    if (!inPeriod(b.referralPaymentAt || b.createdAt)) continue;
    const r = row(b.currency || "NGN");
    r.grossCollections += bookingGrossMinor(b);
    r.fees += bookingPlatformFeeMinor(b);
    r.netReceipts += bookingNetMinor(b);
  }

  for (const f of refunds) {
    const isSent = Boolean(f.markedPaidAt) || f.status === "CONFIRMED_BY_BUYER";
    if (!isSent) continue;
    if (!inPeriod(f.markedPaidAt || f.confirmedAt)) continue;
    const r = row(f.currency || "NGN");
    const amount = intMinor(f.amountMinor);
    r.refundsSent += amount;
    r.netReceipts -= amount;
  }

  return [...rows.values()].map((r) =>
    Object.fromEntries(
      Object.entries(r).map(([k, v]) => [k, typeof v === "number" ? v / 100 : v]),
    ),
  );
}

async function loadEventMoney(eventIds = []) {
  if (!eventIds.length) {
    return {
      breakdown: [],
      bookings: [],
      refunds: [],
      period: () => [],
    };
  }
  const [bookings, refunds] = await Promise.all([
    EventBooking.find({ eventId: { $in: eventIds } })
      .select(
        "eventId buyer guestDetails items subtotalAmount platformFeeAmount buyerFeeAmount organiserFeeAmount organiserPayoutAmount buyerGatewayFeeAmount gatewayFeeMinor totalAmount currency paymentStatus paymentMethod paymentChannel customerPaymentMethod saleChannel settlementModel refund paymentResolutionRequired paymentReference paystackReference status referralPaymentAt createdAt updatedAt notes issuedBy",
      )
      .lean(),
    EventRefund.find({ eventId: { $in: eventIds } })
      .select(
        "eventId bookingId ticketId buyer organiser amountMinor currency status dueAt markedPaidAt confirmedAt organiserReference createdAt updatedAt",
      )
      .lean(),
  ]);

  const refundedBookingIds = new Set(refunds.map((f) => String(f.bookingId)));
  for (const b of bookings) {
    if (refundedBookingIds.has(String(b._id))) b._hasRefundRecord = true;
  }

  const breakdown = eventMoneyBreakdown(bookings, refunds);
  const period = (start, end = new Date()) =>
    eventPeriodMoney(bookings, refunds, start, end);

  return { breakdown, bookings, refunds, period };
}

module.exports = {
  bookingNetMinor,
  bookingGrossMinor,
  bookingPlatformFeeMinor,
  isCountedEventBooking,
  eventMoneyBreakdown,
  eventPeriodMoney,
  loadEventMoney,
};
