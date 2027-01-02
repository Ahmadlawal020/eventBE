const mongoose = require("mongoose");
const Booking = require("../../models/client/eventBooking.schema");
const VenueBooking = require("../../models/client/eventCenterBooking.schema");
const RescheduleCheckout = require("../../models/client/venueRescheduleCheckout.schema");
const Audit = require("../../models/management/adminAuditLog.schema");
const Refund = require("../../models/client/eventRefund.schema");
const VenueRefund = require("../../models/client/eventCenterRefund.schema");
const { queueNotices } = require("../../services/refundNotifications.service");
const { queueNotices: queueVenueNotices } = require("../../services/eventCenterRefundNotifications.service");
const { evaluatePaystackRefundEligibility } = require("../../services/payment/refundLimits");
const {
  readFinanceSettings,
  isAutoProviderSettlementEnabled,
} = require("../../services/financeSettings.service");
const { resolveBookingSettlementModel } = require("../../services/settlementRouting.service");
const {
  uploadManagementReceipt,
  getSignedReceiptUrl,
  destroyManagementReceipt,
} = require("../../services/management/settlementReceipt.service");

function allowed(req) {
  return (req.managementStaff?.roles || req.user?.roles || []).some((role) =>
    ["admin", "super_admin", "superadmin", "finance_admin", "finance_manager", "finance", "finance_ops"].includes(role),
  );
}
function allowedRead(req) {
  return (
    allowed(req) ||
    (req.managementStaff?.roles || req.user?.roles || []).some((role) =>
      ["compliance_auditor", "auditor"].includes(role),
    )
  );
}
function allowedTreasury(req) {
  return (req.managementStaff?.roles || req.user?.roles || []).some((role) =>
    ["admin", "super_admin", "superadmin", "finance_admin", "finance_manager", "finance"].includes(role),
  );
}
const fail = (message, status = 409) => Object.assign(Error(message), { status });

function resolveBuyerBankDetails(item) {
  if (item.paymentResolution?.refundBankDetails?.accountNumber) {
    return item.paymentResolution.refundBankDetails;
  }
  if (item.buyer?.bankDetails?.accountNumber) {
    return item.buyer.bankDetails;
  }
  return null;
}

