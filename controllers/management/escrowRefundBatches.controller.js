const mongoose = require("mongoose");
const EventRefundBatch = require("../../models/client/eventRefundBatch.schema");
const EventBooking = require("../../models/client/eventBooking.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const EventCenterRefund = require("../../models/client/eventCenterRefund.schema");
const VenuePayout = require("../../models/client/venuePayout.schema");
const EventPayout = require("../../models/client/eventPayout.schema");
const UserEventTicket = require("../../models/client/userEventTicket.schema");
const { getPaymentGateway } = require("../../services/payment");
const {
  evaluatePaystackRefundEligibility,
  isBelowProviderRefundMinimum,
  minProviderRefundMinor,
} = require("../../services/payment/refundLimits");
const { readFinanceSettings } = require("../../services/financeSettings.service");
const { resolveBookingSettlementModel } = require("../../services/settlementRouting.service");
const { processVenueRefund } = require("../../services/venueRefund.service");
const {
  triggerEventRefundBatch,
  processEventEscrowRefunds,
  refreshBatchCounters,
} = require("../../services/eventEscrowRefund.service");
const { recordAdminAction } = require("../../services/management/adminAudit.service");
const {
  uploadManagementReceipt,
  getSignedReceiptUrl,
  destroyManagementReceipt,
} = require("../../services/management/settlementReceipt.service");

async function listEventRefundBatches(req, res) {
  try {
    const { status, eventId, page = 1, limit = 20 } = req.query;
    const filter = {};
    if (status && status !== "all") {
      filter.status = String(status).toUpperCase();
    }
    if (eventId && mongoose.isValidObjectId(eventId)) {
      filter.eventId = eventId;
    }
    const pageNumber = Math.max(1, Number.parseInt(page, 10) || 1);
    const limitNumber = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 20));
    const skip = (pageNumber - 1) * limitNumber;

    const [batches, total] = await Promise.all([
      EventRefundBatch.find(filter)
        .populate("eventId", "title status occurrence lifecycle")
        .populate("organiser", "firstName surname email")
        .populate("triggeredBy", "firstName surname email")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNumber)
        .lean(),
      EventRefundBatch.countDocuments(filter),
    ]);

    return res.json({
      success: true,
      data: {
        batches,
        pagination: {
          total,
          page: pageNumber,
          limit: limitNumber,
          pages: Math.ceil(total / limitNumber),
        },
      },
    });
  } catch (error) {
    console.error("[ADMIN LIST REFUND BATCHES]", error);
    return res.status(500).json({
      success: false,
      message: "Could not fetch escrow refund batches.",
    });
  }
}

async function getEventRefundBatchDetail(req, res) {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid batch ID." });
    }
    const batch = await EventRefundBatch.findById(id)
      .populate("eventId", "title status occurrence lifecycle")
      .populate("organiser", "firstName surname email")
      .populate("triggeredBy", "firstName surname email")
      .lean();
    if (!batch) {
      return res.status(404).json({ success: false, message: "Refund batch not found." });
    }
    const eventId = batch.eventId?._id || batch.eventId;
    const occ = batch.occurrence || 0;
    const [bookings, relatedPayout, eventTickets, rawTransferredTickets] = await Promise.all([
      EventBooking.find({ "refund.batchId": batch._id })
        .select(
          "paymentReference buyer guestDetails totalAmount platformFeeAmount organiserPayoutAmount currency paymentStatus refund createdAt",
        )
        .populate("buyer", "firstName surname email phoneNumber")
        .sort({ createdAt: 1 })
        .lean(),
      EventPayout.findOne({
        event: eventId,
        occurrence: occ,
        currency: batch.currency || "NGN",
      })
        .select(
          "_id reference status amountMinor grossMinor platformFeeMinor bookingCount freezeReason frozenAt",
        )
        .lean(),
      UserEventTicket.find({
        eventId,
        occurrence: occ,
      })
        .select("bookingId status refundHold")
        .lean(),
      UserEventTicket.find({ "escrowRefund.batchId": batch._id })
        .select("ticketNumber ticketName owner escrowRefund createdAt")
        .populate("owner", "firstName surname email phoneNumber")
        .populate("escrowRefund.originalBuyer", "firstName surname email")
        .sort({ createdAt: 1 })
        .lean(),
    ]);

    const perBookingCounts = new Map();
    let redeemedTickets = 0;
    let unscannedCancelledTickets = 0;
    for (const t of eventTickets || []) {
      if (t.status === "REDEEMED") redeemedTickets += 1;
      if (t.status === "CANCELLED") unscannedCancelledTickets += 1;
      const key = String(t.bookingId);
      const counts = perBookingCounts.get(key) || {
        total: 0,
        redeemed: 0,
        refunded: 0,
      };
      counts.total += 1;
      if (t.status === "REDEEMED") counts.redeemed += 1;
      else if (t.status === "CANCELLED" || t.status === "UNREDEEMED") {
        counts.refunded += 1;
      }
      perBookingCounts.set(key, counts);
    }

    const enrichedBookings = (bookings || []).map((b) => ({
      ...b,
      ticketCounts: perBookingCounts.get(String(b._id)) || {
        total: 0,
        redeemed: 0,
        refunded: 0,
      },
    }));

    const transferredTickets = (rawTransferredTickets || []).map((t) => ({
      ...t,
      hasReceipt: Boolean(t.escrowRefund?.receipt?.uploadedAt),
      escrowRefund: t.escrowRefund
        ? {
            ...t.escrowRefund,
            receipt: t.escrowRefund.receipt?.uploadedAt
              ? {
                  format: t.escrowRefund.receipt.format,
                  uploadedAt: t.escrowRefund.receipt.uploadedAt,
                }
              : undefined,
          }
        : undefined,
    }));

    return res.json({
      success: true,
      data: {
        batch,
        bookings: enrichedBookings,
        transferredTickets,
        relatedPayout: relatedPayout || null,
        eventTicketSummary: {
          totalTickets: (eventTickets || []).length,
          redeemedTickets,
          unscannedCancelledTickets,
        },
      },
    });
  } catch (error) {
    console.error("[ADMIN GET REFUND BATCH DETAIL]", error);
    return res.status(500).json({
      success: false,
      message: "Could not fetch refund batch details.",
    });
  }
}

