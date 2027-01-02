const {
  paymentLedger,
} = require("../../services/management/paymentLedger.service");
const EventBooking = require("../../models/client/eventBooking.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const EventRefund = require("../../models/client/eventRefund.schema");
const VenueRescheduleCheckout = require("../../models/client/venueRescheduleCheckout.schema");
const mongoose = require("mongoose");
const Staff = require("../../models/management/staff.schema");
const VenuePayout = require("../../models/client/venuePayout.schema");
const { recordAdminAction } = require("../../services/management/adminAudit.service");
const { evaluatePaystackRefundEligibility } = require("../../services/payment/refundLimits");
const { readFinanceSettings } = require("../../services/financeSettings.service");
const { resolveBookingSettlementModel } = require("../../services/settlementRouting.service");
const getRefunds = async (req, res) => {
  try {
    const { search, type = "all", page = 1, limit = 20, support, eventId, status } = req.query;
    if (
      !["all", "event", "event-center", "direct"].includes(type) ||
      (search !== undefined && typeof search !== "string")
    ) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid refund filters" });
    }
    const pageNumber = Math.max(1, Number.parseInt(page, 10) || 1);
    const limitNumber = Math.min(
      100,
      Math.max(1, Number.parseInt(limit, 10) || 20),
    );
    if (type === "direct") {
      const directQuery = support === "open" ? { "supportRequest.status": "OPEN" } : {};
      if (eventId && mongoose.isValidObjectId(eventId)) {
        directQuery.eventId = eventId;
      }
      const allowedDirectStatuses = new Set([
        "AWAITING_BUYER_DETAILS",
        "DUE_FROM_ORGANISER",
        "MARKED_PAID",
        "CONFIRMED_BY_BUYER",
        "OVERDUE",
        "DISPUTED",
      ]);
      const normalizedStatus = typeof status === "string" ? status.toUpperCase() : "";
      if (allowedDirectStatuses.has(normalizedStatus)) {
        directQuery.status = normalizedStatus;
      }
      if (search) {
        const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        directQuery.$or = [
          { organiserReference: new RegExp(escaped, "i") },
          { status: new RegExp(escaped, "i") },
        ];
      }
      const [refunds, total] = await Promise.all([
        EventRefund.find(directQuery)
          .select("+managementCase")
          .populate("buyer", "firstName surname email phoneNumber")
          .populate("organiser", "firstName surname email")
          .populate("eventId", "title")
          .populate("managementCase.assignedTo", "firstName surname email")
          .sort({ dueAt: 1, createdAt: -1 })
          .skip((pageNumber - 1) * limitNumber)
          .limit(limitNumber)
          .lean(),
        EventRefund.countDocuments(directQuery),
      ]);
      const metrics = await EventRefund.aggregate([
        { $match: directQuery },
        { $group: {
          _id: "$currency",
          confirmed: { $sum: { $cond: [{ $eq: ["$status", "CONFIRMED_BY_BUYER"] }, 1, 0] } },
          attention: { $sum: { $cond: [{ $in: ["$status", ["OVERDUE", "DISPUTED"]] }, 1, 0] } },
          volumeMinor: { $sum: { $cond: [{ $eq: ["$status", "CONFIRMED_BY_BUYER"] }, "$amountMinor", 0] } },
        } },
      ]);
      return res.status(200).json({ success: true, data: {
        refunds: refunds.map((refund) => ({
          ...refund,
          bookingType: "event-cancellation",
          paymentStatus: refund.status,
          paymentReference: refund.organiserReference || `DIRECT-${refund._id}`,
          totalAmount: refund.amountMinor,
        })),
        metrics: {
          refunded: metrics.reduce((sum, item) => sum + item.confirmed, 0),
          failed: metrics.reduce((sum, item) => sum + item.attention, 0),
          volume: metrics.reduce((sum, item) => sum + item.volumeMinor, 0) / 100,
          currencies: metrics.map((item) => ({ currency: item._id, volume: item.volumeMinor / 100 })),
        },
        pagination: { total, page: pageNumber, limit: limitNumber, pages: Math.ceil(total / limitNumber) },
      }});
    }
    const query = {
      $or: [
        { paymentStatus: { $in: ["REFUNDED", "FAILED_REFUND"] } },
        { "refund.state": { $exists: true, $ne: null } },
        { paymentResolutionRequired: true },
      ],
    };
    if (search) {
      query.paymentReference = new RegExp(
        search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
        "i",
      );
    }
    const result = await paymentLedger({
      query,
      type,
      page: pageNumber,
      limit: limitNumber,
    });
    return res.status(200).json({
      success: true,
      data: {
        refunds: result.payments.map(({ paymentType, ...booking }) => ({
          ...booking,
          bookingType: paymentType,
        })),
        metrics: {
          refunded: result.metrics.refunded,
          failed: result.metrics.failedRefunds,
          volume: result.metrics.refundedVolume,
          currencies: result.metrics.currencies.map(
            ({ currency, refundedVolume }) => ({
              currency,
              volume: refundedVolume,
            }),
          ),
        },
        pagination: result.pagination,
      },
    });
  } catch (error) {
    console.error("[ADMIN GET REFUNDS ERROR]", error);
    res
      .status(500)
      .json({ success: false, message: "Server error fetching refunds" });
  }
};

