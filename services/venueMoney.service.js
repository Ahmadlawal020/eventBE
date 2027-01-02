const minor = n => Math.round(Number(n || 0) * 100);
function manualMoney(booking, record) {
  const opening = record?.openingPaidMinor ?? (booking.paymentStatus === "COMPLETED" ? minor(booking.totalPrice?.amount) : minor(booking.depositAmount));
  let gross = opening, refunded = 0;
  for (const p of record?.payments || []) {
    if (p.kind === "PAYMENT") gross += p.amountMinor;
    if (p.kind === "REFUND") refunded += p.amountMinor;
  }
  const net = gross - refunded;
  const retainedFeeMinor = booking.status === "CANCELLED"
    ? Math.min(Math.max(0, net), Math.max(0, Number(record?.cancellationFeeMinor || 0)))
    : 0;
  return {
    grossCollectedMinor: gross,
    refundedMinor: refunded,
    confirmedRefundMinor: (record?.refunds || []).filter(r => r.status === "CONFIRMED" || r.status === "SENT").reduce((n,r) => n + r.amountMinor, 0),
    approvedRefundMinor: (record?.refunds || []).filter(r => r.status === "APPROVED").reduce((n,r) => n + r.amountMinor, 0),
    netCollectedMinor: net,
    ...(retainedFeeMinor > 0 ? { retainedFeeMinor } : {}),
    refundDueMinor: Math.max(0, net - minor(record?.agreedPrice?.amount ?? booking.totalPrice?.amount)),
  };
}
function venueMoney(bookings, refunds = [], manualBookings = []) {
  const rows = new Map();
  const row = currency => {
    if (!rows.has(currency)) rows.set(currency, { currency, grossCollections: 0, fees: 0, refundsSent: 0, refundsConfirmed: 0, refundLiability: 0, netReceipts: 0 });
    return rows.get(currency);
  };
  for (const b of bookings) {
    const r = row(b.totalPrice?.currency || "NGN");
    if (!["COMPLETED", "REFUNDED", "FAILED_REFUND"].includes(b.paymentStatus)) continue;
    if (b.paymentResolutionRequired === true || b.status === "PENDING_REVIEW") continue;
    const gross = Math.max(0, minor(b.totalPrice.amount) - minor(b.buyerGatewayFeeAmount));
    r.grossCollections += gross;
    if (b.rescheduleLedger) {
      const ledger = b.rescheduleLedger;
      const extra = (ledger.payments || []).filter(p => p.kind === "PAYMENT").reduce((n,p) => n + p.amountMinor, 0);
      const returned = (ledger.payments || []).filter(p => p.kind === "REFUND").reduce((n,p) => n + p.amountMinor, 0);
      r.grossCollections += extra; r.refundsSent += returned;
      r.fees += (ledger.payments || []).filter(p => p.kind === "PAYMENT").reduce((n, p) => n + (p.platformFeeMinor || 0), 0);
      r.refundsConfirmed += (ledger.refunds || []).filter(f => f.status === "CONFIRMED").reduce((n,f) => n + f.amountMinor, 0);
      if (b.status !== "CANCELLED") r.refundLiability += Math.max(0, gross + extra - returned - minor(ledger.agreedPrice?.amount ?? b.totalPrice.amount));
    }
    const providerRefunded = b.paymentStatus === "REFUNDED" || b.refund?.state === "PROCESSED";
    r.fees += providerRefunded ? 0 : minor(b.platformFeeAmount);
    if (providerRefunded) {
      const amount = b.refund?.amountMinor ?? gross;
      r.refundsSent += amount; r.refundsConfirmed += amount;
    } else if (b.refund?.state) r.refundLiability += b.refund.amountMinor || gross;
  }
  for (const f of refunds) {
    const r = row(f.currency || "NGN");
    const sent = f.sentMinor ?? (f.markedPaidAt || f.status === "CONFIRMED_BY_BUYER" ? f.amountMinor : 0);
    r.refundsSent += sent;
    r.refundLiability += Math.max(0, f.amountMinor - sent);
    r.refundsConfirmed += f.confirmedMinor ?? (f.status === "CONFIRMED_BY_BUYER" ? f.amountMinor : 0);
  }
  for (const b of manualBookings) {
    const r = row(b.totalPrice?.currency || "NGN");
    const m = b.manualFinance || manualMoney(b);
    r.grossCollections += m.grossCollectedMinor;
    r.refundsSent += m.refundedMinor; r.refundsConfirmed += m.confirmedRefundMinor || 0;
    if (b.status !== "CANCELLED") r.refundLiability += Math.max(m.approvedRefundMinor || 0, m.refundDueMinor || 0);
    if (b.status === "CANCELLED") r.refundLiability += Math.max(0, m.netCollectedMinor - (m.retainedFeeMinor || 0));
  }
  return [...rows.values()].map(r => {
    r.netReceipts = r.grossCollections - r.fees - r.refundsSent;
    return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "number" ? v / 100 : v]));
  });
}
function organiserShareMinor(b) {
  if (Number.isFinite(b.organiserPayoutAmount)) return minor(b.organiserPayoutAmount);
  if (Number.isFinite(b.subtotalPrice?.amount)) return minor(b.subtotalPrice.amount);
  return Math.max(0, minor(b.totalPrice?.amount) - minor(b.platformFeeAmount) - minor(b.buyerGatewayFeeAmount));
}