async function triggerBatch(req, res) {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid batch ID." });
    }
    const staffId = req.managementStaff?._id || req.user.id;
    const { notes } = req.body || {};
    const { batch, queuedBookings } = await triggerEventRefundBatch(id, staffId, {
      notes,
    });

    await recordAdminAction({
      req,
      adminId: staffId,
      action: "EVENT_REFUND_BATCH_TRIGGERED",
      targetType: "EventRefundBatch",
      targetId: batch._id,
      previousValue: { status: "PENDING_APPROVAL" },
      newValue: { status: batch.status, queuedBookings },
      metadata: {
        eventId: batch.eventId,
        totalRefundMinor: batch.totalRefundMinor,
        currency: batch.currency,
      },
    });

    // Kick off immediate non-blocking pass; worker continues retrying any remaining items.
    setImmediate(() => {
      processEventEscrowRefunds().catch((err) =>
        console.error("[TRIGGER BATCH WORKER]", err.message),
      );
    });

    return res.json({
      success: true,
      message: `Queued ${queuedBookings} escrow ticket booking(s) for Paystack partial refund.`,
      data: { batch, queuedBookings },
    });
  } catch (error) {
    console.error("[ADMIN TRIGGER REFUND BATCH]", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode
        ? error.message
        : "Could not trigger refund batch.",
    });
  }
}

async function retryEscrowRefundWithCustomerDetails(req, res) {
  try {
    const { type, bookingId } = req.params;
    if (!["event", "event-center"].includes(type)) {
      return res.status(400).json({
        success: false,
        message: "Type must be 'event' or 'event-center'.",
      });
    }
    if (!mongoose.isValidObjectId(bookingId)) {
      return res.status(400).json({ success: false, message: "Invalid booking ID." });
    }
    const { accountNumber, bankId, currency = "NGN" } = req.body || {};
    if (!accountNumber || !bankId) {
      return res.status(400).json({
        success: false,
        message: "Provide accountNumber and bankId to retry the refund.",
      });
    }

    const Model = type === "event" ? EventBooking : EventCenterBooking;
    const booking = await Model.findById(bookingId);
    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found." });
    }
    if (booking.refund?.state !== "NEEDS_ATTENTION" || !booking.refund?.providerId) {
      return res.status(409).json({
        success: false,
        message: "Only refunds in NEEDS_ATTENTION status with a provider refund ID can be retried with customer bank details.",
      });
    }

    const result = await getPaymentGateway().retryRefundWithCustomerDetails(
      booking.refund.providerId,
      {
        currency,
        accountNumber: String(accountNumber).trim(),
        bankId: String(bankId).trim(),
      },
    );

    booking.refund.state = "PENDING";
    booking.refund.lastError = "";
    booking.refund.leaseUntil = new Date(Date.now() + 60000);
    await booking.save();

    await recordAdminAction({
      req,
      action: "ESCROW_REFUND_RETRIED_WITH_DETAILS",
      targetType: type === "event" ? "EventBooking" : "EventCenterBooking",
      targetId: booking._id,
      previousValue: { refundState: "NEEDS_ATTENTION" },
      newValue: { refundState: "PENDING", providerStatus: result?.status },
      metadata: { providerId: booking.refund.providerId, currency },
    });

    return res.json({
      success: true,
      message: "Refund retry submitted to Paystack.",
      data: { bookingId: String(booking._id), refundState: "PENDING", provider: result },
    });
  } catch (error) {
    console.error("[ADMIN RETRY ESCROW REFUND]", error);
    return res.status(error.statusCode || 502).json({
      success: false,
      message: error.statusCode
        ? error.message
        : error.response?.data?.message || "Could not retry refund with customer details.",
    });
  }
}

async function notifyTransferredTicketSettled(ticket, reference, viaPaystack = false) {
  try {
    const { queueNotices } = require("../../services/refundNotifications.service");
    const methodText = viaPaystack ? " via Paystack" : "";
    await queueNotices([
      {
        key: `escrow-transferred-ticket-refunded:${ticket._id}`,
        recipient: ticket.owner,
        type: "SYSTEM",
        title: "Transferred ticket refund sent",
        message: `Munasaba transferred ${ticket.escrowRefund.currency || "NGN"} ${((ticket.escrowRefund.amountMinor || 0) / 100).toLocaleString()}${methodText} for your cancelled transferred ticket ${ticket.ticketNumber} (Ref: ${reference}).`,
        data: {
          screen: "Tickets",
          ticketId: String(ticket._id),
          eventId: String(ticket.eventId),
        },
      },
    ]);
  } catch (err) {
    console.warn("[TRANSFERRED ESCROW REFUND NOTICE]", err?.message || err);
  }
}