const getRefundDetail = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.isValidObjectId(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid refund ID" });
    }

    let refund = await EventBooking.findById(id)
      .populate("buyer", "firstName surname email phoneNumber profilePicture")
      .populate({
        path: "eventId",
        select: "title status images location createdBy",
        populate: { path: "createdBy", select: "firstName surname email" },
      })
      .lean();

    if (
      refund &&
      (["REFUNDED", "FAILED_REFUND"].includes(refund.paymentStatus) ||
        refund.refund?.state ||
        refund.paymentResolutionRequired)
    ) {
      return res.status(200).json({
        success: true,
        data: {
          refund: {
            ...refund,
            bookingType: "event",
            hasPlatformReceipt: Boolean(refund.paymentResolution?.receipt?.uploadedAt),
          },
        },
      });
    }

    refund = await EventRefund.findById(id)
      .select("+managementCase")
      .populate("buyer", "firstName surname email phoneNumber profilePicture")
      .populate("organiser", "firstName surname email")
      .populate("eventId", "title status images location createdBy")
      .populate("managementCase.assignedTo", "firstName surname email")
      .populate("managementCase.notes.author", "firstName surname email")
      .lean();
    if (refund) {
      return res.status(200).json({
        success: true,
        data: { refund: {
          ...refund,
          bookingType: "event-cancellation",
          paymentStatus: refund.status,
          paymentReference: refund.organiserReference || `DIRECT-${refund._id}`,
          totalAmount: refund.amountMinor,
        } },
      });
    }

    refund = await EventCenterBooking.findById(id)
      .populate("buyer", "firstName surname email phoneNumber profilePicture bankDetails")
      .populate("organiser", "firstName surname email")
      .populate("cancellation.actor", "firstName surname email")
      .populate("paymentResolution.owner", "firstName surname email")
      .populate("refund.approvedBy", "firstName surname email")
      .populate({
        path: "eventCenter",
        select: "venueName status images location createdBy",
        populate: { path: "createdBy", select: "firstName surname email" },
      })
      .select("-qrPayload +checkoutSubaccount")
      .lean();

    if (
      refund &&
      (["REFUNDED", "FAILED_REFUND"].includes(refund.paymentStatus) ||
        refund.refund?.state ||
        refund.paymentResolutionRequired)
    ) {
      const { checkoutSubaccount, ...safeRefund } = refund;
      const currency = safeRefund.totalPrice?.currency || "NGN";
      const totalPaidMinor = Math.round(Number(safeRefund.totalPrice?.amount || 0) * 100);
      const subtotalMinor = Math.round(Number(safeRefund.subtotalPrice?.amount || 0) * 100);
      const refundAmountMinor =
        safeRefund.refund?.amountMinor !== undefined && safeRefund.refund?.amountMinor !== null
          ? Number(safeRefund.refund.amountMinor)
          : totalPaidMinor;
      const settlementModel = resolveBookingSettlementModel(refund);
      const [payout] = await Promise.all([
        VenuePayout.findOne({ booking: safeRefund._id })
          .select("_id reference status amountMinor")
          .lean(),
        readFinanceSettings(),
      ]);
      const refundBankDetails = safeRefund.paymentResolution?.refundBankDetails?.accountNumber
        ? safeRefund.paymentResolution.refundBankDetails
        : safeRefund.buyer?.bankDetails?.accountNumber
          ? safeRefund.buyer.bankDetails
          : null;
      return res.status(200).json({
        success: true,
        data: {
          refund: {
            ...safeRefund,
            bookingType: "event-center",
            settlementModel,
            hasPlatformReceipt: Boolean(safeRefund.paymentResolution?.receipt?.uploadedAt),
            refundBankDetails,
            relatedPayout: payout || null,
            paystackEligibility: evaluatePaystackRefundEligibility({
              amountMinor: refundAmountMinor,
              currency,
              subtotalMinor,
              totalPaidMinor,
              settlementModel,
              checkoutSubaccount,
              refundMode: safeRefund.cancellation?.refundMode,
              refundState: safeRefund.refund?.state,
              providerId: safeRefund.refund?.providerId,
              domain: "eventCenter",
            }),
          },
        },
      });
    }

    // Reschedule balance payments appear in the refund ledger, so their
    // detail view must resolve too.
    const reschedule = await VenueRescheduleCheckout.findById(id)
      .populate("buyer", "firstName surname email phoneNumber profilePicture")
      .populate({
        path: "eventCenter",
        select: "venueName status images location createdBy",
        populate: { path: "createdBy", select: "firstName surname email" },
      })
      .populate("booking", "ticketNumber status")
      .lean();
    if (reschedule) {
      return res.status(200).json({
        success: true,
        data: {
          refund: {
            ...reschedule,
            bookingType: "event-center",
            bookingId: reschedule.booking?._id || reschedule.booking || null,
            hasPlatformReceipt: Boolean(reschedule.paymentResolution?.receipt?.uploadedAt),
          },
        },
      });
    }

    return res
      .status(404)
      .json({ success: false, message: "Refund not found" });
  } catch (error) {
    console.error("[ADMIN GET REFUND DETAIL ERROR]", error);
    res
      .status(500)
      .json({ success: false, message: "Server error fetching refund detail" });
  }
};