function venueMoneyBreakdown(bookings = [], refunds = [], manualBookings = [], operations = []) {
  const rows = new Map();
  const row = (currency) => {
    if (!rows.has(currency)) {
      rows.set(currency, {
        currency,
        // Platform collections (organiser's share only, platform fee excluded)
        instantBookingsReceived: 0,
        reviewBookingsReceived: 0,
        pendingReviewEscrow: 0,
        reschedulePlatformReceived: 0,
        platformTotalReceived: 0,
        // Direct / offline collections (organiser's share only)
        manualBookingsReceived: 0,
        rescheduleDirectReceived: 0,
        directTotalReceived: 0,
        outstandingDirectBalance: 0,
        // Refunds & returns (organiser's share only)
        cancellationRefundsSent: 0,
        cancellationRefundsConfirmed: 0,
        cancellationRefundsOwed: 0,
        rescheduleRefundsSent: 0,
        rescheduleRefundsConfirmed: 0,
        rescheduleRefundsOwed: 0,
        totalRefundsSent: 0,
        totalRefundsConfirmed: 0,
        totalRefundsOwed: 0,
        // Net organiser earnings (100% platform-fee exempt)
        netOrganiserEarnings: 0,
      });
    }
    return rows.get(currency);
  };

  const opsByBookingId = new Map(operations.map((o) => [String(o.bookingId), o]));

  for (const b of bookings) {
    const r = row(b.totalPrice?.currency || "NGN");
    if (!["COMPLETED", "REFUNDED", "FAILED_REFUND"].includes(b.paymentStatus)) continue;
    if (b.paymentResolutionRequired === true) continue;
    const providerRefunded = b.paymentStatus === "REFUNDED" || b.refund?.state === "PROCESSED";
    const providerRefundPending = !providerRefunded && Boolean(b.refund?.state);
    const baseNet = organiserShareMinor(b);

    if (b.status === "PENDING_REVIEW") {
      if (!providerRefunded && !providerRefundPending) {
        r.pendingReviewEscrow += baseNet;
      }
      continue;
    }

    // If refunded by provider before payout, it was never settled to organiser
    // unless a partial cancellation fee was retained on the booking.
    if (!providerRefunded && !providerRefundPending) {
      if (b.bookingMode === "REVIEW") {
        r.reviewBookingsReceived += baseNet;
      } else {
        r.instantBookingsReceived += baseNet;
      }
    } else if (
      providerRefunded &&
      b.cancellation?.mode === "cancel" &&
      b.refund?.amountMinor != null &&
      baseNet > Number(b.refund.amountMinor)
    ) {
      const retainedNet = Math.max(0, baseNet - Number(b.refund.amountMinor));
      if (b.bookingMode === "REVIEW") {
        r.reviewBookingsReceived += retainedNet;
      } else {
        r.instantBookingsReceived += retainedNet;
      }
    }

    const ledger = b.rescheduleLedger || opsByBookingId.get(String(b._id));
    if (ledger?.rescheduleAdjustment) {
      let extraNet = 0;
      let returned = 0;
      for (const p of ledger.payments || []) {
        if (p.kind === "PAYMENT") {
          const netPayment = Math.max(0, (p.amountMinor || 0) - (p.platformFeeMinor || 0));
          extraNet += netPayment;
          if (String(p.method || "").toUpperCase() === "PAYSTACK") {
            r.reschedulePlatformReceived += netPayment;
          } else {
            r.rescheduleDirectReceived += netPayment;
          }
        } else if (p.kind === "REFUND") {
          returned += p.amountMinor || 0;
          r.rescheduleRefundsSent += p.amountMinor || 0;
        }
      }
      r.rescheduleRefundsConfirmed += (ledger.refunds || [])
        .filter((f) => f.status === "CONFIRMED")
        .reduce((n, f) => n + (f.amountMinor || 0), 0);

      if (b.status !== "CANCELLED") {
        const gross = Math.max(0, minor(b.totalPrice?.amount) - minor(b.buyerGatewayFeeAmount));
        const rawExtra = (ledger.payments || [])
          .filter((p) => p.kind === "PAYMENT")
          .reduce((n, p) => n + (p.amountMinor || 0), 0);
        const targetTotal = minor(ledger.agreedPrice?.amount ?? b.totalPrice?.amount);
        const paidTotal = gross + rawExtra - returned;
        const refundDue = Math.max(0, paidTotal - targetTotal);
        const balanceDue = Math.max(0, targetTotal - paidTotal);
        r.rescheduleRefundsOwed += refundDue;
        r.outstandingDirectBalance += balanceDue;
      }
    }
  }

  for (const f of refunds) {
    const r = row(f.currency || "NGN");
    const sent = f.sentMinor ?? (f.markedPaidAt || f.status === "CONFIRMED_BY_BUYER" ? f.amountMinor : 0);
    const confirmed = f.confirmedMinor ?? (f.status === "CONFIRMED_BY_BUYER" ? f.amountMinor : 0);
    const owed = Math.max(0, (f.amountMinor || 0) - sent);
    r.cancellationRefundsSent += sent;
    r.cancellationRefundsConfirmed += confirmed;
    r.cancellationRefundsOwed += owed;
  }

  for (const b of manualBookings) {
    const r = row(b.totalPrice?.currency || "NGN");
    const record = opsByBookingId.get(String(b._id || b.bookingId));
    const m = b.manualFinance || manualMoney(b, record);
    r.manualBookingsReceived += m.grossCollectedMinor;
    const isCancelOnly = (b.status === "CANCELLED" || Boolean(record?.partialCancellationAdjustment)) && !record?.rescheduleAdjustment;
    if (isCancelOnly) {
      r.cancellationRefundsSent += m.refundedMinor;
      r.cancellationRefundsConfirmed += m.confirmedRefundMinor || 0;
    } else {
      r.rescheduleRefundsSent += m.refundedMinor;
      r.rescheduleRefundsConfirmed += m.confirmedRefundMinor || 0;
    }
    if (b.status !== "CANCELLED") {
      const targetTotal = minor(record?.agreedPrice?.amount ?? b.totalPrice?.amount);
      const balanceDue = Math.max(0, targetTotal - m.netCollectedMinor);
      r.outstandingDirectBalance += balanceDue;
      const refundOwed = Math.max(m.approvedRefundMinor || 0, m.refundDueMinor || 0);
      if (isCancelOnly) {
        r.cancellationRefundsOwed += refundOwed;
      } else {
        r.rescheduleRefundsOwed += refundOwed;
      }
    } else {
      r.cancellationRefundsOwed += Math.max(0, m.netCollectedMinor - (m.retainedFeeMinor || 0));
    }
  }

  return [...rows.values()].map((r) => {
    r.platformTotalReceived =
      r.instantBookingsReceived + r.reviewBookingsReceived + r.reschedulePlatformReceived;
    r.directTotalReceived = r.manualBookingsReceived + r.rescheduleDirectReceived;
    r.totalRefundsSent = r.cancellationRefundsSent + r.rescheduleRefundsSent;
    r.totalRefundsConfirmed = r.cancellationRefundsConfirmed + r.rescheduleRefundsConfirmed;
    r.totalRefundsOwed = r.cancellationRefundsOwed + r.rescheduleRefundsOwed;
    r.netOrganiserEarnings =
      r.platformTotalReceived + r.directTotalReceived - r.totalRefundsSent;
    return Object.fromEntries(
      Object.entries(r).map(([k, v]) => [k, typeof v === "number" ? v / 100 : v]),
    );
  });
}

