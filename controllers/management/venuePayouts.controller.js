const mongoose = require("mongoose");
const Payout = require("../../models/client/venuePayout.schema");
const Booking = require("../../models/client/eventCenterBooking.schema");
const EventRefund = require("../../models/client/eventRefund.schema");
const EventCenterRefund = require("../../models/client/eventCenterRefund.schema");
const OperationalAlert = require("../../models/client/operationalAlert.schema");
const { recordAdminAction } = require("../../services/management/adminAudit.service");
const {
  uploadManagementReceipt,
  getSignedReceiptUrl,
  destroyManagementReceipt,
} = require("../../services/management/settlementReceipt.service");
const { dispatchNotification } = require("../../services/notification");
const { NOTIFICATION_TYPES } = require("../../constants/notificationTypes");
const paymentExceptions = require("./paymentExceptions.controller");
const {
  readFinanceSettings,
  isAutoProviderSettlementEnabled,
} = require("../../services/financeSettings.service");
const {
  initiateVenuePayoutTransfer,
  finalizeVenuePayoutTransfer,
  resendVenuePayoutTransferOtp,
  isVenueBookingEligibleForPayout,
} = require("../../services/venuePayout.service");

async function loadOrganiserOpenRefundDebt(organiserId) {
  if (!organiserId || !mongoose.isValidObjectId(organiserId)) {
    return {
      openCount: 0,
      overdueOrDisputedCount: 0,
      totalOwedMajor: 0,
      currency: "NGN",
      items: [],
    };
  }
  const orgObjId = new mongoose.Types.ObjectId(organiserId);
  const openFilter = {
    organiser: orgObjId,
    status: { $nin: ["CONFIRMED_BY_BUYER", "CANCELLED"] },
  };
  const [evRefunds, venueRefunds] = await Promise.all([
    EventRefund.find(openFilter)
      .select("_id eventId amountMinor currency status markedPaidAt dueAt")
      .populate("eventId", "title")
      .limit(25)
      .lean(),
    EventCenterRefund.find(openFilter)
      .select("_id eventCenterId amountMinor sentMinor currency status markedPaidAt dueAt")
      .populate("eventCenterId", "venueName")
      .limit(25)
      .lean(),
  ]);

  let totalOwedMinor = 0;
  let overdueOrDisputedCount = 0;
  const items = [];

  for (const r of evRefunds) {
    const sent = r.markedPaidAt ? r.amountMinor || 0 : 0;
    const unpaidMinor = Math.max(0, (r.amountMinor || 0) - sent);
    totalOwedMinor += unpaidMinor;
    if (["OVERDUE", "DISPUTED"].includes(r.status)) overdueOrDisputedCount += 1;
    items.push({
      id: String(r._id),
      kind: "EVENT_REFUND",
      title: r.eventId?.title || "Event cancellation refund",
      status: r.status,
      amountMajor: Number(((r.amountMinor || 0) / 100).toFixed(2)),
      unpaidMajor: Number((unpaidMinor / 100).toFixed(2)),
      currency: r.currency || "NGN",
      dueAt: r.dueAt || null,
    });
  }
  for (const r of venueRefunds) {
    const sent = r.sentMinor ?? (r.markedPaidAt ? r.amountMinor || 0 : 0);
    const unpaidMinor = Math.max(0, (r.amountMinor || 0) - sent);
    totalOwedMinor += unpaidMinor;
    if (["OVERDUE", "DISPUTED"].includes(r.status)) overdueOrDisputedCount += 1;
    items.push({
      id: String(r._id),
      kind: "VENUE_REFUND",
      title: r.eventCenterId?.venueName || "Venue cancellation refund",
      status: r.status,
      amountMajor: Number(((r.amountMinor || 0) / 100).toFixed(2)),
      unpaidMajor: Number((unpaidMinor / 100).toFixed(2)),
      currency: r.currency || "NGN",
      dueAt: r.dueAt || null,
    });
  }

  return {
    openCount: evRefunds.length + venueRefunds.length,
    overdueOrDisputedCount,
    totalOwedMajor: Number((totalOwedMinor / 100).toFixed(2)),
    currency: items[0]?.currency || "NGN",
    items: items.slice(0, 10),
  };
}

