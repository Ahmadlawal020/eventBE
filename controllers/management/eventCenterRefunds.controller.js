const EventCenterRefund = require("../../models/client/eventCenterRefund.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const User = require("../../models/client/user.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const mongoose = require("mongoose");
const Staff = require("../../models/management/staff.schema");
const { recordAdminAction } = require("../../services/management/adminAudit.service");
const { evaluatePaystackRefundEligibility } = require("../../services/payment/refundLimits");
const { readFinanceSettings } = require("../../services/financeSettings.service");
const { resolveBookingSettlementModel } = require("../../services/settlementRouting.service");

const escapeRegex = (value = "") => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const getOverviewCounts = async () => {
  const [
    directTotal,
    directAttention,
    directOpenSupport,
    totalCancellations,
    gatewayRefunds,
    gatewayAttention,
    gatewayPendingApproval,
  ] = await Promise.all([
    EventCenterRefund.countDocuments({}),
    EventCenterRefund.countDocuments({ status: { $in: ["OVERDUE", "DISPUTED"] } }),
    EventCenterRefund.countDocuments({ "supportRequest.status": "OPEN" }),
    EventCenterBooking.countDocuments({ status: "CANCELLED" }),
    EventCenterBooking.countDocuments({
      $or: [
        { paymentStatus: { $in: ["REFUNDED", "FAILED_REFUND"] } },
        { "refund.state": { $exists: true, $ne: null } },
      ],
    }),
    EventCenterBooking.countDocuments({
      $or: [
        { paymentStatus: "FAILED_REFUND" },
        { "refund.state": "NEEDS_ATTENTION" },
        { paymentResolutionRequired: true },
      ],
    }),
    EventCenterBooking.countDocuments({
      status: "CANCELLED",
      "refund.state": "PENDING_APPROVAL",
    }),
  ]);
  return {
    directTotal,
    directAttention,
    directOpenSupport,
    totalCancellations,
    gatewayRefunds,
    gatewayAttention,
    gatewayPendingApproval,
  };
};

const getRefunds = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const type = typeof req.query.type === "string" ? req.query.type : "direct";
    if (req.query.search !== undefined && (typeof req.query.search !== "string" || req.query.search.length > 100)) {
      return res.status(400).json({ message: "Invalid refund search." });
    }
    const search = req.query.search?.trim() || "";
    const literal = search ? new RegExp(escapeRegex(search), "i") : null;

    if (type === "cancellations" || type === "gateway") {
      const [people, venues] = literal
        ? await Promise.all([
            User.find({ $or: [{ firstName: literal }, { surname: literal }, { email: literal }] }).select("_id").limit(200).lean(),
            EventCenter.find({ venueName: literal }).select("_id").limit(200).lean(),
          ])
        : [[], []];
      const peopleIds = people.map((p) => p._id);
      const venueIds = venues.map((v) => v._id);

      const baseFilter =
        type === "cancellations"
          ? { status: "CANCELLED" }
          : {
              $or: [
                { paymentStatus: { $in: ["REFUNDED", "FAILED_REFUND"] } },
                { "refund.state": { $exists: true, $ne: null } },
                { paymentResolutionRequired: true },
              ],
            };
      if (literal) {
        const searchOr = [
          { paymentReference: literal },
          { paystackReference: literal },
          { ticketNumber: literal },
          { "guestDetails.fullName": literal },
          { "guestDetails.email": literal },
          { "cancellation.reason": literal },
          { buyer: { $in: peopleIds } },
          { organiser: { $in: peopleIds } },
          { eventCenter: { $in: venueIds } },
        ];
        if (baseFilter.$or) {
          baseFilter.$and = [{ $or: baseFilter.$or }, { $or: searchOr }];
          delete baseFilter.$or;
        } else {
          baseFilter.$or = searchOr;
        }
      }

      const [bookings, total, overview, bookingMetrics] = await Promise.all([
        EventCenterBooking.find(baseFilter)
          .select("-qrPayload +checkoutSubaccount")
          .populate("buyer", "firstName surname email phoneNumber bankDetails")
          .populate("organiser", "firstName surname email")
          .populate("eventCenter", "venueName")
          .populate("cancellation.actor", "firstName surname email")
          .populate("paymentResolution.owner", "firstName surname email")
          .populate("refund.approvedBy", "firstName surname email")
          .sort({ "cancellation.at": -1, updatedAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
        EventCenterBooking.countDocuments(baseFilter),
        getOverviewCounts(),
        EventCenterBooking.aggregate([
          { $match: baseFilter },
          {
            $group: {
              _id: { $ifNull: ["$totalPrice.currency", "NGN"] },
              refundedCount: {
                $sum: {
                  $cond: [
                    {
                      $or: [
                        { $eq: ["$paymentStatus", "REFUNDED"] },
                        { $eq: ["$refund.state", "PROCESSED"] },
                      ],
                    },
                    1,
                    0,
                  ],
                },
              },
              failedCount: {
                $sum: {
                  $cond: [
                    {
                      $or: [
                        { $eq: ["$paymentStatus", "FAILED_REFUND"] },
                        { $eq: ["$refund.state", "NEEDS_ATTENTION"] },
                        { $eq: ["$paymentResolutionRequired", true] },
                      ],
                    },
                    1,
                    0,
                  ],
                },
              },
              volume: {
                $sum: {
                  $cond: [
                    {
                      $or: [
                        { $eq: ["$paymentStatus", "REFUNDED"] },
                        { $eq: ["$refund.state", "PROCESSED"] },
                      ],
                    },
                    {
                      $cond: [
                        { $ne: [{ $ifNull: ["$refund.amountMinor", null] }, null] },
                        { $divide: ["$refund.amountMinor", 100] },
                        { $ifNull: ["$totalPrice.amount", 0] },
                      ],
                    },
                    0,
                  ],
                },
              },
            },
          },
        ]),
      ]);

      const bookingIds = bookings.map((b) => b._id);
      const [linkedDirects] = await Promise.all([
        bookingIds.length
          ? EventCenterRefund.find({ bookingId: { $in: bookingIds } })
              .select("_id bookingId status amountMinor confirmedMinor sentMinor currency dueAt")
              .lean()
          : [],
        readFinanceSettings(),
      ]);
      const directByBooking = new Map(linkedDirects.map((d) => [String(d.bookingId), d]));

      const refundedCount = bookingMetrics.reduce((n, r) => n + (r.refundedCount || 0), 0);
      const failedCount = bookingMetrics.reduce((n, r) => n + (r.failedCount || 0), 0);
      const currencies = bookingMetrics
        .filter((r) => (r.volume || 0) > 0)
        .map((r) => ({ currency: r._id, volume: r.volume }));

      return res.json({
        success: true,
        data: {
          refunds: bookings.map((b) => {
            const { checkoutSubaccount, ...safeBooking } = b;
            const currency = safeBooking.totalPrice?.currency || "NGN";
            const totalPaidMinor = Math.round(Number(safeBooking.totalPrice?.amount || 0) * 100);
            const subtotalMinor = Math.round(Number(safeBooking.subtotalPrice?.amount || 0) * 100);
            const refundAmountMinor =
              safeBooking.refund?.amountMinor !== undefined && safeBooking.refund?.amountMinor !== null
                ? Number(safeBooking.refund.amountMinor)
                : totalPaidMinor;
            const settlementModel = resolveBookingSettlementModel(b);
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
              paymentReference: safeBooking.paymentReference || safeBooking.paystackReference || safeBooking.ticketNumber || String(safeBooking._id),
              directRefund: directByBooking.get(String(safeBooking._id)) || null,
              hasPlatformReceipt: Boolean(safeBooking.paymentResolution?.receipt?.uploadedAt),
              refundBankDetails,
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
          }),
          metrics: {
            refunded: type === "gateway" ? overview.gatewayRefunds : refundedCount,
            failed: type === "gateway" ? overview.gatewayAttention : failedCount,
            volume: currencies.length === 1 ? currencies[0].volume : null,
            currencies,
            overview,
          },
          pagination: { total, page, limit, pages: Math.ceil(total / limit) },
        },
      });
    }

    const filter = req.query.support === "open" ? { "supportRequest.status": "OPEN" } : {};
    const validDirectStatuses = [
      "AWAITING_BUYER_DETAILS",
      "DUE_FROM_ORGANISER",
      "MARKED_PAID",
      "CONFIRMED_BY_BUYER",
      "OVERDUE",
      "DISPUTED",
    ];
    if (req.query.status && validDirectStatuses.includes(String(req.query.status))) {
      filter.status = String(req.query.status);
    }
    if (literal) {
      const matchedUsers = await User.find({
        $or: [{ firstName: literal }, { surname: literal }, { email: literal }],
      })
        .select("_id")
        .limit(300)
        .lean();
      const userIds = matchedUsers.map((u) => u._id);
      const searchOr = [
        { resourceTitle: literal },
        { organiserReference: literal },
        { status: literal },
        ...(userIds.length ? [{ buyer: { $in: userIds } }, { organiser: { $in: userIds } }] : []),
      ];
      if (mongoose.isValidObjectId(String(req.query.search || "").trim())) {
        const oid = new mongoose.Types.ObjectId(String(req.query.search).trim());
        searchOr.push({ _id: oid }, { bookingId: oid }, { eventCenterId: oid });
      }
      filter.$or = searchOr;
    }
    const [refunds, total, metrics, overview] = await Promise.all([
      EventCenterRefund.find(filter).select("+managementCase")
        .populate("buyer", "firstName surname email").populate("organiser", "firstName surname email")
        .populate("eventCenterId", "venueName").sort({ dueAt: 1 }).skip((page - 1) * limit).limit(limit).lean(),
      EventCenterRefund.countDocuments(filter),
      EventCenterRefund.aggregate([{ $match: filter }, { $group: { _id: "$currency",
        confirmed: { $sum: { $cond: [{ $eq: ["$status", "CONFIRMED_BY_BUYER"] }, 1, 0] } },
        attention: { $sum: { $cond: [{ $in: ["$status", ["OVERDUE", "DISPUTED"]] }, 1, 0] } },
        volumeMinor: { $sum: { $ifNull: ["$confirmedMinor", { $cond: [{ $eq: ["$status", "CONFIRMED_BY_BUYER"] }, "$amountMinor", 0] }] } },
      } }]),
      getOverviewCounts(),
    ]);
    res.json({ success: true, data: { refunds: refunds.map(r => ({ ...r, eventCenter: r.eventCenterId, bookingType: "event-center-cancellation",
      paymentStatus: r.status, paymentReference: r.organiserReference || "DIRECT-" + r._id, totalAmount: r.amountMinor })),
      metrics: { refunded: metrics.reduce((n, r) => n + r.confirmed, 0), failed: metrics.reduce((n, r) => n + r.attention, 0),
        volume: metrics.length === 1 ? metrics[0].volumeMinor / 100 : null, currencies: metrics.map(r => ({ currency: r._id, volume: r.volumeMinor / 100 })), overview },
      pagination: { total, page, limit, pages: Math.ceil(total / limit) } } });
  } catch (err) {
    console.error("[ADMIN EVENT CENTER REFUNDS ERROR]", err);
    res.status(500).json({ message: "Could not load event center refunds." });
  }
};
const getRefundDetail = async (req, res) => {
  try {
    const refund = await loadDirectRefundForAdmin(req.params.id);
    if (!refund) return res.status(404).json({ message: "Refund not found." });
    res.json({ success: true, data: { refund: { ...refund.toObject(), eventCenter: refund.eventCenterId, bookingType: "event-center-cancellation", paymentStatus: refund.status, paymentReference: refund.organiserReference || "DIRECT-" + refund._id, totalAmount: refund.amountMinor } } });
  } catch { res.status(500).json({ message: "Could not load event center refund." }); }
};
const getRefundReceipt = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid refund ID." });
    }
    const refund = await EventCenterRefund.findById(req.params.id)
      .select("+receipt.publicId +installments.receipt.publicId bookingId eventCenterId")
      .lean();
    if (!refund) {
      let platformDoc = await EventCenterBooking.findById(req.params.id)
        .select("+paymentResolution.receipt.publicId")
        .lean();
      let platformTargetType = "EventCenterBooking";
      if (!platformDoc) {
        const VenueRescheduleCheckout = require("../../models/client/venueRescheduleCheckout.schema");
        platformDoc = await VenueRescheduleCheckout.findById(req.params.id)
          .select("+paymentResolution.receipt.publicId")
          .lean();
        platformTargetType = "VenueRescheduleCheckout";
      }
      if (!platformDoc) return res.status(404).json({ success: false, message: "Refund not found." });
      const platformReceipt = platformDoc.paymentResolution?.receipt;
      if (!platformReceipt?.publicId) {
        return res.status(404).json({ success: false, message: "No proof-of-payment receipt uploaded for this refund." });
      }
      const { getSignedReceiptUrl } = require("../../services/management/settlementReceipt.service");
      const url = getSignedReceiptUrl(platformReceipt);
      await recordAdminAction({
        req,
        action: "VENUE_REFUND_RECEIPT_VIEWED",
        targetType: platformTargetType,
        targetId: platformDoc._id,
        metadata: { settlementReference: platformDoc.paymentResolution?.settlementReference || null },
      });
      res.set("Cache-Control", "no-store");
      return res.json({ success: true, data: { url } });
    }
    const settlementId = typeof req.query?.settlementId === "string" ? req.query.settlementId.trim() : "";
    const receipt = settlementId
      ? refund.installments?.find((p) => p.id === settlementId)?.receipt
      : refund.receipt;
    if (!receipt?.publicId) {
      return res.status(404).json({ success: false, message: "No proof-of-payment receipt uploaded for this refund." });
    }
    const cloudinary = require("../../utils/cloudinary");
    const url = cloudinary.utils.private_download_url(receipt.publicId, receipt.format, {
      type: "authenticated",
      resource_type: "image",
      attachment: false,
      expires_at: Math.floor(Date.now() / 1000) + 300,
    });
    await recordAdminAction({
      req,
      action: "VENUE_REFUND_RECEIPT_VIEWED",
      targetType: "EventCenterRefund",
      targetId: refund._id,
      metadata: { settlementId: settlementId || null, bookingId: refund.bookingId },
    });
    res.set("Cache-Control", "no-store");
    return res.json({ success: true, data: { url } });
  } catch (err) {
    console.error("[ADMIN VENUE REFUND RECEIPT ERROR]", err);
    return res.status(500).json({ success: false, message: "Could not load refund receipt." });
  }
};
async function loadDirectRefundForAdmin(id) {
  if (!mongoose.isValidObjectId(id)) return null;
  return EventCenterRefund.findById(id).select("+managementCase")
    .populate("buyer", "firstName surname email phoneNumber")
    .populate("organiser", "firstName surname email")
    .populate("eventCenterId", "venueName createdBy")
    .populate("managementCase.assignedTo", "firstName surname email")
    .populate("managementCase.notes.author", "firstName surname email");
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
    await recordAdminAction({ req, action: "ASSIGN_EVENT_CENTER_REFUND_CASE", targetType: "EventCenterRefund", targetId: refund._id, previousValue, newValue: { assignedTo: assignee._id, status: "IN_REVIEW" } });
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
    await recordAdminAction({ req, action: "ADD_EVENT_CENTER_REFUND_CASE_NOTE", targetType: "EventCenterRefund", targetId: refund._id, metadata: { noteLength: body.length } });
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
    await recordAdminAction({ req, action: "RESOLVE_EVENT_CENTER_REFUND_CASE", targetType: "EventCenterRefund", targetId: refund._id, previousValue, newValue: { caseStatus: "RESOLVED", resolution } });
    return res.json({ success: true, data: refund });
  } catch (error) { console.error("[RESOLVE DIRECT REFUND CASE]", error); return res.status(500).json({ success: false, message: "Could not resolve refund case." }); }
};

const recoverDirectRefundCase = (req, res) =>
  require("../../services/refundRecovery.service").recoverUnpaidDirectRefund(
    req,
    res,
    "event-center",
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