async function applyTransferredTicketSettled(ticket, { staffId, reference, notes, viaPaystack = false }) {
  ticket.escrowRefund.status = "SETTLED";
  ticket.escrowRefund.settledAt = new Date();
  if (staffId) ticket.escrowRefund.settledBy = staffId;
  ticket.escrowRefund.settlementReference = reference;
  if (typeof notes === "string" && notes.trim()) {
    ticket.escrowRefund.notes = notes.trim().slice(0, 2000);
  }
  if (viaPaystack) {
    if (!ticket.escrowRefund.paystackTransfer) ticket.escrowRefund.paystackTransfer = {};
    ticket.escrowRefund.paystackTransfer.status = "success";
    ticket.escrowRefund.paystackTransfer.finalizedAt = new Date();
    ticket.escrowRefund.paystackTransfer.lastError = "";
  }
  await ticket.save();
  await notifyTransferredTicketSettled(ticket, reference, viaPaystack);
  if (ticket.escrowRefund.batchId) {
    await refreshBatchCounters(ticket.escrowRefund.batchId).catch(() => {});
  }
}

function buildTransferredRefundReference(ticket) {
  const base = `evtxref-${String(ticket._id).toLowerCase()}`;
  const attempts = Number(ticket.escrowRefund?.paystackTransfer?.attempts || 0);
  return attempts > 0 ? `${base}-r${attempts + 1}` : base;
}

async function settleTransferredEscrowTicketRefund(req, res) {
  let uploadedReceipt = null;
  try {
    const { ticketId } = req.params;
    if (!mongoose.isValidObjectId(ticketId)) {
      return res.status(400).json({ success: false, message: "Invalid ticket ID." });
    }
    const { settlementReference, notes, receiptBase64 } = req.body || {};
    const cleanRef = typeof settlementReference === "string" ? settlementReference.trim() : "";
    if (cleanRef.length < 4) {
      return res.status(400).json({
        success: false,
        message: "Provide a valid bank transfer reference (min 4 characters).",
      });
    }

    const ticket = await UserEventTicket.findById(ticketId).select(
      "+escrowRefund.receipt.publicId",
    );
    if (!ticket) {
      return res.status(404).json({ success: false, message: "Ticket not found." });
    }
    if (ticket.escrowRefund?.required !== true) {
      return res.status(409).json({
        success: false,
        message: "This ticket is not awaiting a transferred escrow refund.",
      });
    }
    if (ticket.escrowRefund.status === "SETTLED") {
      return res.status(409).json({
        success: false,
        message: "This transferred ticket refund has already been settled.",
      });
    }
    if (["TRANSFER_OTP_REQUIRED", "TRANSFER_PENDING"].includes(ticket.escrowRefund.status)) {
      return res.status(409).json({
        success: false,
        message: "A Paystack transfer is already in progress for this refund. Confirm OTP or check its status instead of settling manually.",
      });
    }
    if (!ticket.escrowRefund.bankDetails?.accountNumber) {
      return res.status(409).json({
        success: false,
        message: "The current ticket holder has not submitted refund bank details yet.",
      });
    }
    if (!receiptBase64 && !ticket.escrowRefund.receipt?.publicId) {
      return res.status(400).json({
        success: false,
        message: "Upload the bank transfer receipt image for the ticket holder.",
      });
    }

    if (receiptBase64) {
      uploadedReceipt = await uploadManagementReceipt(
        receiptBase64,
        `management-receipts/escrow-transferred-tickets/${ticket._id}`,
      );
      ticket.escrowRefund.receipt = uploadedReceipt;
    }

    const staffId = req.managementStaff?._id || req.user.id;
    const prevStatus = ticket.escrowRefund.status;
    await applyTransferredTicketSettled(ticket, {
      staffId,
      reference: cleanRef,
      notes,
      viaPaystack: false,
    });

    await recordAdminAction({
      req,
      adminId: staffId,
      action: "ESCROW_TRANSFERRED_TICKET_REFUND_SETTLED",
      targetType: "UserEventTicket",
      targetId: ticket._id,
      previousValue: { status: prevStatus },
      newValue: { status: "SETTLED", settlementReference: cleanRef },
      metadata: {
        batchId: ticket.escrowRefund.batchId,
        amountMinor: ticket.escrowRefund.amountMinor,
        currency: ticket.escrowRefund.currency,
      },
    });

    return res.json({
      success: true,
      message: "Transferred ticket refund settled and receipt uploaded.",
      data: {
        ticketId: String(ticket._id),
        status: ticket.escrowRefund.status,
        settlementReference: cleanRef,
        settledAt: ticket.escrowRefund.settledAt,
      },
    });
  } catch (error) {
    if (uploadedReceipt?.publicId) {
      await destroyManagementReceipt(uploadedReceipt.publicId).catch(() => {});
    }
    console.error("[ADMIN SETTLE TRANSFERRED ESCROW TICKET]", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode
        ? error.message
        : "Could not settle transferred ticket refund.",
    });
  }
}

async function getTransferredEscrowTicketReceiptAdmin(req, res) {
  try {
    const { ticketId } = req.params;
    if (!mongoose.isValidObjectId(ticketId)) {
      return res.status(400).json({ success: false, message: "Invalid ticket ID." });
    }
    const ticket = await UserEventTicket.findById(ticketId)
      .select("+escrowRefund.receipt.publicId")
      .lean();
    if (!ticket?.escrowRefund?.receipt?.publicId) {
      return res.status(404).json({
        success: false,
        message: "No receipt uploaded for this transferred ticket refund.",
      });
    }
    const url = getSignedReceiptUrl(ticket.escrowRefund.receipt);
    res.set("Cache-Control", "no-store");
    return res.json({
      success: true,
      data: {
        url,
        format: ticket.escrowRefund.receipt.format,
        uploadedAt: ticket.escrowRefund.receipt.uploadedAt,
      },
    });
  } catch (error) {
    console.error("[ADMIN GET TRANSFERRED TICKET RECEIPT]", error);
    return res.status(500).json({
      success: false,
      message: "Could not load transferred ticket refund receipt.",
    });
  }
}

