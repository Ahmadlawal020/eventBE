const { createHash } = require("crypto");
const { notifyPaymentCompletion } = require("../../services/paymentCompletionNotifications.service");
const { getPaymentGateway } = require("../../services/payment");
const { completePayment } = require("../../services/checkoutSafety.service");
const { recordBookingReferral } = require("../../services/referral.service");
const VenuePayout = require("../../models/client/venuePayout.schema");
const EventPayout = require("../../models/client/eventPayout.schema");
const EventBooking = require("../../models/client/eventBooking.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const OperationalAlert = require("../../models/client/operationalAlert.schema");

const gateway = getPaymentGateway();

const NON_TERMINAL_PAYOUT_STATUSES = ["PREPARING", "SUBMITTING", "PENDING", "READY"];

async function handleTransferEvent(event) {
  if (!event.reference) return;
  const update =
    event.event === "transfer.success"
      ? { status: "SUCCESS", providerStatus: "success", settledAt: new Date(), lastError: "" }
      : event.event === "transfer.reversed"
        ? { status: "FAILED", providerStatus: "reversed", lastError: event.reason || "Transfer reversed to balance" }
        : { status: "FAILED", providerStatus: "failed", lastError: event.reason || "Transfer failed" };

  await VenuePayout.updateOne(
    { reference: event.reference, status: { $in: NON_TERMINAL_PAYOUT_STATUSES } },
    { $set: update },
  );
  await EventPayout.updateOne(
    { reference: event.reference, status: { $in: NON_TERMINAL_PAYOUT_STATUSES } },
    { $set: update },
  );
}

async function handleRefundEvent(event) {
  const filters = [];
  if (event.id !== null && event.id !== undefined) {
    filters.push({ "refund.providerId": String(event.id) });
  }
  if (event.transactionReference) {
    filters.push({ paymentReference: event.transactionReference });
  }
  if (!filters.length) return;

  const query = {
    $or: filters,
    "refund.state": { $exists: true, $nin: [null, "PROCESSED"] },
  };

  let $set;
  if (event.event === "refund.processed") {
    $set = {
      "refund.state": "PROCESSED",
      "refund.lastError": "",
      paymentStatus: "REFUNDED",
      paymentResolutionRequired: false,
    };
  } else if (event.event === "refund.failed") {
    $set = {
      "refund.state": "NEEDS_ATTENTION",
      "refund.lastError": event.reason || "Refund failed at payment provider",
      paymentStatus: "FAILED_REFUND",
      paymentResolutionRequired: true,
    };
  } else {
    $set = { "refund.state": "PENDING" };
  }

  const venueRes = await EventCenterBooking.updateOne(query, { $set });
  if (!venueRes?.matchedCount) {
    const updatedEventBooking = await EventBooking.findOneAndUpdate(
      query,
      { $set },
      { new: true },
    )
      .select("refund.batchId")
      .lean();
    if (updatedEventBooking?.refund?.batchId) {
      try {
        const { refreshBatchCounters } = require("../../services/eventEscrowRefund.service");
        await refreshBatchCounters(updatedEventBooking.refund.batchId);
      } catch (err) {
        console.warn("[WEBHOOK REFRESH BATCH COUNTERS]", err.message);
      }
    }
  }
}

async function handleDisputeEvent(event) {
  const ref = event.transactionReference || event.reference || "unknown";
  const amountMajor = Number.isFinite(event.amount) ? event.amount : 0;
  const currency = event.currency || "NGN";
  const message = `Paystack dispute (${event.event}): ref=${ref}, id=${event.id ?? "n/a"}, amount=${currency} ${amountMajor}`;
  console.warn("[PAYSTACK DISPUTE]", message);

  const destinationHash = process.env.EVENT_ALERT_WEBHOOK_URL
    ? createHash("sha256").update(process.env.EVENT_ALERT_WEBHOOK_URL).digest("hex")
    : createHash("sha256").update("paystack-dispute-internal").digest("hex");

  await OperationalAlert.create({
    destinationHash,
    signature: `${event.event}:${event.id ?? ref}`,
    alerts: [message],
    canary: false,
  });

  if (event.event === "charge.dispute.create" && ref && ref !== "unknown") {
    const freezeReason = `Auto-frozen by Paystack dispute ${event.id ?? ref}`;
    const frozenAt = new Date();
    const venueBooking = await EventCenterBooking.findOne({ paymentReference: ref }).select("_id").lean();
    if (venueBooking?._id) {
      await VenuePayout.updateOne(
        {
          booking: venueBooking._id,
          status: { $in: ["HOLDING", "READY", "FAILED", "NEEDS_ATTENTION"] },
        },
        { $set: { status: "FROZEN", frozenAt, freezeReason } },
      );
    } else {
      const eventBooking = await EventBooking.findOne({ paymentReference: ref }).select("_id").lean();
      if (eventBooking?._id) {
        await EventPayout.updateOne(
          {
            bookingIds: eventBooking._id,
            status: { $in: ["HOLDING", "READY", "FAILED", "NEEDS_ATTENTION"] },
          },
          { $set: { status: "FROZEN", frozenAt, freezeReason } },
        );
      }
    }
  }
}

const handlePaymentWebhook = async (req, res) => {
  try {
    if (!gateway.validateWebhookSignature(req.rawBody, req.headers)) {
      return res.status(400).send("Invalid signature");
    }
    const event = gateway.parseWebhookEvent(req.body);

    if (["transfer.success", "transfer.failed", "transfer.reversed"].includes(event.event)) {
      await handleTransferEvent(event);
      return res.status(200).send("Transfer event processed");
    }

    if (["refund.processed", "refund.failed", "refund.pending", "refund.processing"].includes(event.event)) {
      await handleRefundEvent(event);
      return res.status(200).send("Refund event processed");
    }

    if (["charge.dispute.create", "charge.dispute.remind", "charge.dispute.resolve"].includes(event.event)) {
      await handleDisputeEvent(event);
      return res.status(200).send("Dispute alert recorded");
    }

    if (event.event !== "charge.success" || event.status !== "success") {
      return res.status(200).send("Ignored event");
    }

    if (event.reference?.startsWith("MNS-RS-")) {
      await require("../../services/clientVenueReschedule.service").complete(event.reference, {
        reference: event.reference,
        status: event.status,
        amount: Math.round(event.amount * 100),
        currency: event.currency,
        paid_at: event.paidAt,
      });
      return res.status(200).send("Reschedule payment recorded");
    }

    // The database determines booking type, buyer, inventory and price. Gateway
    // metadata is never a source of authority for issuing tickets.
    const result = await completePayment(event.reference, {
      reference: event.reference,
      status: event.status,
      amount: Math.round(event.amount * 100),
      currency: event.currency,
      paid_at: event.paidAt,
    });
    if (!result.conflict) {
      await recordBookingReferral(
        result.booking._id,
        result.type === "EVENT_TICKET" ? "EVENT_TICKET" : "EVENT_CENTER_BOOKING",
      );
    }
    await notifyPaymentCompletion(result);
    return res.status(200).send(
      result.conflict ? "Payment recorded; organiser follow-up required" : "OK",
    );
  } catch (error) {
    if (error.statusCode === 404 || error.statusCode === 409) {
      return res.status(200).send("No payable booking");
    }
    return res
      .status(error.statusCode || 500)
      .send(error.statusCode ? error.message : "Payment processing failed");
  }
};

module.exports = { handlePaymentWebhook };
