const EventBooking = require("../../models/client/eventBooking.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const VenueRescheduleCheckout = require("../../models/client/venueRescheduleCheckout.schema");
const mongoose = require("mongoose");
const { getPaymentGateway } = require("../../services/payment");

const {
  paymentLedger,
  formatPaymentLedgerCsv,
  enrichPaymentRecord,
} = require("../../services/management/paymentLedger.service");
const { recordAdminAction } = require("../../services/management/adminAudit.service");

function buildPaymentsQuery(rawQuery = {}) {
  const { reference, status, type = "all", from, to } = rawQuery;
  if (!["all", "event", "event-center"].includes(type)) {
    return { error: "Invalid payment type" };
  }
  if (
    status &&
    !["PENDING", "COMPLETED", "FAILED", "REFUNDED", "FAILED_REFUND"].includes(status)
  ) {
    return { error: "Invalid payment status" };
  }
  if (reference !== undefined && typeof reference !== "string") {
    return { error: "Reference must be text" };
  }
  const query = {};
  if (reference?.trim()) {
    query.paymentReference = new RegExp(
      reference
        .trim()
        .slice(0, 200)
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      "i",
    );
  }
  if (status) query.paymentStatus = status;
  if (from || to) {
    const dateRange = {};
    if (from && !Number.isNaN(Date.parse(from))) {
      dateRange.$gte = new Date(from);
    }
    if (to && !Number.isNaN(Date.parse(to))) {
      const end = new Date(to);
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(to))) end.setUTCHours(23, 59, 59, 999);
      dateRange.$lte = end;
    }
    if (Object.keys(dateRange).length > 0) query.createdAt = dateRange;
  }
  return { query, type };
}

const getPayments = async (req, res) => {
  try {
    const parsed = buildPaymentsQuery(req.query);
    if (parsed.error) {
      return res.status(400).json({ success: false, message: parsed.error });
    }
    const positiveInteger = (value, fallback, maximum) =>
      Number.isSafeInteger(Number(value)) && Number(value) > 0
        ? Math.min(Number(value), maximum)
        : fallback;
    const page = positiveInteger(req.query.page, 1, 1000000);
    const limit = positiveInteger(req.query.limit, 20, 100);
    const data = await paymentLedger({
      query: parsed.query,
      type: parsed.type,
      page,
      limit,
    });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    console.error("[ADMIN GET PAYMENTS ERROR]", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error fetching payments" });
  }
};

const exportPaymentsCsv = async (req, res) => {
  try {
    const parsed = buildPaymentsQuery(req.query);
    if (parsed.error) {
      return res.status(400).json({ success: false, message: parsed.error });
    }
    const data = await paymentLedger({
      query: parsed.query,
      type: parsed.type,
      page: 1,
      limit: 5000,
    });
    await recordAdminAction({
      req,
      action: "EXPORT_TRANSACTION_LEDGER_CSV",
      targetType: "System",
      metadata: { count: data.payments.length, filters: req.query },
    });
    const csv = formatPaymentLedgerCsv(data.payments);
    const dateStamp = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="munasaba_transaction_ledger_${dateStamp}.csv"`,
    );
    res.setHeader("Cache-Control", "no-store");
    return res.send(csv);
  } catch (error) {
    console.error("[ADMIN EXPORT PAYMENTS CSV ERROR]", error);
    return res
      .status(500)
      .json({ success: false, message: "Could not export transaction ledger CSV" });
  }
};

const verifyPaymentReference = async (req, res) => {
  try {
    const { reference } = req.params;
    const data = await getPaymentGateway().verifyPayment(reference);

    // Best-effort backfill of real Paystack channel & fee onto the matching ledger record.
    try {
      const channel =
        typeof data?.channel === "string" && data.channel.trim()
          ? data.channel.trim().toLowerCase()
          : null;
      const rawFee = Number(data?.fees);
      const feeMinor =
        Number.isFinite(rawFee) && rawFee >= 0 ? Math.round(rawFee) : null;
      if (channel || feeMinor !== null) {
        const patch = {};
        if (channel) patch.paymentChannel = channel;
        if (feeMinor !== null) patch.gatewayFeeMinor = feeMinor;
        const models = [EventBooking, EventCenterBooking, VenueRescheduleCheckout];
        for (const Model of models) {
          const updated = await Model.updateOne(
            { paymentReference: reference },
            { $set: patch },
          );
          if (updated?.matchedCount > 0) break;
        }
      }
    } catch (backfillError) {
      console.error("[ADMIN VERIFY BACKFILL ERROR]", backfillError?.message || backfillError);
    }

    res.status(200).json({
      success: true,
      message: "Payment reference verified",
      data,
    });
  } catch (error) {
    console.error("[ADMIN VERIFY PAYMENT ERROR]", error);
    res
      .status(500)
      .json({ success: false, message: "Could not verify payment reference" });
  }
};

// @desc Get single payment detail
// @route GET /api/admin/payments/:id
const getPaymentDetail = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.isValidObjectId(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid payment ID" });
    }

    let payment = await EventBooking.findById(id)
      .populate("buyer", "firstName surname email phoneNumber profilePicture")
      .populate({
        path: "eventId",
        select: "title status images location createdBy",
        populate: { path: "createdBy", select: "firstName surname email" },
      })
      .lean();

    if (payment) {
      return res.status(200).json({
        success: true,
        data: { payment: enrichPaymentRecord({ ...payment, paymentType: "event" }) },
      });
    }

    payment = await EventCenterBooking.findById(id)
      .select("-qrPayload")
      .populate("buyer", "firstName surname email phoneNumber profilePicture")
      .populate("organiser", "firstName surname email")
      .populate({
        path: "eventCenter",
        select: "venueName status images location createdBy",
        populate: { path: "createdBy", select: "firstName surname email" },
      })
      .lean();

    if (payment) {
      return res.status(200).json({
        success: true,
        data: { payment: enrichPaymentRecord({ ...payment, paymentType: "event-center" }) },
      });
    }

    payment = await VenueRescheduleCheckout.findById(id)
      .populate("buyer", "firstName surname email phoneNumber profilePicture")
      .populate({
        path: "eventCenter",
        select: "venueName status images location createdBy",
        populate: { path: "createdBy", select: "firstName surname email" },
      })
      .populate("booking", "ticketNumber status")
      .lean();

    if (payment) {
      return res.status(200).json({
        success: true,
        data: {
          payment: enrichPaymentRecord({
            ...payment,
            paymentType: "event-center",
            isRescheduleCheckout: true,
          }),
        },
      });
    }

    return res
      .status(404)
      .json({ success: false, message: "Payment not found" });
  } catch (error) {
    console.error("[ADMIN GET PAYMENT DETAIL ERROR]", error);
    res
      .status(500)
      .json({
        success: false,
        message: "Server error fetching payment detail",
      });
  }
};

module.exports = {
  getPayments,
  exportPaymentsCsv,
  getPaymentDetail,
  verifyPaymentReference,
};