async function initiateTransferredEscrowPaystackTransfer(req, res) {
  let ticket = null;
  try {
    const { ticketId } = req.params;
    if (!mongoose.isValidObjectId(ticketId)) {
      return res.status(400).json({ success: false, message: "Invalid ticket ID." });
    }
    ticket = await UserEventTicket.findById(ticketId);
    if (!ticket) {
      return res.status(404).json({ success: false, message: "Ticket not found." });
    }
    const er = ticket.escrowRefund;
    if (er?.required !== true) {
      return res.status(409).json({
        success: false,
        message: "This ticket is not awaiting a transferred escrow refund.",
      });
    }
    if (er.status === "SETTLED") {
      return res.status(409).json({
        success: false,
        message: "This transferred ticket refund has already been settled.",
      });
    }
    if (er.status === "TRANSFER_PENDING") {
      return res.status(409).json({
        success: false,
        message: "A Paystack transfer is already pending. Check status to reconcile.",
      });
    }
    if (er.status === "TRANSFER_OTP_REQUIRED" && er.paystackTransfer?.transferCode) {
      return res.json({
        success: true,
        message: "Paystack transfer is already waiting for OTP confirmation.",
        data: {
          ticketId: String(ticket._id),
          status: "TRANSFER_OTP_REQUIRED",
          requiresOtp: true,
          transferCode: er.paystackTransfer.transferCode,
          reference: er.paystackTransfer.reference,
        },
      });
    }
    const bank = er.bankDetails;
    if (!bank?.accountNumber || !bank?.bankCode || !bank?.accountName) {
      return res.status(409).json({
        success: false,
        message: "The current ticket holder has not submitted complete bank details yet.",
      });
    }
    const currency = String(er.currency || "NGN").toUpperCase();
    if (currency !== "NGN") {
      return res.status(409).json({
        success: false,
        message: "Paystack transfers currently support NGN refunds only. Use manual transfer with receipt.",
      });
    }
    const amountMinor = Math.round(Number(er.amountMinor || 0));
    if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid refund amount.",
      });
    }

    const gateway = getPaymentGateway();
    if (!er.paystackTransfer) er.paystackTransfer = {};
    let recipientCode = er.paystackTransfer.recipientCode;
    if (!recipientCode) {
      const recipient = await gateway.createTransferRecipient({
        accountName: bank.accountName,
        accountNumber: bank.accountNumber,
        bankCode: bank.bankCode,
        currency,
      });
      recipientCode = recipient?.recipient_code;
      if (!recipientCode) {
        throw new Error("Paystack did not return a transfer recipient code.");
      }
      er.paystackTransfer.recipientCode = recipientCode;
    }

    const staffId = req.managementStaff?._id || req.user.id;
    const prevStatus = er.status;
    const reference = buildTransferredRefundReference(ticket);
    const transfer = await gateway.transferToOrganiser({
      amount: amountMinor,
      currency,
      recipient: recipientCode,
      reference,
      reason: `Transferred ticket refund ${ticket.ticketNumber}`,
    });

    const providerStatus = String(transfer?.status || "").toLowerCase();
    er.paystackTransfer.transferCode = transfer?.transfer_code || er.paystackTransfer.transferCode;
    er.paystackTransfer.reference = reference;
    er.paystackTransfer.status = providerStatus || "pending";
    er.paystackTransfer.initiatedAt = new Date();
    er.paystackTransfer.initiatedBy = staffId;
    er.paystackTransfer.attempts = Number(er.paystackTransfer.attempts || 0) + 1;
    er.paystackTransfer.lastError = "";

    let message = "Paystack transfer initiated.";
    let requiresOtp = false;
    if (providerStatus === "otp") {
      er.status = "TRANSFER_OTP_REQUIRED";
      requiresOtp = true;
      message = "Enter the Paystack OTP sent to your business phone/email to release the refund.";
      await ticket.save();
    } else if (providerStatus === "success") {
      await applyTransferredTicketSettled(ticket, {
        staffId,
        reference,
        viaPaystack: true,
      });
      message = "Transferred ticket refund sent via Paystack.";
    } else if (["failed", "reversed"].includes(providerStatus)) {
      er.status = "TRANSFER_FAILED";
      er.paystackTransfer.lastError =
        transfer?.reason || `Paystack returned status "${providerStatus}".`;
      message = er.paystackTransfer.lastError;
      await ticket.save();
    } else {
      er.status = "TRANSFER_PENDING";
      message = "Paystack transfer queued. Status will update automatically once settled.";
      await ticket.save();
    }

    await recordAdminAction({
      req,
      adminId: staffId,
      action: "ESCROW_TRANSFERRED_TICKET_PAYSTACK_TRANSFER_INITIATED",
      targetType: "UserEventTicket",
      targetId: ticket._id,
      previousValue: { status: prevStatus },
      newValue: { status: er.status, reference, providerStatus },
      metadata: {
        batchId: er.batchId,
        amountMinor,
        currency,
        transferCode: er.paystackTransfer.transferCode,
      },
    });

    return res.json({
      success: true,
      message,
      data: {
        ticketId: String(ticket._id),
        status: er.status,
        requiresOtp,
        transferCode: er.paystackTransfer.transferCode,
        reference,
        providerStatus,
      },
    });
  } catch (error) {
    const providerMessage =
      error.response?.data?.message || error.message || "Could not initiate Paystack transfer.";
    if (ticket?.escrowRefund) {
      if (!ticket.escrowRefund.paystackTransfer) ticket.escrowRefund.paystackTransfer = {};
      ticket.escrowRefund.paystackTransfer.lastError = String(providerMessage).slice(0, 1000);
      await ticket.save().catch(() => {});
    }
    console.error("[ADMIN PAYSTACK TRANSFER TRANSFERRED TICKET]", error);
    const httpStatus =
      error.statusCode ||
      (error.response?.status >= 400 && error.response?.status < 500 ? 400 : 502);
    return res.status(httpStatus).json({
      success: false,
      message: providerMessage,
    });
  }
}