function venuePeriodMoney(bookings = [], refunds = [], manualBookings = [], operations = [], start, end = new Date()) {
  const inPeriod = (value) => {
    if (!value) return false;
    const t = new Date(value).getTime();
    return Number.isFinite(t) && t >= start.getTime() && t <= end.getTime();
  };
  const opsByBookingId = new Map((operations || []).map((o) => [String(o.bookingId), o]));
  const rows = new Map();
  const row = (currency) => {
    if (!rows.has(currency)) {
      rows.set(currency, {
        currency,
        grossCollections: 0,
        fees: 0,
        refundsSent: 0,
        refundsConfirmed: 0,
        refundLiability: 0,
        netReceipts: 0,
      });
    }
    return rows.get(currency);
  };

  for (const b of bookings) {
    if (!["COMPLETED", "REFUNDED", "FAILED_REFUND"].includes(b.paymentStatus)) continue;
    if (b.paymentResolutionRequired === true || b.status === "PENDING_REVIEW") continue;
    const providerRefunded = b.paymentStatus === "REFUNDED" || b.refund?.state === "PROCESSED";
    const providerRefundPending = !providerRefunded && Boolean(b.refund?.state);
    if (providerRefunded || providerRefundPending) continue;
    const r = row(b.totalPrice?.currency || "NGN");
    const gross = Math.max(0, minor(b.totalPrice?.amount) - minor(b.buyerGatewayFeeAmount));
    const collectedAt = b.referralPaymentAt || b.createdAt;
    if (inPeriod(collectedAt)) {
      r.grossCollections += gross;
      r.fees += minor(b.platformFeeAmount);
    }
    const ledger = b.rescheduleLedger || opsByBookingId.get(String(b._id));
    if (ledger?.rescheduleAdjustment) {
      for (const p of ledger.payments || []) {
        if (!inPeriod(p.at || ledger.updatedAt)) continue;
        if (p.kind === "PAYMENT") {
          r.grossCollections += p.amountMinor || 0;
          r.fees += p.platformFeeMinor || 0;
        } else if (p.kind === "REFUND") {
          r.refundsSent += p.amountMinor || 0;
        }
      }
      for (const f of ledger.refunds || []) {
        if (f.status === "CONFIRMED" && inPeriod(f.confirmedAt || f.sentAt)) {
          r.refundsConfirmed += f.amountMinor || 0;
        }
      }
    }
  }

  for (const f of refunds) {
    const r = row(f.currency || "NGN");
    if (Array.isArray(f.installments) && f.installments.length > 0) {
      for (const inst of f.installments) {
        if (inPeriod(inst.sentAt)) r.refundsSent += inst.amountMinor || 0;
        if (inPeriod(inst.confirmedAt)) r.refundsConfirmed += inst.amountMinor || 0;
      }
    } else {
      const sent = f.sentMinor ?? (f.markedPaidAt || f.status === "CONFIRMED_BY_BUYER" ? f.amountMinor : 0);
      if (sent > 0 && inPeriod(f.markedPaidAt || f.confirmedAt)) r.refundsSent += sent;
      const confirmed = f.confirmedMinor ?? (f.status === "CONFIRMED_BY_BUYER" ? f.amountMinor : 0);
      if (confirmed > 0 && inPeriod(f.confirmedAt || f.markedPaidAt)) r.refundsConfirmed += confirmed;
    }
  }

  for (const b of manualBookings) {
    const r = row(b.totalPrice?.currency || "NGN");
    const record = opsByBookingId.get(String(b._id || b.bookingId));
    const opening = record?.openingPaidMinor ?? (b.paymentStatus === "COMPLETED" ? minor(b.totalPrice?.amount) : minor(b.depositAmount));
    if (opening > 0 && inPeriod(b.createdAt || record?.createdAt)) {
      r.grossCollections += opening;
    }
    for (const p of record?.payments || []) {
      if (!inPeriod(p.at || record?.updatedAt)) continue;
      if (p.kind === "PAYMENT") r.grossCollections += p.amountMinor || 0;
      if (p.kind === "REFUND") r.refundsSent += p.amountMinor || 0;
    }
    for (const f of record?.refunds || []) {
      if (f.status === "CONFIRMED" && inPeriod(f.confirmedAt || f.sentAt)) {
        r.refundsConfirmed += f.amountMinor || 0;
      }
    }
  }

  return [...rows.values()].map((r) => {
    r.netReceipts = r.grossCollections - r.fees - r.refundsSent;
    return Object.fromEntries(
      Object.entries(r).map(([k, v]) => [k, typeof v === "number" ? v / 100 : v]),
    );
  });
}

