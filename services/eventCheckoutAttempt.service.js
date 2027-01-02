const crypto = require("crypto");
const Booking = require("../models/client/eventBooking.schema");
const Tickets = require("../models/client/userEventTicket.schema");
const fail = (message, statusCode = 409, extra = {}) => Object.assign(Error(message), { statusCode, ...extra });
function identity(body) {
  if (typeof body.idempotencyKey !== "string" || !/^[a-zA-Z0-9_-]{16,100}$/.test(body.idempotencyKey))
    throw fail("Refresh the app and start checkout with a valid attempt ID.", 400);
  const items = (Array.isArray(body.items) ? body.items : []).map(item => ({
    product: String(item.product), quantity: item.quantity, pricePerUnit: item.pricePerUnit || 0,
  })).sort((a,b) => a.product.localeCompare(b.product));
  const guest =
    body.guestDetails && typeof body.guestDetails === "object"
      ? {
          fullName: String(body.guestDetails.fullName || "").trim(),
          phoneNumber: String(body.guestDetails.phoneNumber || "").trim(),
          email: String(body.guestDetails.email || "").trim().toLowerCase(),
        }
      : undefined;
  return { checkoutKey: body.idempotencyKey,
    checkoutFingerprint: crypto.createHash("sha256").update(JSON.stringify({ eventId: String(body.eventId), paymentMethod: body.paymentMethod, items, ...(guest ? { guest } : {}) })).digest("hex") };
}
async function findAttempt(buyer, attempt) {
  const booking = await Booking.findOne({ buyer, checkoutKey: attempt.checkoutKey });
  if (booking && booking.checkoutFingerprint !== attempt.checkoutFingerprint) throw fail("Checkout attempt does not match this order.");
  return booking;
}
async function respond(bookingId, res) {
  let booking = await Booking.findById(bookingId).select("+checkoutAccessCode +checkoutUrl +checkoutSubaccount");
  if (!booking || booking.status === "CANCELLED" || booking.paymentResolutionRequired)
    throw fail("This checkout is closed. Check payment status before starting another order.", 409, { terminal: true, paymentReference: booking?.paymentReference });
  const publicBooking = () => {
    const data = booking.toObject();
    for (const key of ["checkoutAccessCode", "checkoutUrl", "checkoutSubaccount", "payoutDestination", "initializationToken", "checkoutFingerprint"]) delete data[key];
    return data;
  };
  const result = async payment => res.json({ success: true, data: { booking: publicBooking(), pricing: booking.checkoutPricing,
    ...(payment ? { payment } : { tickets: await Tickets.find({ bookingId, owner: booking.buyer }).lean() }) } });
  if (booking.paymentStatus === "COMPLETED") return result();
  if (booking.checkoutUrl && booking.checkoutAccessCode)
    return result({ reference: booking.paymentReference, access_code: booking.checkoutAccessCode, authorization_url: booking.checkoutUrl });
  if (booking.reservationExpiresAt <= new Date())
    throw fail("This checkout is awaiting payment reconciliation. Check its payment status.", 409, { paymentReference: booking.paymentReference });
  const token = crypto.randomUUID();
  const claimed = await Booking.findOneAndUpdate({ _id: bookingId, paymentStatus: "PENDING", status: "ACTIVE",
    $or: [{ initializationLockedUntil: null }, { initializationLockedUntil: { $lte: new Date() } }] },
    { $set: { initializationToken: token, initializationLockedUntil: new Date(Date.now() + 60000) } }, { new: true });
  if (!claimed) throw fail("Checkout is being prepared. Retry this same order shortly.", 409, { paymentReference: booking.paymentReference });
  try {
    booking = await Booking.findById(bookingId).select("+checkoutAccessCode +checkoutUrl +checkoutSubaccount");
    if (booking.status !== "ACTIVE" || booking.paymentResolutionRequired) throw fail("This checkout is closed. Check payment status.", 409, { terminal: true, paymentReference: booking.paymentReference });
    if (booking.paymentStatus === "COMPLETED") return result();
    if (booking.checkoutUrl && booking.checkoutAccessCode) return result({ reference: booking.paymentReference, access_code: booking.checkoutAccessCode, authorization_url: booking.checkoutUrl });
    const financeSettingsService = require("./financeSettings.service");
    const { paystack: paystackSettings } =
      typeof financeSettingsService.readFinanceSettings === "function"
        ? await financeSettingsService.readFinanceSettings()
        : { paystack: null };
    if (paystackSettings?.checkout?.onlineCheckoutEnabled === false) {
      throw fail(
        "Online card and bank payments are temporarily paused. Please try again shortly.",
        503,
        { paymentReference: booking.paymentReference },
      );
    }
    const gateway = require("./payment").getPaymentGateway();
    const isSplit = Boolean(booking.checkoutSubaccount) && booking.settlementModel !== "ESCROW";
    const resolvedSettlementModel = booking.settlementModel || (isSplit ? "SPLIT" : "ESCROW");
    const channels = paystackSettings?.checkout?.restrictChannels
      ? paystackSettings.checkout.enabledChannels
      : undefined;
    const splitFeeBearer =
      paystackSettings?.transfersAndWebhooks?.splitFeeBearer || "subaccount";
    const splitChargeMinor =
      splitFeeBearer === "account"
        ? Math.round(Number(booking.platformFeeAmount || 0) + Number(booking.buyerGatewayFeeAmount || 0))
        : booking.platformFeeAmount;
    const payment = await gateway.initializePayment({
      email: booking.payerEmail || booking.guestDetails?.email,
      amount: booking.totalAmount / 100,
      currency: booking.currency,
      reference: booking.paymentReference,
      subaccount: isSplit ? booking.checkoutSubaccount : undefined,
      transactionCharge: isSplit ? splitChargeMinor : undefined,
      bearer: isSplit ? splitFeeBearer : undefined,
      channels,
      metadata: {
        type: "EVENT_TICKET",
        eventId: String(booking.eventId),
        buyerId: String(booking.buyer),
        saleChannel: booking.saleChannel || "ONLINE",
        settlementModel: resolvedSettlementModel,
        ...(booking.issuedBy ? { issuedBy: String(booking.issuedBy) } : {}),
      },
    });
    await Booking.updateOne({ _id: bookingId, initializationToken: token },
      { $set: { checkoutAccessCode: payment.access_code, checkoutUrl: payment.authorization_url } });
    return result(payment);
  } catch (error) {
    if (error.statusCode) throw error;
    console.error("[EVENT CHECKOUT INIT ERROR]", {
      reference: booking.paymentReference,
      settlementModel: booking.settlementModel,
      status: error.response?.status,
      code: error.code,
      data: error.response?.data,
      message: error.message,
    });
    // Recover a payment completed during a lost initialization response using the original reference.
    try {
      const transaction = await require("./payment").getPaymentGateway().verifyPayment(booking.paymentReference);
      if (transaction.status === "success") {
        const completion = await require("./checkoutSafety.service").completePayment(booking.paymentReference, transaction, { buyerId: booking.buyer, kind: "EVENT_TICKET" });
        if (!completion.conflict) return await respond(bookingId, res);
      }
    } catch { /* Unknown provider state remains pending for reconciliation. */ }
    // A timed-out initialization is uncertain. Keep the same reference; never create another reservation.
    const providerStatus = error.response?.status;
    const providerMessage = typeof error.response?.data?.message === "string"
      ? error.response.data.message.trim()
      : "";
    if (providerStatus >= 400 && providerStatus < 500 && providerMessage) {
      throw fail(`Payment setup could not be confirmed: ${providerMessage}`, 502, { paymentReference: booking.paymentReference });
    }
    throw fail("Payment setup could not be confirmed. Retry this order or check payment status.", 502, { paymentReference: booking.paymentReference });
  } finally {
    await Booking.updateOne({ _id: bookingId, initializationToken: token }, { $set: { initializationLockedUntil: new Date(0) } });
  }
}
module.exports = { identity, findAttempt, respond };