async function finalizeTransferredEscrowPaystackTransferOtp(req, res) {
  let ticket = null;
  try {
    const { ticketId } = req.params;
    if (!mongoose.isValidObjectId(ticketId)) {
      return res.status(400).json({ success: false, message: "Invalid ticket ID." });
    }
    const otp = typeof req.body?.otp === "string" ? req.body.otp.trim() : "";
    if (!/^\d{4,10}$/.test(otp)) {
      return res.status(400).json({
        success: false,
        message: "Enter the numeric OTP code sent by Paystack.",
      });
    }

    ticket = await UserEventTicket.findById(ticketId);
    if (!ticket) {
      return res.status(404).json({ success: false, message: "Ticket not found." });
    }
    const er = ticket.escrowRefund;
    if (er?.required !== true || er.status !== "TRANSFER_OTP_REQUIRED") {
      return res.status(409).json({
        success: false,
        message: "This ticket refund is not waiting for OTP confirmation.",
      });
    }
    const transferCode = er.paystackTransfer?.transferCode;
    const reference = er.paystackTransfer?.reference;
    if (!transferCode) {
      return res.status(409).json({
        success: false,
        message: "Missing Paystack transfer code. Check status or retry.",
      });
    }

    const gateway = getPaymentGateway();
    const finalized = await gateway.finalizeTransfer({ transferCode, otp });
    const providerStatus = String(finalized?.status || "").toLowerCase();
    const staffId = req.managementStaff?._id || req.user.id;
    er.paystackTransfer.status = providerStatus || "pending";
    er.paystackTransfer.finalizedAt = new Date();
    er.paystackTransfer.lastError = "";

    let message = "OTP accepted. Paystack transfer is now processing.";
    if (providerStatus === "success") {
      await applyTransferredTicketSettled(ticket, {
        staffId,
        reference: reference || finalized?.reference || transferCode,
        viaPaystack: true,
      });
      message = "OTP confirmed and refund transferred via Paystack.";
    } else if (["failed", "reversed"].includes(providerStatus)) {
      er.status = "TRANSFER_FAILED";
      er.paystackTransfer.lastError =
        finalized?.reason || `Paystack returned status "${providerStatus}".`;
      message = er.paystackTransfer.lastError;
      await ticket.save();
    } else {
      er.status = "TRANSFER_PENDING";
      await ticket.save();
    }

    await recordAdminAction({
      req,
      adminId: staffId,
      action: "ESCROW_TRANSFERRED_TICKET_PAYSTACK_TRANSFER_FINALIZED",
      targetType: "UserEventTicket",
      targetId: ticket._id,
      previousValue: { status: "TRANSFER_OTP_REQUIRED" },
      newValue: { status: er.status, reference, providerStatus },
      metadata: { batchId: er.batchId, transferCode },
    });

    return res.json({
      success: true,
      message,
      data: {
        ticketId: String(ticket._id),
        status: er.status,
        reference,
        providerStatus,
      },
    });
  } catch (error) {
    const providerMessage =
      error.response?.data?.message || error.message || "Could not finalize Paystack transfer OTP.";
    if (ticket?.escrowRefund?.paystackTransfer) {
      ticket.escrowRefund.paystackTransfer.lastError = String(providerMessage).slice(0, 1000);
      await ticket.save().catch(() => {});
    }
    console.error("[ADMIN FINALIZE OTP TRANSFERRED TICKET]", error);
    const httpStatus =
      error.statusCode ||
      (error.response?.status >= 400 && error.response?.status < 500 ? 400 : 502);
    return res.status(httpStatus).json({
      success: false,
      message: providerMessage,
    });
  }
}

async function resendTransferredEscrowPaystackTransferOtp(req, res) {
  try {
    const { ticketId } = req.params;
    if (!mongoose.isValidObjectId(ticketId)) {
      return res.status(400).json({ success: false, message: "Invalid ticket ID." });
    }
    const ticket = await UserEventTicket.findById(ticketId);
    if (!ticket) {
      return res.status(404).json({ success: false, message: "Ticket not found." });
    }
    const er = ticket.escrowRefund;
    if (er?.required !== true || er.status !== "TRANSFER_OTP_REQUIRED") {
      return res.status(409).json({
        success: false,
        message: "This ticket refund is not waiting for OTP confirmation.",
      });
    }
    const transferCode = er.paystackTransfer?.transferCode;
    if (!transferCode) {
      return res.status(409).json({
        success: false,
        message: "Missing Paystack transfer code.",
      });
    }
    const gateway = getPaymentGateway();
    await gateway.resendTransferOtp({ transferCode, reason: "transfer" });
    return res.json({
      success: true,
      message: "Paystack OTP resent to the business phone/email.",
    });
  } catch (error) {
    console.error("[ADMIN RESEND OTP TRANSFERRED TICKET]", error);
    const httpStatus =
      error.statusCode ||
      (error.response?.status >= 400 && error.response?.status < 500 ? 400 : 502);
    return res.status(httpStatus).json({
      success: false,
      message: error.response?.data?.message || error.message || "Could not resend OTP.",
    });
  }
}