async function list(req, res) {
  try {
    if (!allowedRead(req)) return res.status(403).json({ success: false, message: "Finance access required" });
    const page = Math.max(1, Math.min(100000, Number.parseInt(req.query.page) || 1));
    const eventFilter = {
      paymentResolutionRequired: true,
      "refund.state": {
        $nin: ["PENDING_APPROVAL", "QUEUED", "SUBMITTING", "PENDING", "PROCESSED"],
      },
    };
    const venueFilter = {
      $or: [
        { paymentResolutionRequired: true },
        { paymentStatus: "FAILED_REFUND" },
        { "refund.state": { $in: ["PENDING_APPROVAL", "QUEUED", "PENDING", "NEEDS_ATTENTION"] } },
      ],
    };
    const [
      eventItems,
      venueItems,
      rescheduleItems,
      eventTotal,
      venueTotal,
      rescheduleTotal,
      oldestEvent,
      oldestVenue,
      oldestReschedule,
    ] = await Promise.all([
      Booking.find(eventFilter)
        .sort({ createdAt: 1, _id: 1 })
        .limit(200)
        .populate("buyer", "firstName surname email phoneNumber bankDetails")
        .populate("eventId", "title status")
        .populate("paymentResolution.owner", "firstName surname email")
        .lean(),
      VenueBooking.find(venueFilter)
        .select("+checkoutSubaccount -qrPayload")
        .sort({ createdAt: 1, _id: 1 })
        .limit(200)
        .populate("buyer", "firstName surname email phoneNumber bankDetails")
        .populate("eventCenter", "venueName status")
        .populate("paymentResolution.owner", "firstName surname email")
        .lean(),
      RescheduleCheckout.find(venueFilter)
        .select("+checkoutSubaccount")
        .sort({ createdAt: 1, _id: 1 })
        .limit(200)
        .populate("buyer", "firstName surname email phoneNumber bankDetails")
        .populate("eventCenter", "venueName status")
        .populate("booking", "ticketNumber")
        .populate("paymentResolution.owner", "firstName surname email")
        .lean(),
      Booking.countDocuments(eventFilter),
      VenueBooking.countDocuments(venueFilter),
      RescheduleCheckout.countDocuments(venueFilter),
      Booking.findOne(eventFilter).sort({ createdAt: 1 }).select("createdAt").lean(),
      VenueBooking.findOne(venueFilter).sort({ createdAt: 1 }).select("createdAt").lean(),
      RescheduleCheckout.findOne(venueFilter).sort({ createdAt: 1 }).select("createdAt").lean(),
      readFinanceSettings(),
    ]);
    const normalizedVenueItems = venueItems.map((item) => {
      const { checkoutSubaccount, ...safeItem } = item;
      const currency = safeItem.totalPrice?.currency || "NGN";
      const totalPaidMinor = Math.round((safeItem.totalPrice?.amount || 0) * 100);
      const subtotalMinor = Math.round((safeItem.subtotalPrice?.amount || 0) * 100);
      const refundAmountMinor =
        safeItem.refund?.amountMinor !== undefined && safeItem.refund?.amountMinor !== null
          ? Number(safeItem.refund.amountMinor)
          : totalPaidMinor;
      const settlementModel = resolveBookingSettlementModel(item);
      return {
        ...safeItem,
        bookingType: "event-center",
        settlementModel,
        totalAmount: refundAmountMinor,
        paidAmount: totalPaidMinor,
        currency,
        refundBankDetails: resolveBuyerBankDetails(safeItem),
        hasReceipt: Boolean(safeItem.paymentResolution?.receipt?.uploadedAt),
        paystackEligibility: evaluatePaystackRefundEligibility({
          amountMinor: refundAmountMinor,
          currency,
          subtotalMinor,
          totalPaidMinor,
          settlementModel,
          checkoutSubaccount,
          refundMode: safeItem.cancellation?.refundMode,
          refundState: safeItem.refund?.state,
          providerId: safeItem.refund?.providerId,
          domain: "eventCenter",
        }),
      };
    });
    const normalizedRescheduleItems = rescheduleItems.map((item) => {
      const { checkoutSubaccount, ...safeItem } = item;
      const currency = safeItem.totalPrice?.currency || "NGN";
      const totalPaidMinor = Math.round((safeItem.totalPrice?.amount || 0) * 100);
      const refundAmountMinor = safeItem.refund?.amountMinor || totalPaidMinor;
      const settlementModel = resolveBookingSettlementModel(item);
      return {
        ...safeItem,
        bookingType: "event-center-reschedule",
        settlementModel,
        totalAmount: refundAmountMinor,
        paidAmount: totalPaidMinor,
        currency,
        ticketNumber: safeItem.booking?.ticketNumber || safeItem.paymentReference,
        refundBankDetails: resolveBuyerBankDetails(safeItem),
        hasReceipt: Boolean(safeItem.paymentResolution?.receipt?.uploadedAt),
        paystackEligibility: evaluatePaystackRefundEligibility({
          amountMinor: refundAmountMinor,
          currency,
          subtotalMinor: totalPaidMinor,
          totalPaidMinor,
          settlementModel,
          checkoutSubaccount,
          refundState: safeItem.refund?.state,
          providerId: safeItem.refund?.providerId,
          domain: "eventCenter",
        }),
      };
    });
    const normalizedEventItems = eventItems.map((item) => ({
      ...item,
      bookingType: "event",
      paidAmount: item.totalAmount,
      totalAmount: item.refund?.amountMinor > 0 ? item.refund.amountMinor : item.totalAmount,
      refundBankDetails: resolveBuyerBankDetails(item),
      hasReceipt: Boolean(item.paymentResolution?.receipt?.uploadedAt),
    }));
    const combined = [...normalizedEventItems, ...normalizedVenueItems, ...normalizedRescheduleItems].sort(
      (a, b) => new Date(a.createdAt) - new Date(b.createdAt) || String(a._id).localeCompare(String(b._id)),
    );
    const total = eventTotal + venueTotal + rescheduleTotal;
    const items = combined.slice((page - 1) * 20, page * 20);
    const oldestCandidates = [oldestEvent?.createdAt, oldestVenue?.createdAt, oldestReschedule?.createdAt]
      .filter(Boolean)
      .map((d) => new Date(d));
    const oldestAt = oldestCandidates.length ? new Date(Math.min(...oldestCandidates)).toISOString() : null;
    res.json({ success: true, data: { items, total, page, pages: Math.ceil(total / 20), oldestAt } });
  } catch {
    res.status(500).json({ success: false, message: "Could not load payment exceptions" });
  }
}

