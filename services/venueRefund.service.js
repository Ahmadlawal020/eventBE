const { randomUUID } = require("crypto");
const mongoose = require("mongoose");
const Booking = require("../models/client/eventCenterBooking.schema");
const { getPaymentGateway } = require("./payment");
const {
  isBelowProviderRefundMinimum,
  minProviderRefundMinor,
  extractProviderErrorMessage,
} = require("./payment/refundLimits");
const { readFinanceSettings } = require("./financeSettings.service");
function refundOutcome(refund, booking) {
  if (!refund || Number(refund.amount) !== booking.refund.amountMinor || refund.currency !== booking.totalPrice.currency)
    return "NEEDS_ATTENTION";
  if (refund.status === "processed") return "PROCESSED";
  if (["pending", "processing"].includes(refund.status)) return "PENDING";
  return "NEEDS_ATTENTION";
}
async function processVenueRefund(id, Model = require("../models/client/eventCenterBooking.schema")) {
  // Strictly ESCROW-only: never run automatic Paystack refunds on SPLIT bookings or SPLIT reschedules.
  const token = randomUUID();
  const booking = await Model.findOneAndUpdate({
    _id: id, status: "CANCELLED",
    $and: [
      {
        $or: [
          { settlementModel: "ESCROW" },
          { settlementModel: { $exists: false }, checkoutSubaccount: { $in: [null, ""] } },
          { settlementModel: { $exists: false }, checkoutSubaccount: { $exists: false } },
        ],
      },
      { $or: [{ checkoutSubaccount: { $exists: false } }, { checkoutSubaccount: null }, { checkoutSubaccount: "" }] },
      { $or: [{ "refund.leaseUntil": { $exists: false } }, { "refund.leaseUntil": null }, { "refund.leaseUntil": { $lte: new Date() } }] },
    ],
    "refund.state": { $in: ["QUEUED", "SUBMITTING", "PENDING", "NEEDS_ATTENTION"] },
  }, { $set: { "refund.leaseUntil": new Date(Date.now() + 120000), "refund.leaseToken": token } }, { new: true });
  if (!booking) return;
  const filter = { _id: id, "refund.leaseToken": token };
  const gateway = getPaymentGateway();
  let state = booking.refund.state, providerId = booking.refund.providerId, lastError;
  try {
    let response;
    if (state === "QUEUED") {
      await readFinanceSettings();
      const currency = booking.totalPrice?.currency || "NGN";
      if (isBelowProviderRefundMinimum(booking.refund.amountMinor, currency, "eventCenter")) {
        state = "NEEDS_ATTENTION";
        lastError = `Refund amount (${currency} ${(booking.refund.amountMinor / 100).toFixed(2)}) is below Paystack's minimum accepted amount (${currency} ${(minProviderRefundMinor(currency, "eventCenter") / 100).toFixed(2)}). Waive the cancellation fee to meet the minimum or settle via manual bank transfer.`;
      } else {
        // Persist intent before the provider call. A crash must never trigger another blind POST.
        const claimed = await Model.updateOne({ ...filter, "refund.state": "QUEUED", "refund.leaseUntil": { $gt: new Date() } },
          { $set: { "refund.state": "SUBMITTING" }, $inc: { "refund.attempts": 1 } });
        if (!claimed.modifiedCount) return;
        state = "SUBMITTING";
        const totalMinor = Math.round(Number(booking.totalPrice?.amount || 0) * 100);
        const refundOpts = { currency };
        if (booking.refund.amountMinor > 0 && totalMinor > 0 && booking.refund.amountMinor < totalMinor) {
          refundOpts.amountMinor = booking.refund.amountMinor;
          refundOpts.customerNote = "Venue booking cancellation refund";
        }
        response = await gateway.refundPayment(booking.paymentReference, refundOpts);
      }
    } else if (providerId) response = await gateway.verifyRefund(providerId);
    else {
      const transaction = await gateway.verifyPayment(booking.paymentReference);
      const refunds = await gateway.listRefunds(transaction.id);
      // Multiple/partial refunds require an operator to reconcile, never another automatic POST.
      if (refunds.length === 1) response = refunds[0];
    }
    if (state !== "NEEDS_ATTENTION" || !lastError) {
      if (response?.id) providerId = String(response.id);
      state = refundOutcome(response, booking);
      if (state === "NEEDS_ATTENTION") {
        lastError =
          booking.refund.lastError ||
          "Refund outcome needs provider reconciliation. No additional refund was submitted.";
      }
    }
  } catch (error) {
    lastError = extractProviderErrorMessage(error);
    state = state === "QUEUED" ? "QUEUED" : "NEEDS_ATTENTION";
  }
  await mongoose.connection.transaction(async session => {
    const result = await Model.updateOne(filter, {
      $set: {
        "refund.state": state, "refund.providerId": providerId, "refund.lastError": lastError || "",
        "refund.leaseUntil": new Date(Date.now() + (state === "NEEDS_ATTENTION" ? 15 : 1) * 60000),
        paymentStatus: state === "PROCESSED" ? "REFUNDED" : state === "NEEDS_ATTENTION" ? "FAILED_REFUND" : "COMPLETED",
        paymentResolutionRequired: state !== "PROCESSED",
      }
    }, { session });
    if (result.modifiedCount && state === "PROCESSED") {
      await require("./management/financialLedger.service")
        .recordClientRefundLedger({
          sourceType: Model?.modelName || "EventCenterBooking",
          sourceId: booking._id,
          reference: booking.paymentReference || "",
          amountMinor: booking.refund.amountMinor,
          currency: booking.totalPrice?.currency || "NGN",
          settlementMethod: "PAYSTACK_REFUND",
          session,
        })
        .catch((err) => console.warn("[LEDGER VENUE WORKER REFUND]", err?.message || err));
      await require("./eventCenterRefundNotifications.service").queueNotices([{
        key: "venue-refunded:" + id, recipient: booking.buyer, type: "SYSTEM", title: "Refund completed",
        message: "The payment provider confirmed your venue booking refund.", data: { screen: "TicketDetails", ticketId: String(booking.booking || id), bookingId: String(id) },
      }], session);
    }
  });
}
async function processVenueRefunds() {
  // All ESCROW venue cancellations (unaccepted REVIEW bookings, Standard KYC INSTANT/REVIEW before payout)
  // are refunded via Paystack. Split-payment or already-disbursed bookings are settled manually.
  const eligibleEscrowFilter = {
    status: "CANCELLED",
    "cancellation.refundMode": { $ne: "DIRECT" },
    "refund.state": { $in: ["QUEUED", "SUBMITTING", "PENDING", "NEEDS_ATTENTION"] },
    $and: [
      {
        $or: [
          { settlementModel: "ESCROW" },
          { settlementModel: { $exists: false }, checkoutSubaccount: { $in: [null, ""] } },
          { settlementModel: { $exists: false }, checkoutSubaccount: { $exists: false } },
        ],
      },
      { $or: [{ "refund.leaseUntil": { $exists: false } }, { "refund.leaseUntil": null }, { "refund.leaseUntil": { $lte: new Date() } }] },
    ],
  };
  const RescheduleCheckout = require("../models/client/venueRescheduleCheckout.schema");
  const [due, dueReschedules] = await Promise.all([
    Booking.find(eligibleEscrowFilter).select("_id").limit(100).lean(),
    RescheduleCheckout.find(eligibleEscrowFilter).select("_id").limit(100).lean(),
  ]);
  let failed = 0;
  for (const booking of due) {
    try { await processVenueRefund(booking._id); }
    catch (error) { failed++; console.error("[VENUE REFUND]", String(booking._id), error.message); }
  }
  for (const attempt of dueReschedules) {
    try { await processVenueRefund(attempt._id, RescheduleCheckout); }
    catch (error) { failed++; console.error("[RESCHEDULE REFUND]", String(attempt._id), error.message); }
  }
  const [awaitingManualRefund, pendingApproval] = await Promise.all([
    Booking.countDocuments({
      paymentResolutionRequired: true,
      paymentStatus: { $ne: "REFUNDED" },
      $or: [
        { settlementModel: "SPLIT" },
        { checkoutSubaccount: { $exists: true, $nin: [null, ""] } },
        { "refund.state": "NEEDS_ATTENTION" },
      ],
    }),
    Booking.countDocuments({
      status: "CANCELLED",
      "refund.state": "PENDING_APPROVAL",
    }),
  ]);
  return { processed: due.length + dueReschedules.length, failed, awaitingManualRefund, pendingApproval };
}
module.exports = { processVenueRefund, processVenueRefunds, refundOutcome };