function serializeVenuePayout(p, includeFullAccount = false) {
  const acct = String(p.destination?.accountNumber || "");
  const maskedAccount = acct.length >= 4 ? `**** ${acct.slice(-4)}` : acct || "N/A";
  const hasReceipt = Boolean(p.receipt?.uploadedAt);
  const copy = { ...p };
  if (copy.receipt) {
    copy.receipt = hasReceipt
      ? { format: copy.receipt.format, uploadedAt: copy.receipt.uploadedAt }
      : undefined;
  }
  return {
    ...copy,
    providerTransferCode: p.providerTransferCode || null,
    hasReceipt,
    destination: p.destination
      ? {
          bankName: p.destination.bankName || p.destination.bankCode || "Bank Account",
          bankCode: p.destination.bankCode || "",
          accountName: p.destination.accountName || "",
          accountNumberMasked: maskedAccount,
          ...(includeFullAccount ? { accountNumber: acct } : {}),
        }
      : undefined,
  };
}

async function listVenuePayouts(req, res) {
  try {
    const includeFull = paymentExceptions.allowed(req);
    const payouts = await Payout.find()
      .select("+destination")
      .sort({ createdAt: -1 })
      .limit(200)
      .populate("organiser", "firstName surname email phoneNumber")
      .populate("settledBy", "firstName surname email")
      .populate({
        path: "booking",
        select:
          "ticketNumber totalPrice subtotalPrice platformFeeAmount status paymentStatus eventCenter createdAt",
        populate: { path: "eventCenter", select: "venueName" },
      })
      .lean();
    return res.json({
      success: true,
      data: payouts.map((p) => serializeVenuePayout(p, includeFull)),
    });
  } catch {
    return res.status(500).json({ success: false, message: "Could not load venue payouts" });
  }
}

async function getVenuePayoutDetail(req, res) {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid payout ID" });
    }
    const includeFull = paymentExceptions.allowed(req);
    const payout = await Payout.findById(req.params.id)
      .select("+destination")
      .populate("organiser", "firstName surname email phoneNumber")
      .populate("settledBy", "firstName surname email")
      .populate({
        path: "booking",
        select:
          "ticketNumber totalPrice subtotalPrice platformFeeAmount status paymentStatus eventCenter createdAt",
        populate: { path: "eventCenter", select: "venueName" },
      })
      .lean();
    if (!payout) {
      return res.status(404).json({ success: false, message: "Payout not found" });
    }
    const organiserId = payout.organiser?._id || payout.organiser;
    const [organiserRefundDebt, financeSettings] = await Promise.all([
      loadOrganiserOpenRefundDebt(organiserId),
      readFinanceSettings(),
    ]);
    return res.json({
      success: true,
      data: {
        ...serializeVenuePayout(payout, includeFull),
        organiserRefundDebt,
        treasuryPolicy: {
          refundDebtPolicy:
            financeSettings?.eventCenterPayouts?.refundDebtPolicy ||
            "REQUIRE_OVERRIDE",
          requireManualSettlementReceipt:
            financeSettings?.eventCenterPayouts
              ?.requireManualSettlementReceipt !== false,
        },
      },
    });
  } catch {
    return res.status(500).json({ success: false, message: "Could not load venue payout" });
  }
}