async function update(req, res) {
  let uploadedReceipt = null;
  try {
    if (!allowed(req)) return res.status(403).json({ success: false, message: "Finance access required" });
    if (!mongoose.isValidObjectId(req.params.id)) throw fail("Invalid booking", 400);
    const { action, settlementReference, notes, receiptBase64 } = req.body || {};
    if (!["CLAIM", "RECORD_REFUND", "RETRY_PROVIDER_REFUND"].includes(action))
      throw fail("Invalid recovery action", 400);
    if (
      action === "RECORD_REFUND" &&
      (typeof settlementReference !== "string" ||
        settlementReference.trim().length < 5 ||
        settlementReference.length > 200 ||
        typeof notes !== "string" ||
        notes.trim().length < 10 ||
        notes.length > 2000 ||
        req.body.confirmFullRefund !== true)
    ) {
      throw fail("Supply the external settlement reference, verification notes and full-refund confirmation.", 400);
    }

    if (action === "RECORD_REFUND" && receiptBase64) {
      uploadedReceipt = await uploadManagementReceipt(
        receiptBase64,
        `management-receipts/platform-refunds/${req.params.id}`,
      );
    }

    const result = await mongoose.connection.transaction(async (session) => {
      let booking = await Booking.findOne({ _id: req.params.id, paymentResolutionRequired: true }).session(session);
      let isVenue = false;
      let isReschedule = false;
      if (!booking) {
        booking = await VenueBooking.findOne({
          _id: req.params.id,
          $or: [
            { paymentResolutionRequired: true },
            { paymentStatus: "FAILED_REFUND" },
            { "refund.state": { $in: ["PENDING_APPROVAL", "QUEUED", "PENDING", "NEEDS_ATTENTION"] } },
          ],
        }).select("+checkoutSubaccount").session(session);
        isVenue = Boolean(booking);
      }
      if (!booking) {
        booking = await RescheduleCheckout.findOne({
          _id: req.params.id,
          $or: [
            { paymentResolutionRequired: true },
            { paymentStatus: "FAILED_REFUND" },
            { "refund.state": { $in: ["PENDING_APPROVAL", "QUEUED", "PENDING", "NEEDS_ATTENTION"] } },
          ],
        }).select("+checkoutSubaccount").session(session);
        isReschedule = Boolean(booking);
      }
      if (!booking) throw fail("This payment is no longer awaiting resolution");
      const before = booking.paymentResolution?.toObject?.() || booking.paymentResolution || {};
      const amountMinor =
        isVenue || isReschedule
          ? booking.refund?.amountMinor || Math.round((booking.totalPrice?.amount || 0) * 100)
          : booking.refund?.amountMinor > 0
            ? booking.refund.amountMinor
            : booking.totalAmount;
      const currency = isVenue || isReschedule ? booking.totalPrice?.currency || "NGN" : booking.currency;
      const targetType = isReschedule
        ? "VenueRescheduleCheckout"
        : isVenue
          ? "EventCenterBooking"
          : "EventBooking";

      if (action === "CLAIM") {
        if (before.owner && String(before.owner) !== req.user.id)
          throw fail("Another finance operator owns this case");
        booking.paymentResolution = { ...before, owner: req.user.id, claimedAt: new Date() };
      } else if (action === "RETRY_PROVIDER_REFUND") {
        const financeSettings = await readFinanceSettings();
        if (!isAutoProviderSettlementEnabled(financeSettings, "eventCenter")) {
          throw fail(
            "Automatic provider refunds are disabled. Transfer the refund manually and upload the receipt below.",
            409,
          );
        }
        if (!isVenue && !isReschedule) throw fail("Automatic provider refund retry is only available for venue bookings", 400);
        if (resolveBookingSettlementModel(booking) !== "ESCROW") {
          throw fail(
            "Only escrow venue bookings are eligible for automatic Paystack refunds. Settle split bookings manually.",
            409,
          );
        }
        if (String(before.owner) !== req.user.id) throw fail("Claim this case before retrying provider refund");
        if (booking.status !== "CANCELLED")
          throw fail("Only cancelled venue bookings can be queued for a provider refund");
        if (isVenue && (await VenueRefund.exists({ bookingId: booking._id }).session(session)))
          throw fail(
            "This booking has a direct organiser refund record. Resolve it in the venue refund workspace to avoid double refunds.",
          );
        booking.refund = {
          ...(booking.refund?.toObject?.() || booking.refund || {}),
          state: "QUEUED",
          requestedAt: booking.refund?.requestedAt || new Date(),
          amountMinor,
          leaseUntil: new Date(),
          leaseToken: undefined,
          lastError: "",
        };
        booking.paymentResolutionRequired = true;
        booking.paymentResolution = {
          ...before,
          notes: typeof notes === "string" && notes.trim() ? notes.trim() : before.notes,
        };
      } else {
        if (String(before.owner) !== req.user.id) throw fail("Claim this case before recording settlement");
        if (!["COMPLETED", "FAILED_REFUND"].includes(booking.paymentStatus) || booking.status !== "CANCELLED")
          throw fail("Only collected payments without an active booking can be settled here");
        if (!isVenue && !isReschedule && (await Refund.exists({ bookingId: booking._id }).session(session)))
          throw fail(
            "This booking has cancellation refunds. Resolve it in the cancellation refund workspace to avoid double refunds.",
          );
        if (isVenue && (await VenueRefund.exists({ bookingId: booking._id }).session(session)))
          throw fail(
            "This booking has a direct organiser refund record. Resolve it in the venue refund workspace to avoid double refunds.",
          );
        if (
          !isVenue &&
          !isReschedule &&
          ["PENDING_APPROVAL", "QUEUED", "SUBMITTING", "PENDING"].includes(booking.refund?.state)
        )
          throw fail(
            "This booking has an active Paystack escrow refund in progress. Manage it in Cancelled Event Batches.",
            409,
          );
        booking.paymentResolution = {
          ...before,
          resolvedAt: new Date(),
          resolvedBy: req.user.id,
          settlementReference: settlementReference.trim(),
          notes: notes.trim(),
          ...(uploadedReceipt ? { receipt: uploadedReceipt } : {}),
        };
        booking.paymentResolutionRequired = false;
        booking.paymentStatus = "REFUNDED";
        if (booking.refund?.state) {
          booking.refund.state = "PROCESSED";
          booking.refund.lastError = "";
        }
        const noticePayload = [
          {
            key: "payment-exception-refunded:" + booking._id,
            recipient: booking.buyer,
            type: "SYSTEM",
            title: uploadedReceipt
              ? "Refund sent & receipt uploaded"
              : "Payment refund recorded",
            message:
              `Our finance team refunded ${currency || "NGN"} ${(amountMinor / 100).toLocaleString()} for payment ${booking.paymentReference} (Ref: ${settlementReference.trim()}).` +
              (uploadedReceipt
                ? " Open Payment History in Munasaba to view your refund receipt."
                : " Contact support with this reference if the money has not arrived."),
            data:
              isVenue || isReschedule
                ? {
                    screen: "EventPayments",
                    category: "EVENT_CENTER",
                    ticketId: String(isReschedule ? booking.booking : booking._id),
                    bookingId: String(isReschedule ? booking.booking : booking._id),
                  }
                : { screen: "EventPayments", category: "EVENT", bookingId: String(booking._id) },
          },
        ];
        if (isVenue || isReschedule) await queueVenueNotices(noticePayload, session);
        else await queueNotices(noticePayload, session);
      }
      await booking.save({ session });
      if (action === "RECORD_REFUND") {
        await require("../../services/management/financialLedger.service")
          .recordClientRefundLedger({
            sourceType: targetType,
            sourceId: booking._id,
            reference: booking.paymentReference || "",
            amountMinor,
            currency,
            settlementMethod: "MANUAL",
            actorId: req.user.id,
            session,
          })
          .catch((err) => console.warn("[LEDGER MANUAL EXCEPTION REFUND]", err?.message || err));
      }
      await Audit.create(
        [
          {
            admin: req.user.id,
            action: "PAYMENT_EXCEPTION_" + action,
            targetType,
            targetId: booking._id,
            previousValue: before,
            newValue: {
              ...booking.paymentResolution?.toObject?.(),
              receipt: uploadedReceipt
                ? { format: uploadedReceipt.format, uploadedAt: uploadedReceipt.uploadedAt }
                : undefined,
            },
            metadata: {
              amountMinor,
              currency,
              externalSettlementOnly: action === "RECORD_REFUND",
              receiptUploaded: Boolean(uploadedReceipt),
            },
          },
        ],
        { session },
      );
      return {
        booking,
        isVenue,
        batchId: !isVenue && !isReschedule ? booking.refund?.batchId || null : null,
      };
    });
    if (req.body.action === "RECORD_REFUND" && result.batchId) {
      await require("../../services/eventEscrowRefund.service")
        .refreshBatchCounters(result.batchId)
        .catch(() => {});
    }
    if (
      req.body.action === "RETRY_PROVIDER_REFUND" &&
      result.isVenue &&
      isAutoProviderSettlementEnabled(await readFinanceSettings(), "eventCenter")
    ) {
      try {
        await require("../../services/venueRefund.service").processVenueRefund(result.booking._id);
      } catch (err) {
        console.error("[ADMIN RETRY VENUE REFUND]", err.message);
      }
    }
    res.json({ success: true, data: result.booking });
  } catch (error) {
    if (uploadedReceipt?.publicId) await destroyManagementReceipt(uploadedReceipt.publicId);
    res
      .status(error.status || error.statusCode || 500)
      .json({ success: false, message: error.status || error.statusCode ? error.message : "Could not update payment exception" });
  }
}

async function getExceptionReceiptAdmin(req, res) {
  try {
    if (!allowedRead(req)) return res.status(403).json({ success: false, message: "Finance access required" });
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid booking ID" });
    }
    const id = req.params.id;
    const record =
      (await Booking.findById(id).select("+paymentResolution.receipt.publicId").lean()) ||
      (await VenueBooking.findById(id).select("+paymentResolution.receipt.publicId").lean()) ||
      (await RescheduleCheckout.findById(id).select("+paymentResolution.receipt.publicId").lean());
    if (!record) {
      return res.status(404).json({ success: false, message: "Payment record not found" });
    }
    const receipt = record.paymentResolution?.receipt;
    if (!receipt?.publicId) {
      return res.status(404).json({ success: false, message: "No refund receipt uploaded for this payment." });
    }
    const url = getSignedReceiptUrl(receipt);
    res.set("Cache-Control", "no-store");
    return res.json({ success: true, data: { url, uploadedAt: receipt.uploadedAt } });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Could not load refund receipt" });
  }
}

module.exports = { list, update, getExceptionReceiptAdmin, allowed, allowedRead, allowedTreasury };