const getRefundReceipt = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid refund ID." });
    }
    const refund = await EventRefund.findById(req.params.id)
      .select("+receipt.publicId eventId bookingId")
      .lean();
    if (refund) {
      if (!refund.receipt?.publicId) {
        return res.status(404).json({ success: false, message: "No proof-of-payment receipt uploaded for this refund." });
      }
      const cloudinary = require("../../utils/cloudinary");
      const url = cloudinary.utils.private_download_url(refund.receipt.publicId, refund.receipt.format, {
        type: "authenticated",
        resource_type: "image",
        attachment: false,
        expires_at: Math.floor(Date.now() / 1000) + 300,
      });
      await recordAdminAction({
        req,
        action: "EVENT_REFUND_RECEIPT_VIEWED",
        targetType: "EventRefund",
        targetId: refund._id,
        metadata: { eventId: refund.eventId, bookingId: refund.bookingId },
      });
      res.set("Cache-Control", "no-store");
      return res.json({ success: true, data: { url } });
    }

    // Fallback: check platform-settled refunds on EventBooking / EventCenterBooking / VenueRescheduleCheckout
    const { getSignedReceiptUrl } = require("../../services/management/settlementReceipt.service");
    for (const [Model, targetType] of [
      [EventBooking, "EventBooking"],
      [EventCenterBooking, "EventCenterBooking"],
      [VenueRescheduleCheckout, "VenueRescheduleCheckout"],
    ]) {
      const doc = await Model.findById(req.params.id)
        .select("+paymentResolution.receipt.publicId")
        .lean();
      if (doc) {
        if (!doc.paymentResolution?.receipt?.publicId) {
          return res.status(404).json({
            success: false,
            message: "No manual settlement receipt uploaded for this platform refund.",
          });
        }
        const url = getSignedReceiptUrl(doc.paymentResolution.receipt);
        await recordAdminAction({
          req,
          action: "PLATFORM_REFUND_RECEIPT_VIEWED",
          targetType,
          targetId: doc._id,
        });
        res.set("Cache-Control", "no-store");
        return res.json({ success: true, data: { url } });
      }
    }

    return res.status(404).json({ success: false, message: "Refund record not found." });
  } catch (error) {
    console.error("[ADMIN EVENT REFUND RECEIPT ERROR]", error);
    return res.status(500).json({ success: false, message: "Could not load refund receipt." });
  }
};

