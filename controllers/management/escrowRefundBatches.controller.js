const mongoose = require("mongoose");
const EventRefundBatch = require("../../models/client/eventRefundBatch.schema");
const EventBooking = require("../../models/client/eventBooking.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const { getPaymentGateway } = require("../../services/payment");
const {
  triggerEventRefundBatch,
  processEventEscrowRefunds,
} = require("../../services/eventEscrowRefund.service");
const { recordAdminAction } = require("../../services/management/adminAudit.service");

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
    const bookings = await EventBooking.find({ "refund.batchId": batch._id })
      .select(
        "paymentReference buyer guestDetails totalAmount platformFeeAmount organiserPayoutAmount currency paymentStatus refund createdAt",
      )
      .populate("buyer", "firstName surname email phoneNumber")
      .sort({ createdAt: 1 })
      .lean();
    return res.json({
      success: true,
      data: { batch, bookings },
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

module.exports = {
  listEventRefundBatches,
  getEventRefundBatchDetail,
  triggerBatch,
  retryEscrowRefundWithCustomerDetails,
};
