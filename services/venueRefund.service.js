const { randomUUID } = require("crypto");
const mongoose = require("mongoose");
const Booking = require("../models/client/eventCenterBooking.schema");
const { getPaymentGateway } = require("./payment");
function refundOutcome(refund, booking) {
  if (!refund || Number(refund.amount) !== booking.refund.amountMinor || refund.currency !== booking.totalPrice.currency)
    return "NEEDS_ATTENTION";
  if (refund.status === "processed") return "PROCESSED";
  if (["pending", "processing"].includes(refund.status)) return "PENDING";
  return "NEEDS_ATTENTION";
}
async function processVenueRefund(id, Model = require("../models/client/eventCenterBooking.schema")) {
  // Never run automatic Paystack refunds on reschedule top-ups or split-payment checkouts.
  if (Model?.modelName === "VenueRescheduleCheckout") return;
  const token = randomUUID();
  const booking = await Model.findOneAndUpdate({
    _id: id, status: "CANCELLED",
    $and: [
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
      // Persist intent before the provider call. A crash must never trigger another blind POST.
      const claimed = await Model.updateOne({ ...filter, "refund.state": "QUEUED", "refund.leaseUntil": { $gt: new Date() } },
        { $set: { "refund.state": "SUBMITTING" }, $inc: { "refund.attempts": 1 } });
      if (!claimed.modifiedCount) return;
      state = "SUBMITTING";
      const totalMinor = Math.round(Number(booking.totalPrice?.amount || 0) * 100);
      const refundOpts = { currency: booking.totalPrice?.currency || "NGN" };
      if (booking.refund.amountMinor > 0 && totalMinor > 0 && booking.refund.amountMinor < totalMinor) {
        refundOpts.amountMinor = booking.refund.amountMinor;
        refundOpts.customerNote = "Venue booking cancellation refund";
      }
      response = await gateway.refundPayment(booking.paymentReference, refundOpts);
    } else if (providerId) response = await gateway.verifyRefund(providerId);
    else {
      const transaction = await gateway.verifyPayment(booking.paymentReference);
      const refunds = await gateway.listRefunds(transaction.id);
      // Multiple/partial refunds require an operator to reconcile, never another automatic POST.
      if (refunds.length === 1) response = refunds[0];
    }
    if (response?.id) providerId = String(response.id);
    state = refundOutcome(response, booking);
    if (state === "NEEDS_ATTENTION") lastError = "Refund outcome needs provider reconciliation. No additional refund was submitted.";
  } catch (error) {
    lastError = "Provider reconciliation unavailable: " + (error.response?.status || error.code || "network error");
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
    if (result.modifiedCount && state === "PROCESSED") await require("./eventCenterRefundNotifications.service").queueNotices([{
      key: "venue-refunded:" + id, recipient: booking.buyer, type: "SYSTEM", title: "Refund completed",
      message: "The payment provider confirmed your venue booking refund.", data: { screen: "TicketDetails", ticketId: String(booking.booking || id), bookingId: String(id) },
    }], session);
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
  const due = await Booking.find(eligibleEscrowFilter).select("_id").limit(100).lean();
  let failed = 0;
  for (const booking of due) {
    try { await processVenueRefund(booking._id); }
    catch (error) { failed++; console.error("[VENUE REFUND]", String(booking._id), error.message); }
  }
  const awaitingManualRefund = await Booking.countDocuments({
    paymentResolutionRequired: true,
    paymentStatus: { $ne: "REFUNDED" },
    $or: [
      { settlementModel: "SPLIT" },
      { checkoutSubaccount: { $exists: true, $nin: [null, ""] } },
      { "refund.state": "NEEDS_ATTENTION" },
    ],
  });
  return { processed: due.length, failed, awaitingManualRefund };
}
module.exports = { processVenueRefund, processVenueRefunds, refundOutcome };