async function updateVenuePayout(req, res) {
  let uploadedReceipt = null;
  try {
    if (!paymentExceptions.allowed(req)) {
      return res.status(403).json({ success: false, message: "Finance access required" });
    }
    const { id } = req.params;
    const { action, settlementReference, notes, receiptBase64 } = req.body || {};
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid payout ID" });
    }
    if (
      ![
        "RETRY",
        "MARK_SETTLED",
        "FREEZE",
        "UNFREEZE",
        "CANCEL",
        "INITIATE_TRANSFER",
        "FINALIZE_TRANSFER",
        "RESEND_OTP",
      ].includes(action)
    ) {
      return res.status(400).json({ success: false, message: "Invalid payout action" });
    }
    if (
      ([
        "MARK_SETTLED",
        "RETRY",
        "CANCEL",
        "INITIATE_TRANSFER",
        "FINALIZE_TRANSFER",
        "RESEND_OTP",
      ].includes(action) ||
        req.body?.acknowledgeRefundDebt === true) &&
      !paymentExceptions.allowedTreasury(req)
    ) {
      return res.status(403).json({
        success: false,
        message: "Finance manager access required to settle, retry, cancel payouts, or override refund debt locks.",
      });
    }
    const staffActor = req.managementStaff?._id || req.user.id;
    const payout = await Payout.findById(id).select("+receipt.publicId");
    if (!payout) {
      return res.status(404).json({ success: false, message: "Payout not found" });
    }
    const previousValue = {
      status: payout.status,
      lastError: payout.lastError,
      providerStatus: payout.providerStatus,
    };

    const financeSettings = await readFinanceSettings();
    const refundDebtPolicy =
      financeSettings?.eventCenterPayouts?.refundDebtPolicy ||
      "REQUIRE_OVERRIDE";
    const requireReceipt =
      financeSettings?.eventCenterPayouts?.requireManualSettlementReceipt !==
      false;

    let extraResponse = {};
    if (action === "INITIATE_TRANSFER") {
      if (refundDebtPolicy !== "ALLOW") {
        const refundDebt = await loadOrganiserOpenRefundDebt(payout.organiser);
        const hasOpenDebt =
          refundDebt.totalOwedMajor > 0 || refundDebt.overdueOrDisputedCount > 0;
        if (hasOpenDebt && refundDebtPolicy === "BLOCK") {
          return res.status(409).json({
            success: false,
            code: "ORGANISER_HAS_UNPAID_REFUNDS",
            message:
              "Treasury policy blocks payout settlement while unpaid or disputed customer refunds remain open for this organiser.",
            data: { organiserRefundDebt: refundDebt, blockedByPolicy: true },
          });
        }
        if (hasOpenDebt && req.body?.acknowledgeRefundDebt !== true) {
          return res.status(409).json({
            success: false,
            code: "ORGANISER_HAS_UNPAID_REFUNDS",
            message:
              "This organiser currently owes unpaid or disputed cancellation refunds to customers. Confirm override before transferring.",
            data: { organiserRefundDebt: refundDebt },
          });
        }
      }
      const transferResult = await initiateVenuePayoutTransfer(id, {
        actorId: staffActor,
        notes,
      });
      extraResponse = {
        requiresOtp: transferResult.requiresOtp,
        transferCode: transferResult.transferCode,
      };
      if (transferResult.payout?.status === "SUCCESS") {
        dispatchNotification({
          recipient: payout.organiser,
          type: NOTIFICATION_TYPES.SYSTEM,
          title: "Venue payout transferred",
          message: `Munasaba transferred ${payout.currency} ${(transferResult.payout.amountMinor / 100).toLocaleString()} to your bank account via Paystack (Ref: ${transferResult.payout.settlementReference}).`,
          referenceId: payout._id,
          referenceType: "VenuePayout",
          data: {
            screen: "Wallet",
            mode: "organiser_revenue",
            payoutId: String(payout._id),
          },
        }).catch((err) => console.error("[VENUE PAYOUT NOTIFY]", err?.message || err));
      }
    } else if (action === "FINALIZE_TRANSFER") {
      const finalizeResult = await finalizeVenuePayoutTransfer(id, {
        otp: req.body?.otp,
        actorId: staffActor,
      });
      if (finalizeResult.payout?.status === "SUCCESS") {
        dispatchNotification({
          recipient: payout.organiser,
          type: NOTIFICATION_TYPES.SYSTEM,
          title: "Venue payout transferred",
          message: `Munasaba transferred ${payout.currency} ${(finalizeResult.payout.amountMinor / 100).toLocaleString()} to your bank account via Paystack (Ref: ${finalizeResult.payout.settlementReference}).`,
          referenceId: payout._id,
          referenceType: "VenuePayout",
          data: {
            screen: "Wallet",
            mode: "organiser_revenue",
            payoutId: String(payout._id),
          },
        }).catch((err) => console.error("[VENUE PAYOUT NOTIFY]", err?.message || err));
      }
    } else if (action === "RESEND_OTP") {
      const resendResult = await resendVenuePayoutTransferOtp(id);
      return res.json({ success: true, data: resendResult });
    } else if (action === "RETRY") {
      if (!isAutoProviderSettlementEnabled(financeSettings, "eventCenter")) {
        return res.status(409).json({
          success: false,
          message: "Automatic provider transfers are disabled. Settle this payout manually and upload the transfer receipt.",
        });
      }
      if (!["READY", "FAILED", "NEEDS_ATTENTION"].includes(payout.status)) {
        return res
          .status(409)
          .json({ success: false, message: `Cannot retry a payout in ${payout.status} status` });
      }
      const booking = await Booking.findById(payout.booking).lean();
      if (!isVenueBookingEligibleForPayout(booking, payout)) {
        return res
          .status(409)
          .json({ success: false, message: "Associated booking is not eligible for payout" });
      }
      payout.status = "READY";
      payout.lastError = "";
      payout.leaseUntil = new Date(0);
      payout.leaseToken = undefined;
      if (["FAILED", "NEEDS_ATTENTION"].includes(previousValue.status)) {
        payout.attemptHistory = payout.attemptHistory || [];
        payout.attemptHistory.push({
          reference: payout.reference,
          status: previousValue.status,
          providerStatus: previousValue.providerStatus,
          lastError: previousValue.lastError,
          recordedAt: new Date(),
          actor: req.managementStaff?._id || req.user.id,
        });
        payout.reference = `venue-${payout.booking}-r${Date.now().toString(36)}`;
      }
      await payout.save();
      try {
        const { processVenuePayout } = require("../../services/venuePayout.service");
        await processVenuePayout(payout._id);
      } catch (err) {
        console.error("[ADMIN RETRY VENUE PAYOUT]", err.message);
      }
    } else if (action === "MARK_SETTLED") {
      if (typeof settlementReference !== "string" || settlementReference.trim().length < 4) {
        return res
          .status(400)
          .json({ success: false, message: "Provide a valid external settlement reference" });
      }
      if (["CANCELLED", "FROZEN"].includes(payout.status)) {
        return res
          .status(409)
          .json({ success: false, message: `${payout.status} payouts cannot be marked settled` });
      }
      if (requireReceipt && !receiptBase64 && !payout.receipt?.publicId) {
        return res.status(400).json({
          success: false,
          message: "Upload the bank transfer receipt image so the organiser has proof of settlement.",
        });
      }
      if (refundDebtPolicy !== "ALLOW") {
        const refundDebt = await loadOrganiserOpenRefundDebt(payout.organiser);
        const hasOpenDebt =
          refundDebt.totalOwedMajor > 0 || refundDebt.overdueOrDisputedCount > 0;
        if (hasOpenDebt && refundDebtPolicy === "BLOCK") {
          return res.status(409).json({
            success: false,
            code: "ORGANISER_HAS_UNPAID_REFUNDS",
            message:
              "Treasury policy blocks payout settlement while unpaid or disputed customer refunds remain open for this organiser.",
            data: { organiserRefundDebt: refundDebt, blockedByPolicy: true },
          });
        }
        if (hasOpenDebt && req.body?.acknowledgeRefundDebt !== true) {
          return res.status(409).json({
            success: false,
            code: "ORGANISER_HAS_UNPAID_REFUNDS",
            message:
              "This organiser currently owes unpaid or disputed cancellation refunds to customers. Review their open refund obligations or confirm override before settling this payout.",
            data: { organiserRefundDebt: refundDebt },
          });
        }
      }
      if (receiptBase64) {
        uploadedReceipt = await uploadManagementReceipt(
          receiptBase64,
          `management-receipts/venue-payouts/${payout._id}`,
        );
        payout.receipt = uploadedReceipt;
      }
      const staffActor = req.managementStaff?._id || req.user.id;
      payout.status = "SUCCESS";
      payout.settlementReference = settlementReference.trim();
      payout.notes = typeof notes === "string" ? notes.trim().slice(0, 2000) : payout.notes;
      payout.settledAt = new Date();
      payout.settledBy = staffActor;
      payout.providerStatus = `manual:${settlementReference.trim()}`;
      payout.lastError = "";
      await payout.save();
      await require("../../services/management/financialLedger.service")
        .recordOrganiserPayoutLedger({ payout, kind: "venue", settlementMethod: "MANUAL", actorId: staffActor })
        .catch((err) => console.warn("[LEDGER VENUE MANUAL PAYOUT]", err?.message || err));

      dispatchNotification({
        recipient: payout.organiser,
        type: NOTIFICATION_TYPES.SYSTEM,
        title: "Venue payout settled & receipt uploaded",
        message: `Munasaba transferred ${payout.currency} ${(payout.amountMinor / 100).toLocaleString()} to your bank account (Ref: ${payout.settlementReference}). Open Wallet -> Payouts to view your receipt.`,
        referenceId: payout._id,
        referenceType: "VenuePayout",
        data: {
          screen: "Wallet",
          mode: "organiser_revenue",
          payoutId: String(payout._id),
        },
      }).catch((err) => console.error("[VENUE PAYOUT NOTIFY]", err?.message || err));
    } else if (action === "FREEZE") {
      const cleanReason = typeof (req.body?.reason || notes) === "string" ? (req.body?.reason || notes).trim() : "";
      if (!cleanReason) {
        return res.status(400).json({ success: false, message: "A reason is required to freeze a payout" });
      }
      if (!["HOLDING", "READY", "FAILED", "NEEDS_ATTENTION"].includes(payout.status)) {
        return res.status(409).json({ success: false, message: `Cannot freeze a payout in ${payout.status} status` });
      }
      payout.status = "FROZEN";
      payout.frozenAt = new Date();
      payout.frozenBy = req.managementStaff?._id || req.user.id;
      payout.freezeReason = cleanReason.slice(0, 1000);
      await payout.save();
    } else if (action === "UNFREEZE") {
      if (payout.status !== "FROZEN") {
        return res.status(409).json({ success: false, message: "Only frozen payouts can be unfrozen" });
      }
      const now = new Date();
      const eligible =
        (payout.releaseEligibleAt && new Date(payout.releaseEligibleAt) <= now) ||
        (!payout.checkedInAt && payout.fallbackReleaseAt && new Date(payout.fallbackReleaseAt) <= now) ||
        (!payout.releaseEligibleAt && !payout.fallbackReleaseAt);
      payout.attemptHistory = payout.attemptHistory || [];
      payout.attemptHistory.push({
        reference: payout.reference,
        status: "FROZEN",
        providerStatus: payout.providerStatus,
        lastError: typeof (req.body?.reason || notes) === "string" && (req.body?.reason || notes).trim()
          ? `Unfrozen: ${(req.body?.reason || notes).trim()}`
          : "Unfrozen by finance administrator",
        recordedAt: now,
        actor: req.managementStaff?._id || req.user.id,
      });
      payout.status = eligible ? "READY" : "HOLDING";
      payout.frozenAt = undefined;
      payout.frozenBy = undefined;
      payout.freezeReason = undefined;
      await payout.save();
    } else if (action === "CANCEL") {
      if (payout.status === "SUCCESS") {
        return res
          .status(409)
          .json({ success: false, message: "Settled payouts cannot be cancelled" });
      }
      if (["PREPARING", "SUBMITTING", "PENDING"].includes(payout.status)) {
        return res.status(409).json({
          success: false,
          message: "Cannot cancel a payout currently in flight with the provider",
        });
      }
      payout.status = "CANCELLED";
      payout.lastError =
        typeof notes === "string" && notes.trim()
          ? notes.trim()
          : "Cancelled by finance administrator";
      await payout.save();
    }

    const updated = await Payout.findById(id)
      .select("+destination")
      .populate("organiser", "firstName surname email phoneNumber")
      .populate("settledBy", "firstName surname email")
      .populate({
        path: "booking",
        select:
          "ticketNumber totalPrice subtotalPrice platformFeeAmount status paymentStatus eventCenter createdAt",
        populate: { path: "eventCenter", select: "venueName" },
      })
      .lean();
    await recordAdminAction({
      req,
      action: `VENUE_PAYOUT_${action}`,
      targetType: "VenuePayout",
      targetId: payout._id,
      previousValue,
      newValue: {
        status: updated.status,
        lastError: updated.lastError,
        providerStatus: updated.providerStatus,
        settlementReference: updated.settlementReference,
        receiptUploadedAt: updated.receipt?.uploadedAt,
      },
      metadata: {
        bookingId: payout.booking,
        amountMinor: payout.amountMinor,
        currency: payout.currency,
        settlementReference,
        notes,
        acknowledgedRefundDebt: Boolean(req.body?.acknowledgeRefundDebt),
      },
    });
    return res.json({
      success: true,
      data: { ...serializeVenuePayout(updated, true), ...extraResponse },
    });
  } catch (error) {
    if (uploadedReceipt?.publicId) await destroyManagementReceipt(uploadedReceipt.publicId);
    console.error("[ADMIN UPDATE VENUE PAYOUT]", error);
    return res.status(error.statusCode || error.status || 500).json({
      success: false,
      message: error.message || "Could not update venue payout",
    });
  }
}

