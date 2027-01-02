const { createHash } = require("crypto");
const { notifyPaymentCompletion } = require("../../services/paymentCompletionNotifications.service");
const { getPaymentGateway } = require("../../services/payment");
const { completePayment } = require("../../services/checkoutSafety.service");
const { recordBookingReferral } = require("../../services/referral.service");
const VenuePayout = require("../../models/client/venuePayout.schema");
const EventPayout = require("../../models/client/eventPayout.schema");
const EventBooking = require("../../models/client/eventBooking.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const UserEventTicket = require("../../models/client/userEventTicket.schema");
const ReferralPayout = require("../../models/client/referralPayout.schema");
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

  const venueRes = await VenuePayout.updateOne(
    { reference: event.reference, status: { $in: NON_TERMINAL_PAYOUT_STATUSES } },
    { $set: update },
  );
  const eventRes = await EventPayout.updateOne(
    { reference: event.reference, status: { $in: NON_TERMINAL_PAYOUT_STATUSES } },
    { $set: update },
  );
  if (venueRes?.matchedCount || eventRes?.matchedCount) {
    if (event.event === "transfer.success") {
      try {
        const ledger = require("../../services/management/financialLedger.service");
        if (venueRes?.matchedCount) {
          const vp = await VenuePayout.findOne({ reference: event.reference }).lean();
          if (vp) await ledger.recordOrganiserPayoutLedger({ payout: vp, kind: "venue", settlementMethod: "PAYSTACK_TRANSFER" });
        }
        if (eventRes?.matchedCount) {
          const ep = await EventPayout.findOne({ reference: event.reference }).lean();
          if (ep) await ledger.recordOrganiserPayoutLedger({ payout: ep, kind: "event", settlementMethod: "PAYSTACK_TRANSFER" });
        }
      } catch (err) {
        console.warn("[WEBHOOK LEDGER ORGANISER PAYOUT]", err?.message || err);
      }
    }
    return;
  }

  // Also reconcile Paystack transfers for cancelled transferred escrow tickets.
  const ticket = await UserEventTicket.findOne({
    "escrowRefund.paystackTransfer.reference": event.reference,
    "escrowRefund.status": { $in: ["TRANSFER_OTP_REQUIRED", "TRANSFER_PENDING"] },
  });
  if (ticket?.escrowRefund) {
    if (!ticket.escrowRefund.paystackTransfer) ticket.escrowRefund.paystackTransfer = {};
    if (event.event === "transfer.success") {
      ticket.escrowRefund.status = "SETTLED";
      ticket.escrowRefund.settledAt = new Date();
      ticket.escrowRefund.settlementReference = event.reference;
      ticket.escrowRefund.paystackTransfer.status = "success";
      ticket.escrowRefund.paystackTransfer.lastError = "";
      await ticket.save();
      try {
        const { queueNotices } = require("../../services/refundNotifications.service");
        await queueNotices([
          {
            key: `escrow-transferred-ticket-refunded:${ticket._id}`,
            recipient: ticket.owner,
            type: "SYSTEM",
            title: "Transferred ticket refund sent",
            message: `Munasaba transferred ${ticket.escrowRefund.currency || "NGN"} ${((ticket.escrowRefund.amountMinor || 0) / 100).toLocaleString()} via Paystack for your cancelled transferred ticket ${ticket.ticketNumber} (Ref: ${event.reference}).`,
            data: {
              screen: "Tickets",
              ticketId: String(ticket._id),
              eventId: String(ticket.eventId),
            },
          },
        ]);
      } catch (err) {
        console.warn("[WEBHOOK TRANSFERRED TICKET NOTICE]", err?.message || err);
      }
    } else {
      ticket.escrowRefund.status = "TRANSFER_FAILED";
      ticket.escrowRefund.paystackTransfer.status =
        event.event === "transfer.reversed" ? "reversed" : "failed";
      ticket.escrowRefund.paystackTransfer.lastError =
        event.reason ||
        (event.event === "transfer.reversed"
          ? "Transfer reversed to balance"
          : "Transfer failed");
      await ticket.save();
    }
    if (ticket.escrowRefund.batchId) {
      try {
        const { refreshBatchCounters } = require("../../services/eventEscrowRefund.service");
        await refreshBatchCounters(ticket.escrowRefund.batchId);
      } catch (err) {
        console.warn("[WEBHOOK TRANSFERRED TICKET BATCH REFRESH]", err?.message || err);
      }
    }
    return;
  }

  // Also reconcile Paystack transfers for referral payouts.
  const referralPayout = await ReferralPayout.findOne({
    "paystackTransfer.reference": event.reference,
    status: "REQUESTED",
  });
  if (referralPayout) {
    if (!referralPayout.paystackTransfer) referralPayout.paystackTransfer = {};
    referralPayout.paystackTransfer.leaseToken = null;
    referralPayout.paystackTransfer.leaseUntil = null;
    if (event.event === "transfer.success") {
      referralPayout.status = "PAID";
      referralPayout.paidAt = new Date();
      referralPayout.settlementMethod = "PAYSTACK_TRANSFER";
      referralPayout.settlementReference = event.reference;
      referralPayout.paystackTransfer.status = "success";
      referralPayout.paystackTransfer.lastError = "";
      await referralPayout.save();
      await require("../../services/management/financialLedger.service")
        .recordReferralPayoutLedger({ payout: referralPayout, settlementMethod: "PAYSTACK_TRANSFER" })
        .catch((err) => console.warn("[WEBHOOK LEDGER REFERRAL PAYOUT]", err?.message || err));
      try {
        const { dispatchNotification } = require("../../services/notification");
        const { NOTIFICATION_TYPES } = require("../../constants/notificationTypes");
        await dispatchNotification({
          recipient: referralPayout.referrer,
          type: NOTIFICATION_TYPES.REFERRAL_REWARD,
          title: "Referral payout sent",
          message: `Munasaba transferred NGN ${Number(referralPayout.amount || 0).toLocaleString()} to your referral bank account (Ref: ${event.reference}).`,
          referenceId: referralPayout._id,
          referenceType: "ReferralPayout",
          data: {
            screen: "Wallet",
            mode: "user_referral",
            payoutId: String(referralPayout._id),
          },
        });
      } catch (err) {
        console.warn("[WEBHOOK REFERRAL PAYOUT NOTICE]", err?.message || err);
      }
    } else {
      referralPayout.paystackTransfer.status =
        event.event === "transfer.reversed" ? "reversed" : "failed";
      referralPayout.paystackTransfer.lastError =
        event.reason ||
        (event.event === "transfer.reversed"
          ? "Transfer reversed to balance"
          : "Transfer failed");
      await referralPayout.save();
    }
  }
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
  if (venueRes?.matchedCount) {
    if (event.event === "refund.processed") {
      try {
        const vb = await EventCenterBooking.findOne({ $or: filters }).select("_id paymentReference totalPrice.currency refund.amountMinor").lean();
        const refundMinor = vb?.refund?.amountMinor ?? (Number.isFinite(event.amount) ? Math.round(event.amount * 100) : 0);
        if (vb && refundMinor > 0) {
          await require("../../services/management/financialLedger.service").recordClientRefundLedger({
            sourceType: "EventCenterBooking",
            sourceId: vb._id,
            reference: vb.paymentReference || event.transactionReference || "",
            amountMinor: refundMinor,
            currency: vb.totalPrice?.currency || event.currency || "NGN",
            settlementMethod: "PAYSTACK_REFUND",
          });
        }
      } catch (err) {
        console.warn("[WEBHOOK LEDGER VENUE REFUND]", err?.message || err);
      }
    }
  } else {
    const updatedEventBooking = await EventBooking.findOneAndUpdate(
      query,
      { $set },
      { new: true },
    )
      .select("refund.batchId refund.amountMinor paymentReference currency")
      .lean();
    if (event.event === "refund.processed" && updatedEventBooking?._id) {
      const refundMinor = updatedEventBooking.refund?.amountMinor ?? (Number.isFinite(event.amount) ? Math.round(event.amount * 100) : 0);
      if (refundMinor > 0) {
        await require("../../services/management/financialLedger.service")
          .recordClientRefundLedger({
            sourceType: "EventBooking",
            sourceId: updatedEventBooking._id,
            reference: updatedEventBooking.paymentReference || event.transactionReference || "",
            amountMinor: refundMinor,
            currency: updatedEventBooking.currency || event.currency || "NGN",
            settlementMethod: "PAYSTACK_REFUND",
          })
          .catch((err) => console.warn("[WEBHOOK LEDGER EVENT REFUND]", err?.message || err));
      }
    }
    if (updatedEventBooking?.refund?.batchId) {
      try {
        const { refreshBatchCounters } = require("../../services/eventEscrowRefund.service");
        await refreshBatchCounters(updatedEventBooking.refund.batchId);
      } catch (err) {
        console.warn("[WEBHOOK REFRESH BATCH COUNTERS]", err.message);
      }
    } else if (!updatedEventBooking) {
      const RescheduleCheckout = require("../../models/client/venueRescheduleCheckout.schema");
      const updatedReschedule = await RescheduleCheckout.findOneAndUpdate(
        query,
        { $set },
        { new: true },
      )
        .select("_id paymentReference totalPrice.currency refund.amountMinor")
        .lean();
      if (event.event === "refund.processed" && updatedReschedule?._id) {
        const refundMinor =
          updatedReschedule.refund?.amountMinor ??
          (Number.isFinite(event.amount) ? Math.round(event.amount * 100) : 0);
        if (refundMinor > 0) {
          await require("../../services/management/financialLedger.service")
            .recordClientRefundLedger({
              sourceType: "VenueRescheduleCheckout",
              sourceId: updatedReschedule._id,
              reference: updatedReschedule.paymentReference || event.transactionReference || "",
              amountMinor: refundMinor,
              currency: updatedReschedule.totalPrice?.currency || event.currency || "NGN",
              settlementMethod: "PAYSTACK_REFUND",
            })
            .catch((err) => console.warn("[WEBHOOK LEDGER RESCHEDULE REFUND]", err?.message || err));
        }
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