async function syncTransferredEscrowPaystackTransfer(req, res) {
  try {
    const { ticketId } = req.params;
    if (!mongoose.isValidObjectId(ticketId)) {
      return res.status(400).json({ success: false, message: "Invalid ticket ID." });
    }
    const ticket = await UserEventTicket.findById(ticketId);
    if (!ticket) {
      return res.status(404).json({ success: false, message: "Ticket not found." });
    }
    const er = ticket.escrowRefund;
    const reference = er?.paystackTransfer?.reference;
    if (!reference) {
      return res.status(409).json({
        success: false,
        message: "No Paystack transfer has been initiated for this ticket yet.",
      });
    }
    if (er.status === "SETTLED") {
      return res.json({
        success: true,
        message: "This refund is already settled.",
        data: { ticketId: String(ticket._id), status: "SETTLED", reference },
      });
    }
    const gateway = getPaymentGateway();
    const verified = await gateway.verifyTransfer(reference);
    const providerStatus = String(verified?.status || "").toLowerCase();
    er.paystackTransfer.status = providerStatus || er.paystackTransfer.status;
    let message = `Paystack status: ${providerStatus || "pending"}.`;
    if (providerStatus === "success") {
      await applyTransferredTicketSettled(ticket, {
        staffId: req.managementStaff?._id || req.user.id,
        reference,
        viaPaystack: true,
      });
      message = "Paystack confirmed transfer success. Refund marked settled.";
    } else if (["failed", "reversed"].includes(providerStatus)) {
      er.status = "TRANSFER_FAILED";
      er.paystackTransfer.lastError =
        verified?.reason || `Transfer ${providerStatus} at Paystack.`;
      message = er.paystackTransfer.lastError;
      await ticket.save();
    } else if (providerStatus === "otp") {
      er.status = "TRANSFER_OTP_REQUIRED";
      message = "Transfer is still awaiting OTP confirmation.";
      await ticket.save();
    } else {
      er.status = "TRANSFER_PENDING";
      await ticket.save();
    }

    return res.json({
      success: true,
      message,
      data: {
        ticketId: String(ticket._id),
        status: er.status,
        reference,
        providerStatus,
      },
    });
  } catch (error) {
    console.error("[ADMIN SYNC PAYSTACK TRANSFER TRANSFERRED TICKET]", error);
    const httpStatus =
      error.statusCode ||
      (error.response?.status >= 400 && error.response?.status < 500 ? 400 : 502);
    return res.status(httpStatus).json({
      success: false,
      message: error.response?.data?.message || error.message || "Could not check Paystack transfer status.",
    });
  }
}

async function listVenueEscrowRefunds(req, res) {
  try {
    const { status = "all", venueId, search = "", page = 1, limit = 20 } = req.query;
    if (typeof status !== "string" || (search !== undefined && typeof search !== "string")) {
      return res.status(400).json({ success: false, message: "Invalid refund filters." });
    }
    const pageNumber = Math.max(1, Number.parseInt(page, 10) || 1);
    const limitNumber = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 20));
    const skip = (pageNumber - 1) * limitNumber;

    const baseFilter = {
      $or: [
        { "refund.state": { $exists: true, $ne: null } },
        { paymentStatus: "FAILED_REFUND" },
      ],
    };

    const filterClauses = [baseFilter];
    if (venueId && mongoose.isValidObjectId(venueId)) {
      filterClauses.push({ eventCenter: venueId });
    }
    const normalizedStatus = String(status || "all").toUpperCase();
    if (normalizedStatus === "IN_PROGRESS") {
      filterClauses.push({ "refund.state": { $in: ["QUEUED", "SUBMITTING", "PENDING"] } });
    } else if (
      ["PENDING_APPROVAL", "QUEUED", "SUBMITTING", "PENDING", "NEEDS_ATTENTION", "PROCESSED"].includes(
        normalizedStatus,
      )
    ) {
      filterClauses.push({ "refund.state": normalizedStatus });
    }

    const trimmedSearch = String(search || "").trim();
    if (trimmedSearch) {
      const literal = new RegExp(trimmedSearch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      filterClauses.push({
        $or: [
          { paymentReference: literal },
          { ticketNumber: literal },
          { "guestDetails.fullName": literal },
          { "guestDetails.email": literal },
        ],
      });
    }

    const query = filterClauses.length === 1 ? filterClauses[0] : { $and: filterClauses };

    const [rows, total, countRows] = await Promise.all([
      EventCenterBooking.find(query)
        .select("-qrPayload +checkoutSubaccount")
        .populate("eventCenter", "venueName status")
        .populate("buyer", "firstName surname email phoneNumber bankDetails")
        .populate("organiser", "firstName surname email")
        .populate("cancellation.actor", "firstName surname email")
        .populate("paymentResolution.owner", "firstName surname email")
        .populate("refund.approvedBy", "firstName surname email")
        .sort({ "refund.requestedAt": -1, updatedAt: -1 })
        .skip(skip)
        .limit(limitNumber)
        .lean(),
      EventCenterBooking.countDocuments(query),
      EventCenterBooking.aggregate([
        { $match: baseFilter },
        { $group: { _id: "$refund.state", count: { $sum: 1 } } },
      ]),
      readFinanceSettings(),
    ]);

    const bookingIds = rows.map((r) => r._id);
    const payouts = bookingIds.length
      ? await VenuePayout.find({ booking: { $in: bookingIds } })
          .select("_id booking reference status amountMinor")
          .lean()
      : [];
    const payoutByBooking = new Map(payouts.map((p) => [String(p.booking), p]));

    const countsMap = new Map(countRows.map((c) => [c._id, c.count]));
    const pendingApproval = countsMap.get("PENDING_APPROVAL") || 0;
    const inProgress =
      (countsMap.get("QUEUED") || 0) +
      (countsMap.get("SUBMITTING") || 0) +
      (countsMap.get("PENDING") || 0);
    const needsAttention = countsMap.get("NEEDS_ATTENTION") || 0;
    const processed = countsMap.get("PROCESSED") || 0;
    const totalAll = countRows.reduce((sum, c) => sum + (c.count || 0), 0);

    const refunds = rows.map((b) => {
      const { checkoutSubaccount, ...safeBooking } = b;
      const currency = safeBooking.totalPrice?.currency || "NGN";
      const totalPaidMinor = Math.round(Number(safeBooking.totalPrice?.amount || 0) * 100);
      const subtotalMinor = Math.round(Number(safeBooking.subtotalPrice?.amount || 0) * 100);
      const platformFeeMinor = Math.round(Number(safeBooking.platformFeeAmount || 0) * 100);
      const gatewayFeeMinor =
        safeBooking.gatewayFeeMinor ??
        Math.round(Number(safeBooking.buyerGatewayFeeAmount || 0) * 100);
      const refundAmountMinor =
        safeBooking.refund?.amountMinor !== undefined && safeBooking.refund?.amountMinor !== null
          ? Number(safeBooking.refund.amountMinor)
          : totalPaidMinor;
      const settlementModel = resolveBookingSettlementModel(b);
      const payout = payoutByBooking.get(String(safeBooking._id)) || null;
      const refundBankDetails = safeBooking.paymentResolution?.refundBankDetails?.accountNumber
        ? safeBooking.paymentResolution.refundBankDetails
        : safeBooking.buyer?.bankDetails?.accountNumber
          ? safeBooking.buyer.bankDetails
          : null;

      return {
        ...safeBooking,
        bookingId: safeBooking._id,
        bookingType: "event-center",
        settlementModel,
        currency,
        totalPaidMinor,
        subtotalMinor,
        platformFeeMinor,
        gatewayFeeMinor,
        refundAmountMinor,
        refundBankDetails,
        hasReceipt: Boolean(safeBooking.paymentResolution?.receipt?.uploadedAt),
        relatedPayout: payout
          ? {
              _id: payout._id,
              reference: payout.reference,
              status: payout.status,
              amountMinor: payout.amountMinor,
            }
          : null,
        paystackEligibility: evaluatePaystackRefundEligibility({
          amountMinor: refundAmountMinor,
          currency,
          subtotalMinor,
          totalPaidMinor,
          settlementModel,
          checkoutSubaccount,
          refundMode: safeBooking.cancellation?.refundMode,
          refundState: safeBooking.refund?.state,
          providerId: safeBooking.refund?.providerId,
          domain: "eventCenter",
        }),
      };
    });

    return res.json({
      success: true,
      data: {
        refunds,
        counts: {
          pendingApproval,
          inProgress,
          needsAttention,
          processed,
          total: totalAll,
        },
        pagination: {
          total,
          page: pageNumber,
          limit: limitNumber,
          pages: Math.ceil(total / limitNumber),
        },
      },
    });
  } catch (error) {
    console.error("[ADMIN LIST VENUE ESCROW REFUNDS]", error);
    return res.status(500).json({
      success: false,
      message: "Could not fetch venue escrow refunds.",
    });
  }
}