async function getVenuePayoutReceiptAdmin(req, res) {
  try {
    if (!paymentExceptions.allowedRead(req)) {
      return res.status(403).json({ success: false, message: "Finance access required" });
    }
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid payout ID" });
    }
    const payout = await Payout.findById(req.params.id).select("+receipt.publicId").lean();
    if (!payout) {
      return res.status(404).json({ success: false, message: "Payout not found" });
    }
    if (!payout.receipt?.publicId) {
      return res.status(404).json({ success: false, message: "No settlement receipt uploaded for this payout." });
    }
    const url = getSignedReceiptUrl(payout.receipt);
    await recordAdminAction({
      req,
      action: "VENUE_PAYOUT_RECEIPT_VIEWED",
      targetType: "VenuePayout",
      targetId: payout._id,
    });
    res.set("Cache-Control", "no-store");
    return res.json({ success: true, data: { url, uploadedAt: payout.receipt.uploadedAt } });
  } catch (error) {
    console.error("[ADMIN VENUE PAYOUT RECEIPT]", error);
    return res.status(500).json({ success: false, message: "Could not load payout receipt" });
  }
}

async function getPaymentOperationsHealth(req, res) {
  if (!paymentExceptions.allowedRead(req)) {
    return res.status(403).json({ success: false, message: "Finance access required" });
  }
  try {
    const { getEventOperations } = require("../../services/eventOperations.service");
    return res.json({ success: true, data: await getEventOperations() });
  } catch {
    return res.status(503).json({ success: false, message: "Could not load event worker health" });
  }
}

