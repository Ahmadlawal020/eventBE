const { randomUUID } = require("crypto");
const Booking = require("../models/client/eventCenterBooking.schema");
const { fail } = require("./venueAccess.service");
const missingTransaction = error => [400, 404].includes(error.response?.status) && /^transaction (?:not found|reference not found)[.!]?$/i.test(error.response?.data?.message || "");
function response(booking, pending = false) {
  return { success: true, message: pending ? "Your payment is being checked. Do not pay again. Retry verification or check payment history." : "Payment initialized successfully", data: {
    reference: booking.paymentReference, reservationExpiresAt: booking.reservationExpiresAt,
    checkoutPending: pending, ...(pending ? {} : { access_code: booking.checkoutAccessCode, authorization_url: booking.checkoutUrl }),
    pricing: { subtotalAmount: booking.subtotalPrice?.amount, totalAmount: booking.totalPrice.amount,
      platformFeeAmount: booking.platformFeeAmount, buyerFeeAmount: booking.buyerFeeAmount,
      gatewayFeeAmount: booking.buyerGatewayFeeAmount || 0,
      organiserFeeAmount: booking.organiserFeeAmount, organiserPayoutAmount: booking.organiserPayoutAmount,
      percentage: booking.feePercentage, mode: booking.feeMode },
  } };
}
async function resumeVenueCheckout(id, gateway, Booking = require("../models/client/eventCenterBooking.schema")) {
  let booking = await Booking.findById(id).select("+checkoutAccessCode +checkoutUrl +checkoutSubaccount");
  if (!booking) throw fail(404, "Booking not found.");
  if (booking.paymentStatus !== "PENDING" || booking.status !== "ACTIVE" || booking.paymentResolutionRequired || new Date(booking.reservationExpiresAt || 0) <= new Date()) return response(booking, true);
  if (booking.checkoutAccessCode) {
    try {
      const tx = await gateway.verifyPayment(booking.paymentReference);
      const txStatus = String(tx?.status || "").toLowerCase();
      if (txStatus === "success") return response(booking, true);
      if (["failed", "reversed"].includes(txStatus)) {
        await Booking.updateOne(
          { _id: id, status: "ACTIVE", paymentStatus: "PENDING" },
          { $unset: { checkoutAccessCode: 1, checkoutUrl: 1 } },
        );
        booking.checkoutAccessCode = undefined;
        booking.checkoutUrl = undefined;
      } else {
        return response(booking);
      }
    } catch {
      return response(booking);
    }
  }
  const token = randomUUID();
  const claimed = await Booking.findOneAndUpdate({ _id: id, paymentStatus: "PENDING", status: "ACTIVE", reservationExpiresAt: { $gt: new Date() },
    $or: [{ checkoutLockedUntil: null }, { checkoutLockedUntil: { $lte: new Date() } }] },
    { $set: { checkoutToken: token, checkoutLockedUntil: new Date(Date.now() + 90000) } }, { new: true }).select("+checkoutAccessCode +checkoutUrl +checkoutSubaccount");
  if (!claimed) return response(booking, true);
  booking = claimed;
  try {
    if (booking.checkoutAccessCode) return response(booking);
    // A retry must reconcile the original reference before attempting initialization.
    // Never change a reference, price or payout destination after an uncertain response.
    if (booking.checkoutAttemptedAt || !booking.checkoutSnapshotVersion) {
      try {
        const tx = await gateway.verifyPayment(booking.paymentReference);
        if (tx?.status && ["failed", "abandoned", "reversed"].includes(String(tx.status).toLowerCase()) && booking.checkoutSnapshotVersion) {
          const newReference = `${booking.paymentReference.split("-r")[0]}-r${Date.now().toString(36)}`;
          booking = await Booking.findOneAndUpdate(
            { _id: id, checkoutToken: token },
            { $set: { paymentReference: newReference, paystackReference: newReference } },
            { new: true },
          ).select("+checkoutAccessCode +checkoutUrl +checkoutSubaccount");
        } else {
          return response(booking, true);
        }
      } catch (error) {
        if (!missingTransaction(error)) return response(booking, true);
      }
    }
    // Older attempts lack an immutable split destination and cannot safely be initialized again.
    if (!booking.checkoutSnapshotVersion) return response(booking, true);
    const financeSettingsService = require("./financeSettings.service");
    const { paystack: paystackSettings } =
      typeof financeSettingsService.readFinanceSettings === "function"
        ? await financeSettingsService.readFinanceSettings()
        : { paystack: null };
    if (paystackSettings?.checkout?.onlineCheckoutEnabled === false) {
      throw fail(
        503,
        "Online card and bank payments are temporarily paused. Please try again shortly.",
      );
    }
    await Booking.updateOne({ _id: id, checkoutToken: token }, { $set: { checkoutAttemptedAt: new Date() } });
    const primaryVenueName = booking.venueSnapshot?.venueName || booking.eventCenter?.venueName || "";
    const isSplit = Boolean(booking.checkoutSubaccount) && booking.bookingMode !== "REVIEW" && booking.settlementModel !== "ESCROW";
    const resolvedSettlementModel = booking.settlementModel || (isSplit ? "SPLIT" : "ESCROW");
    const channels = paystackSettings?.checkout?.restrictChannels
      ? paystackSettings.checkout.enabledChannels
      : undefined;
    const splitFeeBearer =
      paystackSettings?.transfersAndWebhooks?.splitFeeBearer || "subaccount";
    const splitChargeMajor =
      splitFeeBearer === "account"
        ? Number(booking.platformFeeAmount || 0) + Number(booking.buyerGatewayFeeAmount || 0)
        : Number(booking.platformFeeAmount || 0);
    const payment = await gateway.initializePayment({ email: booking.payerEmail || booking.guestDetails?.email, amount: booking.totalPrice.amount,
      currency: booking.totalPrice.currency, reference: booking.paymentReference,
      subaccount: isSplit ? booking.checkoutSubaccount : undefined,
      transactionCharge: isSplit ? Math.round(splitChargeMajor * 100) : undefined,
      bearer: isSplit ? splitFeeBearer : undefined,
      channels,
      metadata: { type: "EVENT_CENTER", eventCenterId: String(booking.eventCenter), organiserId: String(booking.organiser),
        buyerId: String(booking.buyer), bookingMode: booking.bookingMode,
        saleChannel: booking.saleChannel || "ONLINE",
        settlementModel: resolvedSettlementModel,
        ...(booking.issuedBy ? { issuedBy: String(booking.issuedBy) } : {}),
        ...(primaryVenueName ? {
          venueName: primaryVenueName,
          custom_fields: [
            { display_name: "Event Center", variable_name: "event_center", value: primaryVenueName },
            { display_name: "Platform", variable_name: "platform", value: "Munasaba" },
          ],
        } : {}) },
    });
    if (!payment.access_code || !payment.authorization_url) return response(booking, true);
    const saved = await Booking.findOneAndUpdate({ _id: id, checkoutToken: token, status: "ACTIVE", paymentStatus: "PENDING", reservationExpiresAt: { $gt: new Date() } },
      { $set: { checkoutAccessCode: payment.access_code, checkoutUrl: payment.authorization_url } }, { new: true }).select("+checkoutAccessCode +checkoutUrl");
    return saved ? response(saved) : response(booking, true);
  } catch (error) {
    console.error("[VENUE CHECKOUT INIT ERROR]", {
      reference: booking.paymentReference,
      settlementModel: booking.settlementModel,
      status: error.response?.status,
      code: error.code,
      data: error.response?.data,
      message: error.message,
    });
    // Preserve the reference even if the gateway or persistence response was lost.
    return response(booking, true);
  } finally {
    await Booking.updateOne({ _id: id, checkoutToken: token }, { $unset: { checkoutToken: 1, checkoutLockedUntil: 1 } });
  }
}
module.exports = { resumeVenueCheckout };