async function initializeVenueEscrowRefund(req, res) {
  try {
    const { bookingId } = req.params;
    if (!mongoose.isValidObjectId(bookingId)) {
      return res.status(400).json({ success: false, message: "Invalid booking ID." });
    }
    const { notes, waiveFeeToMinimum } = req.body || {};
    const staffId = req.managementStaff?._id || req.user.id;

    const booking = await EventCenterBooking.findById(bookingId).select("+checkoutSubaccount");
    if (!booking) {
      return res.status(404).json({ success: false, message: "Venue booking not found." });
    }
    if (booking.status !== "CANCELLED") {
      return res.status(409).json({
        success: false,
        message: "Only cancelled venue bookings can have a refund initialized.",
      });
    }
    if (booking.paymentStatus === "REFUNDED" || booking.refund?.state === "PROCESSED") {
      return res.status(409).json({
        success: false,
        message: "This booking has already been refunded.",
      });
    }
    if (
      booking.cancellation?.refundMode === "DIRECT" ||
      (await EventCenterRefund.exists({ bookingId: booking._id }))
    ) {
      return res.status(409).json({
        success: false,
        message: "This booking uses a direct organiser refund. Manage it in Direct Refund Cases.",
      });
    }
    const settlementModel = resolveBookingSettlementModel(booking);
    if (settlementModel !== "ESCROW" || !booking.paymentReference) {
      return res.status(409).json({
        success: false,
        message: "Only escrow venue bookings with a Paystack payment reference can be initialized via Paystack.",
      });
    }
    if (booking.refund?.providerId) {
      return res.status(409).json({
        success: false,
        message: `Paystack already created refund #${booking.refund.providerId}. Use Retry with Customer Bank Details or reconcile it in Paystack.`,
      });
    }
    if (!["PENDING_APPROVAL", "NEEDS_ATTENTION"].includes(booking.refund?.state)) {
      return res.status(409).json({
        success: false,
        message: `Refund cannot be initialized while in status ${booking.refund?.state || "NONE"}.`,
      });
    }

    const financeSettings = await readFinanceSettings();
    const allowFeeWaiver =
      financeSettings?.eventCenterRefunds?.escrow
        ?.allowFeeWaiverToMeetGatewayMinimum !== false;
    const currency = booking.totalPrice?.currency || "NGN";
    const subtotalMinor = Math.round(Number(booking.subtotalPrice?.amount || 0) * 100);
    const totalPaidMinor = Math.round(Number(booking.totalPrice?.amount || 0) * 100);
    const currentAmountMinor =
      booking.refund?.amountMinor !== undefined && booking.refund?.amountMinor !== null
        ? Number(booking.refund.amountMinor)
        : totalPaidMinor;
    const minMinor = minProviderRefundMinor(currency, "eventCenter");
    let effectiveAmountMinor = currentAmountMinor;
    let feeWaived = false;

    if (isBelowProviderRefundMinimum(effectiveAmountMinor, currency, "eventCenter")) {
      if (waiveFeeToMinimum === true && !allowFeeWaiver) {
        return res.status(400).json({
          success: false,
          message:
            "Fee waivers to meet the gateway minimum are disabled in Venue Refund Settings. Settle this refund via manual bank transfer and upload the receipt.",
        });
      }
      if (
        waiveFeeToMinimum === true &&
        allowFeeWaiver &&
        subtotalMinor >= minMinor &&
        (totalPaidMinor <= 0 || minMinor <= totalPaidMinor)
      ) {
        effectiveAmountMinor = Math.min(subtotalMinor, minMinor);
        feeWaived = true;
      } else {
        return res.status(400).json({
          success: false,
          message: `Refund amount (${currency} ${(effectiveAmountMinor / 100).toFixed(2)}) is below Paystack's minimum accepted amount (${currency} ${(minMinor / 100).toFixed(2)}). ${allowFeeWaiver && subtotalMinor >= minMinor ? "Confirm waiving the cancellation fee to meet the minimum, or settle via manual bank transfer." : "Settle this refund via manual bank transfer and upload the receipt."}`,
        });
      }
    }

    const previousState = booking.refund?.state;
    const previousAmountMinor = currentAmountMinor;
    const approvalNotes = typeof notes === "string" ? notes.trim().slice(0, 1000) : "";

    const claimed = await EventCenterBooking.findOneAndUpdate(
      {
        _id: booking._id,
        status: "CANCELLED",
        paymentStatus: { $ne: "REFUNDED" },
        "refund.state": { $in: ["PENDING_APPROVAL", "NEEDS_ATTENTION"] },
        $or: [
          { "refund.providerId": { $exists: false } },
          { "refund.providerId": null },
          { "refund.providerId": "" },
        ],
      },
      {
        $set: {
          "refund.state": "QUEUED",
          "refund.amountMinor": effectiveAmountMinor,
          "refund.approvedAt": new Date(),
          "refund.approvedBy": staffId,
          "refund.approvalNotes": approvalNotes,
          "refund.lastError": "",
          "refund.leaseUntil": new Date(0),
          paymentResolutionRequired: true,
        },
        $unset: { "refund.leaseToken": "" },
      },
      { new: true },
    );

    if (!claimed) {
      return res.status(409).json({
        success: false,
        message: "This refund was already initialized or updated by another operator.",
      });
    }

    if (feeWaived === true && effectiveAmountMinor > previousAmountMinor) {
      const VenuePayout = require("../../models/client/venuePayout.schema");
      if (mongoose.connection.readyState === 1 || Boolean(VenuePayout.findOne?.mock)) {
        const payout = await VenuePayout.findOne({ booking: booking._id });
        if (payout && payout.status === "FROZEN") {
          const deltaMinor = effectiveAmountMinor - previousAmountMinor;
          const nextAmount = Math.max(0, Math.round(Number(payout.amountMinor || 0)) - deltaMinor);
          payout.amountMinor = nextAmount;
          if (nextAmount <= 0) {
            payout.status = "CANCELLED";
            payout.lastError = "Cancellation fee waived to meet Paystack refund minimum.";
          }
          await payout.save();
        }
      }
    }

    await recordAdminAction({
      req,
      adminId: staffId,
      action: "VENUE_ESCROW_REFUND_INITIALIZED",
      targetType: "EventCenterBooking",
      targetId: booking._id,
      previousValue: { refundState: previousState, amountMinor: previousAmountMinor },
      newValue: { refundState: "QUEUED", amountMinor: effectiveAmountMinor, feeWaived },
      metadata: {
        paymentReference: booking.paymentReference,
        amountMinor: effectiveAmountMinor,
        currency,
        feeWaived,
        notes: approvalNotes || undefined,
      },
    });

    try {
      await processVenueRefund(booking._id);
    } catch (workerErr) {
      console.error("[INITIALIZE VENUE ESCROW REFUND WORKER]", workerErr.message);
    }

    const updated = await EventCenterBooking.findById(booking._id)
      .select("paymentStatus refund")
      .lean();
    const refundState = updated?.refund?.state || "QUEUED";
    const providerId = updated?.refund?.providerId || null;
    const lastError = updated?.refund?.lastError || "";

    let message = "Paystack refund queued for processing.";
    let requiresAttention = false;
    if (refundState === "PROCESSED") {
      message = "Paystack refund completed.";
    } else if (refundState === "PENDING") {
      message = providerId
        ? `Paystack refund initialized (ID: ${providerId}) and is processing.`
        : "Paystack refund initialized and is processing.";
    } else if (refundState === "NEEDS_ATTENTION") {
      requiresAttention = true;
      message =
        lastError ||
        "Paystack rejected or flagged this refund. Review the error details below.";
    }

    return res.json({
      success: true,
      message,
      data: {
        bookingId: String(booking._id),
        refundState,
        paymentStatus: updated?.paymentStatus,
        providerId,
        amountMinor: updated?.refund?.amountMinor ?? effectiveAmountMinor,
        lastError,
        requiresAttention,
        feeWaived,
      },
    });
  } catch (error) {
    console.error("[ADMIN INITIALIZE VENUE ESCROW REFUND]", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode
        ? error.message
        : "Could not initialize venue escrow refund.",
    });
  }
}

module.exports = {
  listEventRefundBatches,
  getEventRefundBatchDetail,
  triggerBatch,
  listVenueEscrowRefunds,
  initializeVenueEscrowRefund,
  retryEscrowRefundWithCustomerDetails,
  settleTransferredEscrowTicketRefund,
  getTransferredEscrowTicketReceiptAdmin,
  initiateTransferredEscrowPaystackTransfer,
  finalizeTransferredEscrowPaystackTransferOtp,
  resendTransferredEscrowPaystackTransferOtp,
  syncTransferredEscrowPaystackTransfer,
};