async function listOperationalAlerts(_req, res) {
  try {
    const [items, pendingCount] = await Promise.all([
      OperationalAlert.find()
        .select("-lockToken")
        .sort({ createdAt: -1 })
        .limit(25)
        .lean(),
      OperationalAlert.countDocuments({ deliveredAt: null }),
    ]);
    return res.json({
      success: true,
      data: {
        configured: Boolean(process.env.EVENT_ALERT_WEBHOOK_URL),
        pendingCount,
        items,
      },
    });
  } catch (error) {
    console.error("[ADMIN GET OPERATIONAL ALERTS]", error);
    return res.status(500).json({ success: false, message: "Could not load operational alerts" });
  }
}

async function sendCanaryAlert(req, res) {
  try {
    const { deliverEventAlerts } = require("../../services/eventAlertDelivery.service");
    const result = await deliverEventAlerts({ canary: true, force: true });
    await recordAdminAction({
      req,
      action: "OPERATIONAL_ALERT_CANARY_SENT",
      targetType: "OperationalAlert",
      metadata: result,
    });
    return res.json({ success: true, data: result });
  } catch (error) {
    return res.status(400).json({
      success: false,
      message: error.message || "Could not send canary alert",
    });
  }
}

module.exports = {
  listVenuePayouts,
  getVenuePayoutDetail,
  updateVenuePayout,
  getVenuePayoutReceiptAdmin,
  getPaymentOperationsHealth,
  listOperationalAlerts,
  sendCanaryAlert,
};