async function loadDirectRefundForAdmin(id) {
  if (!mongoose.isValidObjectId(id)) return null;
  return EventRefund.findById(id).select("+managementCase");
}

const assignDirectRefundCase = async (req, res) => {
  try {
    const refund = await loadDirectRefundForAdmin(req.params.id);
    if (!refund) return res.status(404).json({ success: false, message: "Direct refund case not found." });
    const assigneeId = req.body?.assigneeId || req.managementStaff?._id || req.user.id;
    const assignee = await Staff.findById(assigneeId).select("_id isActive status").lean();
    if (!assignee?.isActive || assignee.status !== "active") return res.status(400).json({ success: false, message: "Assignee must be an active management staff member." });
    const previousValue = refund.managementCase?.toObject?.() || refund.managementCase || {};
    refund.managementCase = refund.managementCase || { notes: [] };
    refund.managementCase.assignedTo = assignee._id;
    refund.managementCase.status = "IN_REVIEW";
    await refund.save();
    await recordAdminAction({ req, action: "ASSIGN_EVENT_REFUND_CASE", targetType: "EventRefund", targetId: refund._id, previousValue, newValue: { assignedTo: assignee._id, status: "IN_REVIEW" } });
    return res.json({ success: true, data: refund });
  } catch (error) { console.error("[ASSIGN DIRECT REFUND CASE]", error); return res.status(500).json({ success: false, message: "Could not assign refund case." }); }
};

const addDirectRefundCaseNote = async (req, res) => {
  try {
    const body = String(req.body?.body || "").trim();
    if (!body) return res.status(400).json({ success: false, message: "A case note is required." });
    const refund = await loadDirectRefundForAdmin(req.params.id);
    if (!refund) return res.status(404).json({ success: false, message: "Direct refund case not found." });
    refund.managementCase = refund.managementCase || { notes: [] };
    refund.managementCase.notes.push({ author: req.managementStaff?._id || req.user.id, body });
    if (refund.managementCase.status === "OPEN") refund.managementCase.status = "IN_REVIEW";
    await refund.save();
    await recordAdminAction({ req, action: "ADD_EVENT_REFUND_CASE_NOTE", targetType: "EventRefund", targetId: refund._id, metadata: { noteLength: body.length } });
    return res.status(201).json({ success: true, data: refund });
  } catch (error) { console.error("[DIRECT REFUND CASE NOTE]", error); return res.status(500).json({ success: false, message: "Could not add case note." }); }
};

const resolveDirectRefundCase = async (req, res) => {
  try {
    const resolution = String(req.body?.resolution || "").trim();
    if (!resolution) return res.status(400).json({ success: false, message: "A resolution note is required." });
    const refund = await loadDirectRefundForAdmin(req.params.id);
    if (!refund) return res.status(404).json({ success: false, message: "Direct refund case not found." });
    const previousValue = { caseStatus: refund.managementCase?.status, resolution: refund.managementCase?.resolution };
    refund.managementCase = refund.managementCase || { notes: [] };
    refund.managementCase.status = "RESOLVED";
    if (refund.supportRequest?.status === "OPEN") refund.supportRequest.status = "RESOLVED";
    refund.managementCase.resolution = resolution;
    refund.managementCase.resolvedAt = new Date();
    refund.managementCase.resolvedBy = req.managementStaff?._id || req.user.id;
    await refund.save();
    await recordAdminAction({ req, action: "RESOLVE_EVENT_REFUND_CASE", targetType: "EventRefund", targetId: refund._id, previousValue, newValue: { caseStatus: "RESOLVED", resolution } });
    return res.json({ success: true, data: refund });
  } catch (error) { console.error("[RESOLVE DIRECT REFUND CASE]", error); return res.status(500).json({ success: false, message: "Could not resolve refund case." }); }
};

const recoverDirectRefundCase = (req, res) =>
  require("../../services/refundRecovery.service").recoverUnpaidDirectRefund(
    req,
    res,
    "event",
  );

module.exports = {
  getRefunds,
  getRefundDetail,
  getRefundReceipt,
  assignDirectRefundCase,
  addDirectRefundCaseNote,
  resolveDirectRefundCase,
  recoverDirectRefundCase,
};
