const mongoose = require("mongoose");
const EventRefundBatch = require("../../models/client/eventRefundBatch.schema");
const EventBooking = require("../../models/client/eventBooking.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const EventPayout = require("../../models/client/eventPayout.schema");
const UserEventTicket = require("../../models/client/userEventTicket.schema");
const { getPaymentGateway } = require("../../services/payment");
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
    const { status, page = 1, limit = 20 } = req.query;
    const filter = {};
    if (status && status !== "all") {
      filter.status = String(status).toUpperCase();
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
      .select("+escrowRefund.receipt.publicId escrowRefund")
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

module.exports = {
  listEventRefundBatches,
  getEventRefundBatchDetail,
  triggerBatch,
  retryEscrowRefundWithCustomerDetails,
  settleTransferredEscrowTicketRefund,
  getTransferredEscrowTicketReceiptAdmin,
  initiateTransferredEscrowPaystackTransfer,
  finalizeTransferredEscrowPaystackTransferOtp,
  resendTransferredEscrowPaystackTransferOtp,
  syncTransferredEscrowPaystackTransfer,
};