async function loadVenueMoney(venueIds, manualBookings = []) {
  const ids = venueIds.map(String);
  const [bookings, refunds, allOperations] = await Promise.all([
    require("../models/client/eventCenterBooking.schema").find({ eventCenter: { $in: venueIds } })
      .select("eventCenter bookingUnit bookingMode totalPrice subtotalPrice organiserPayoutAmount paymentStatus paymentResolutionRequired platformFeeAmount buyerGatewayFeeAmount paymentChannel refund cancellation referralPaymentAt createdAt updatedAt status").lean(),
    require("../models/client/eventCenterRefund.schema").find({ eventCenterId: { $in: venueIds } })
      .select("eventCenterId bookingId amountMinor currency markedPaidAt confirmedAt status sentMinor confirmedMinor installments").lean(),
    require("../models/client/bookingOperations.schema").find({ eventCenter: { $in: venueIds } }).lean(),
  ]);
  const adjustments = allOperations.filter((op) => op.rescheduleAdjustment);
  for (const booking of bookings) booking.rescheduleLedger = adjustments.find(a => String(a.bookingId) === String(booking._id));
  const manual = manualBookings.filter(b => ids.includes(String(b.eventCenter?._id || b.eventCenter)));
  const currencies = venueMoney(bookings, refunds, manual);
  const breakdown = venueMoneyBreakdown(bookings, refunds, manual, allOperations);
  const perVenue = new Map(venueIds.map(id => [String(id), venueMoney(
    bookings.filter(b => String(b.eventCenter) === String(id)), refunds.filter(r => String(r.eventCenterId) === String(id)),
    manual.filter(b => String(b.eventCenter?._id || b.eventCenter) === String(id)))]));
  const byUnit = ["hour", "day"].map(unit => {
    const subset = bookings.filter(b => b.bookingUnit === unit), bookingIds = new Set(subset.map(b => String(b._id)));
    const values = venueMoney(subset, refunds.filter(r => bookingIds.has(String(r.bookingId))), manual.filter(b => b.bookingUnit === unit));
    return { _id: unit, revenue: values.reduce((sum, r) => sum + r.netReceipts, 0), currencies: values };
  });
  const period = (start, end = new Date()) =>
    venuePeriodMoney(bookings, refunds, manual, allOperations, start, end);
  return { currencies, breakdown, allOperations, perVenue, byUnit, period, bookings, refunds };
}
module.exports = { manualMoney, venueMoney, venueMoneyBreakdown, venuePeriodMoney, loadVenueMoney };
