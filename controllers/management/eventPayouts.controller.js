const mongoose = require("mongoose");
const EventPayout = require("../../models/client/eventPayout.schema");
const Event = require("../../models/client/event.schema");
const EventBooking = require("../../models/client/eventBooking.schema");
const UserEventTicket = require("../../models/client/userEventTicket.schema");
const EventRefundBatch = require("../../models/client/eventRefundBatch.schema");
const User = require("../../models/client/user.schema");
const EventRefund = require("../../models/client/eventRefund.schema");
const EventCenterRefund = require("../../models/client/eventCenterRefund.schema");
const { getPaymentGateway } = require("../../services/payment");
const {
  computeRetainedCancelledEventEscrow,
  readEventReleaseDelayHours,
  syncHoldingEventPayouts,
  setEventPayoutReleaseDelay,
  freezeEventPayout,
  unfreezeEventPayout,
  processEventPayout,
  initiateEventPayoutTransfer,
  finalizeEventPayoutTransfer,
  resendEventPayoutTransferOtp,
} = require("../../services/eventPayout.service");
const { recordAdminAction } = require("../../services/management/adminAudit.service");
const {
  computePaystackSettlementSummary,
} = require("../../services/management/paystackSettlementSummary.service");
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

async function loadOrganiserOpenRefundDebt(organiserId) {
  if (!organiserId || !mongoose.isValidObjectId(organiserId)) {
    return { openCount: 0, overdueOrDisputedCount: 0, totalOwedMajor: 0, currency: "NGN" };
  }
  const openFilter = {
    organiser: new mongoose.Types.ObjectId(organiserId),
    status: { $nin: ["CONFIRMED_BY_BUYER", "CANCELLED"] },
  };
  const [evRefunds, venueRefunds] = await Promise.all([
    EventRefund.find(openFilter).select("amountMinor currency status markedPaidAt").lean(),
    EventCenterRefund.find(openFilter).select("amountMinor sentMinor currency status markedPaidAt").lean(),
  ]);
  let totalOwedMinor = 0;
  let overdueOrDisputedCount = 0;
  for (const r of evRefunds) {
    const sent = r.markedPaidAt ? r.amountMinor || 0 : 0;
    totalOwedMinor += Math.max(0, (r.amountMinor || 0) - sent);
    if (["OVERDUE", "DISPUTED"].includes(r.status)) overdueOrDisputedCount += 1;
  }
  for (const r of venueRefunds) {
    const sent = r.sentMinor ?? (r.markedPaidAt ? r.amountMinor || 0 : 0);
    totalOwedMinor += Math.max(0, (r.amountMinor || 0) - sent);
    if (["OVERDUE", "DISPUTED"].includes(r.status)) overdueOrDisputedCount += 1;
  }
  return {
    openCount: evRefunds.length + venueRefunds.length,
    overdueOrDisputedCount,
    totalOwedMajor: Number((totalOwedMinor / 100).toFixed(2)),
    currency: evRefunds[0]?.currency || venueRefunds[0]?.currency || "NGN",
  };
}

function serializeEventPayout(p, includeFullAccount = false) {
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
    releaseDelayHoursOverride: p.releaseDelayHoursOverride ?? null,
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

async function getPaystackBalance(_req, res) {
  try {
    const balances = await getPaymentGateway().getBalance();
    return res.json({ success: true, data: balances });
  } catch (error) {
    console.error("[ADMIN GET PAYSTACK BALANCE]", error.message);
    return res.status(502).json({
      success: false,
      message: "Could not fetch Paystack balance.",
    });
  }
}

async function getPaystackSettlementSummary(_req, res) {
  try {
    const summary = await computePaystackSettlementSummary();
    return res.json({ success: true, data: summary });
  } catch (error) {
    console.error("[ADMIN GET PAYSTACK SETTLEMENT SUMMARY]", error.message);
    return res.status(502).json({
      success: false,
      message: "Could not fetch Paystack settlement summary.",
    });
  }
}

async function syncEventPayoutsAdmin(_req, res) {
  try {
    const result = await syncHoldingEventPayouts();
    return res.json({ success: true, data: result });
  } catch (error) {
    console.error("[ADMIN SYNC EVENT PAYOUTS]", error);
    return res.status(500).json({
      success: false,
      message: "Could not sync event escrow payouts.",
    });
  }
}

async function listEventPayouts(req, res) {
  try {
    const includeFull = paymentExceptions.allowed(req);
    const { status, eventId, search, page = 1, limit = 20 } = req.query;
    const filter = {};
    if (status && status !== "all") {
      filter.status = String(status).toUpperCase();
    }
    if (eventId && mongoose.isValidObjectId(eventId)) {
      filter.event = eventId;
    }
    if (search && typeof search === "string" && search.trim()) {
      const escaped = search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const regex = new RegExp(escaped, "i");
      const [matchingEvents, matchingUsers] = await Promise.all([
        Event.find({ title: regex }).select("_id").limit(200).lean(),
        User.find({
          $or: [{ firstName: regex }, { surname: regex }, { email: regex }],
        })
          .select("_id")
          .limit(200)
          .lean(),
      ]);
      const orClause = [
        { reference: regex },
        ...(matchingEvents.length ? [{ event: { $in: matchingEvents.map((e) => e._id) } }] : []),
        ...(matchingUsers.length ? [{ organiser: { $in: matchingUsers.map((u) => u._id) } }] : []),
      ];
      if (filter.event) {
        const eventFilter = { event: filter.event };
        delete filter.event;
        filter.$and = [eventFilter, { $or: orClause }];
      } else {
        filter.$or = orClause;
      }
    }

    const pageNumber = Math.max(1, Number.parseInt(page, 10) || 1);
    const limitNumber = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 20));
    const skip = (pageNumber - 1) * limitNumber;

    const [payouts, total, grouped, escrowReleaseDelayHours] =
      await Promise.all([
        EventPayout.find(filter)
          .select("+destination")
          .populate("event", "title status schedule occurrence lifecycle")
          .populate("organiser", "firstName surname email phoneNumber")
          .populate("settledBy", "firstName surname email")
          .sort({ releaseEligibleAt: 1, updatedAt: -1 })
          .skip(skip)
          .limit(limitNumber)
          .lean(),
        EventPayout.countDocuments(filter),
        EventPayout.aggregate([
          { $group: { _id: "$status", count: { $sum: 1 } } },
        ]),
        readEventReleaseDelayHours(),
      ]);

    const counts = Object.fromEntries(grouped.map((g) => [g._id, g.count]));
    return res.json({
      success: true,
      data: {
        payouts: payouts.map((p) => serializeEventPayout(p, includeFull)),
        escrowReleaseDelayHours,
        summary: {
          holding: counts.HOLDING || 0,
          ready: counts.READY || 0,
          frozen: counts.FROZEN || 0,
          settled: counts.SUCCESS || 0,
          cancelled: counts.CANCELLED || 0,
          needsAttention: (counts.NEEDS_ATTENTION || 0) + (counts.FAILED || 0),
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
    console.error("[ADMIN LIST EVENT PAYOUTS]", error);
    return res.status(500).json({
      success: false,
      message: "Could not fetch event payouts.",
    });
  }
}

async function getEventPayoutDetail(req, res) {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid event payout ID." });
    }
    const payout = await EventPayout.findById(id)
      .select("+destination")
      .populate("event", "title status schedule occurrence lifecycle")
      .populate("organiser", "firstName surname email phoneNumber")
      .populate("settledBy", "firstName surname email")
      .lean();
    if (!payout) {
      return res.status(404).json({ success: false, message: "Event payout not found." });
    }
    const bookingIds = Array.isArray(payout.bookingIds) ? payout.bookingIds : [];
    const [
      organiserRefundDebt,
      rawBookings,
      bookingTickets,
      relatedRefundBatch,
      defaultReleaseDelayHours,
      financeSettings,
    ] = await Promise.all([
      loadOrganiserOpenRefundDebt(payout.organiser?._id || payout.organiser),
      bookingIds.length
        ? EventBooking.find({ _id: { $in: bookingIds } })
            .select(
              "paymentReference buyer guestDetails totalAmount platformFeeAmount organiserPayoutAmount currency status paymentStatus refund items createdAt",
            )
            .populate("buyer", "firstName surname email")
            .sort({ createdAt: 1 })
            .lean()
        : [],
      bookingIds.length
        ? UserEventTicket.find({
            bookingId: { $in: bookingIds },
            occurrence: payout.occurrence || 0,
          })
            .select("bookingId status refundHold ticketName ticketNumber")
            .lean()
        : [],
      EventRefundBatch.findOne({
        eventId: payout.event?._id || payout.event,
        occurrence: payout.occurrence || 0,
        currency: payout.currency || "NGN",
      })
        .select(
          "_id status currency totalBookings totalTickets totalRefundMinor processedCount needsAttentionCount createdAt triggeredAt completedAt",
        )
        .lean(),
      readEventReleaseDelayHours(),
      readFinanceSettings(),
    ]);

    const countsByBooking = new Map();
    for (const t of bookingTickets || []) {
      const key = String(t.bookingId);
      const entry = countsByBooking.get(key) || {
        total: 0,
        redeemed: 0,
        unredeemed: 0,
        cancelled: 0,
      };
      entry.total += 1;
      if (t.status === "REDEEMED") entry.redeemed += 1;
      else if (t.status === "UNREDEEMED") entry.unredeemed += 1;
      else if (t.status === "CANCELLED") entry.cancelled += 1;
      countsByBooking.set(key, entry);
    }

    const includedBookings = (rawBookings || []).map((b) => ({
      ...b,
      ticketCounts: countsByBooking.get(String(b._id)) || {
        total: 0,
        redeemed: 0,
        unredeemed: 0,
        cancelled: 0,
      },
    }));

    return res.json({
      success: true,
      data: {
        ...serializeEventPayout(payout, paymentExceptions.allowed(req)),
        defaultReleaseDelayHours,
        organiserRefundDebt,
        includedBookings,
        relatedRefundBatch: relatedRefundBatch || null,
        treasuryPolicy: {
          refundDebtPolicy:
            financeSettings?.eventPayouts?.refundDebtPolicy ||
            "REQUIRE_OVERRIDE",
          requireManualSettlementReceipt:
            financeSettings?.eventPayouts?.requireManualSettlementReceipt !==
            false,
        },
      },
    });
  } catch (error) {
    console.error("[ADMIN GET EVENT PAYOUT DETAIL]", error);
    return res.status(500).json({
      success: false,
      message: "Could not fetch event payout details.",
    });
  }
}

async function getEventPayoutReceiptAdmin(req, res) {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid event payout ID." });
    }
    const payout = await EventPayout.findById(id).select("+receipt.publicId").lean();
    if (!payout?.receipt?.publicId) {
      return res.status(404).json({ success: false, message: "No receipt uploaded for this payout." });
    }
    const url = getSignedReceiptUrl(payout.receipt);
    res.set("Cache-Control", "no-store");
    return res.json({
      success: true,
      data: { url, format: payout.receipt.format, uploadedAt: payout.receipt.uploadedAt },
    });
  } catch (error) {
    console.error("[ADMIN GET EVENT PAYOUT RECEIPT]", error);
    return res.status(500).json({ success: false, message: "Could not load payout receipt." });
  }
}

async function updateEventPayout(req, res) {
  let uploadedReceipt = null;
  try {
    if (!paymentExceptions.allowed(req)) {
      return res.status(403).json({ success: false, message: "Finance access required." });
    }
    const { id } = req.params;
    const { action, settlementReference, notes, reason, receiptBase64, otp } = req.body || {};
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid event payout ID." });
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
        "SET_RELEASE_DELAY",
      ].includes(action)
    ) {
      return res.status(400).json({ success: false, message: "Invalid event payout action." });
    }
    if (
      ([
        "MARK_SETTLED",
        "RETRY",
        "CANCEL",
        "INITIATE_TRANSFER",
        "FINALIZE_TRANSFER",
        "RESEND_OTP",
        "SET_RELEASE_DELAY",
      ].includes(action) ||
        req.body?.acknowledgeRefundDebt === true) &&
      !paymentExceptions.allowedTreasury(req)
    ) {
      return res.status(403).json({
        success: false,
        message: "Finance manager access required to settle, retry, cancel payouts, adjust release timers, or override refund debt locks.",
      });
    }

    const staffActor = req.managementStaff?._id || req.user.id;
    const payout = await EventPayout.findById(id).select("+receipt.publicId");
    if (!payout) {
      return res.status(404).json({ success: false, message: "Event payout not found." });
    }
    const previousValue = {
      status: payout.status,
      lastError: payout.lastError,
      providerStatus: payout.providerStatus,
      releaseDelayHoursOverride: payout.releaseDelayHoursOverride ?? null,
      releaseEligibleAt: payout.releaseEligibleAt || null,
    };

    const financeSettings = await readFinanceSettings();
    const refundDebtPolicy =
      financeSettings?.eventPayouts?.refundDebtPolicy || "REQUIRE_OVERRIDE";
    const requireReceipt =
      financeSettings?.eventPayouts?.requireManualSettlementReceipt !== false;

    let extraResponse = {};
    if (action === "FREEZE") {
      await freezeEventPayout(id, { actorId: staffActor, reason: reason || notes });
    } else if (action === "UNFREEZE") {
      await unfreezeEventPayout(id, { actorId: staffActor, reason: reason || notes });
    } else if (action === "SET_RELEASE_DELAY") {
      const delayResult = await setEventPayoutReleaseDelay(id, {
        releaseDelayHours: req.body?.releaseDelayHours,
        actorId: staffActor,
        reason: reason || notes,
      });
      extraResponse = {
        effectiveDelayHours: delayResult.effectiveDelayHours,
        defaultDelayHours: delayResult.defaultDelayHours,
        promotedToReady: delayResult.promotedToReady,
      };
    } else if (action === "INITIATE_TRANSFER") {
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
      const transferResult = await initiateEventPayoutTransfer(id, {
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
          title: "Event payout transferred",
          message: `Munasaba transferred ${payout.currency} ${(transferResult.payout.amountMinor / 100).toLocaleString()} to your bank account via Paystack (Ref: ${transferResult.payout.settlementReference}).`,
          referenceId: payout._id,
          referenceType: "EventPayout",
          data: {
            screen: "Wallet",
            mode: "organiser_revenue",
            payoutId: String(payout._id),
          },
        }).catch((err) => console.error("[EVENT PAYOUT NOTIFY]", err?.message || err));
      }
    } else if (action === "FINALIZE_TRANSFER") {
      const finalizeResult = await finalizeEventPayoutTransfer(id, {
        otp,
        actorId: staffActor,
      });
      if (finalizeResult.payout?.status === "SUCCESS") {
        dispatchNotification({
          recipient: payout.organiser,
          type: NOTIFICATION_TYPES.SYSTEM,
          title: "Event payout transferred",
          message: `Munasaba transferred ${payout.currency} ${(finalizeResult.payout.amountMinor / 100).toLocaleString()} to your bank account via Paystack (Ref: ${finalizeResult.payout.settlementReference}).`,
          referenceId: payout._id,
          referenceType: "EventPayout",
          data: {
            screen: "Wallet",
            mode: "organiser_revenue",
            payoutId: String(payout._id),
          },
        }).catch((err) => console.error("[EVENT PAYOUT NOTIFY]", err?.message || err));
      }
    } else if (action === "RESEND_OTP") {
      const resendResult = await resendEventPayoutTransferOtp(id);
      return res.json({ success: true, data: resendResult });
    } else if (action === "RETRY") {
      if (!isAutoProviderSettlementEnabled(financeSettings, "event")) {
        return res.status(409).json({
          success: false,
          message: "Automatic provider transfers are disabled. Settle manually and upload the transfer receipt.",
        });
      }
      if (!["READY", "FAILED", "NEEDS_ATTENTION"].includes(payout.status)) {
        return res.status(409).json({
          success: false,
          message: `Cannot retry a payout in ${payout.status} status.`,
        });
      }
      const event = await Event.findById(payout.event).select("status").lean();
      if (!event) {
        return res.status(409).json({
          success: false,
          message: "Event not found; payout cannot be retried.",
        });
      }
      if (event.status === "CANCELLED") {
        const retained = await computeRetainedCancelledEventEscrow(
          payout.event,
          payout.occurrence,
          payout.currency,
        );
        if (retained.netMinor <= 0) {
          return res.status(409).json({
            success: false,
            message: "Event is cancelled; payout cannot be retried.",
          });
        }
        if (payout.amountMinor > retained.netMinor) {
          payout.amountMinor = retained.netMinor;
          payout.grossMinor = retained.grossMinor;
          payout.platformFeeMinor = retained.platformFeeMinor;
          payout.bookingCount = retained.bookingIds.length;
          payout.bookingIds = retained.bookingIds;
        }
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
          actor: staffActor,
        });
        payout.reference = `evpay-${payout.event}-${payout.occurrence}-r${Date.now().toString(36)}`;
      }
      await payout.save();
      await processEventPayout(payout._id).catch((err) =>
        console.error("[ADMIN RETRY EVENT PAYOUT]", err.message),
      );
    } else if (action === "MARK_SETTLED") {
      if (typeof settlementReference !== "string" || settlementReference.trim().length < 4) {
        return res.status(400).json({
          success: false,
          message: "Provide a valid external settlement reference.",
        });
      }
      if (["CANCELLED", "FROZEN"].includes(payout.status)) {
        return res.status(409).json({
          success: false,
          message: `${payout.status} payouts cannot be marked settled.`,
        });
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
              "This organiser currently owes unpaid or disputed cancellation refunds to customers. Confirm override before settling.",
            data: { organiserRefundDebt: refundDebt },
          });
        }
      }
      if (receiptBase64) {
        uploadedReceipt = await uploadManagementReceipt(
          receiptBase64,
          `management-receipts/event-payouts/${payout._id}`,
        );
        payout.receipt = uploadedReceipt;
      }
      payout.status = "SUCCESS";
      payout.settlementReference = settlementReference.trim();
      payout.notes = typeof notes === "string" ? notes.trim().slice(0, 2000) : payout.notes;
      payout.settledAt = new Date();
      payout.settledBy = staffActor;
      payout.providerStatus = `manual:${settlementReference.trim()}`;
      payout.lastError = "";
      await payout.save();
      await require("../../services/management/financialLedger.service")
        .recordOrganiserPayoutLedger({ payout, kind: "event", settlementMethod: "MANUAL", actorId: staffActor })
        .catch((err) => console.warn("[LEDGER EVENT MANUAL PAYOUT]", err?.message || err));

      dispatchNotification({
        recipient: payout.organiser,
        type: NOTIFICATION_TYPES.SYSTEM,
        title: "Event payout settled & receipt uploaded",
        message: `Munasaba transferred ${payout.currency} ${(payout.amountMinor / 100).toLocaleString()} to your bank account (Ref: ${payout.settlementReference}).`,
        referenceId: payout._id,
        referenceType: "EventPayout",
        data: {
          screen: "Wallet",
          mode: "organiser_revenue",
          payoutId: String(payout._id),
        },
      }).catch((err) => console.error("[EVENT PAYOUT NOTIFY]", err?.message || err));
    } else if (action === "CANCEL") {
      if (payout.status === "SUCCESS") {
        return res.status(409).json({ success: false, message: "Settled payouts cannot be cancelled." });
      }
      if (["PREPARING", "SUBMITTING", "PENDING"].includes(payout.status)) {
        return res.status(409).json({
          success: false,
          message: "Cannot cancel a payout currently in flight with the provider.",
        });
      }
      payout.status = "CANCELLED";
      const cancelReason =
        typeof (reason || notes) === "string" && (reason || notes).trim()
          ? (reason || notes).trim()
          : "Cancelled by finance administrator";
      payout.lastError = cancelReason.startsWith("Cancelled by management:")
        ? cancelReason
        : `Cancelled by management: ${cancelReason}`;
      await payout.save();
    }

    const updated = await EventPayout.findById(id)
      .select("+destination")
      .populate("event", "title status schedule occurrence")
      .populate("organiser", "firstName surname email phoneNumber")
      .lean();

    await recordAdminAction({
      req,
      action: `EVENT_PAYOUT_${action}`,
      targetType: "EventPayout",
      targetId: payout._id,
      previousValue,
      newValue: {
        status: updated?.status,
        lastError: updated?.lastError,
        settlementReference: updated?.settlementReference,
        releaseDelayHoursOverride: updated?.releaseDelayHoursOverride ?? null,
        releaseEligibleAt: updated?.releaseEligibleAt || null,
      },
      metadata: {
        eventId: payout.event,
        occurrence: payout.occurrence,
        amountMinor: payout.amountMinor,
        currency: payout.currency,
        reason: reason || notes,
      },
    });

    return res.json({
      success: true,
      data: updated ? { ...serializeEventPayout(updated, true), ...extraResponse } : null,
    });
  } catch (error) {
    if (uploadedReceipt?.publicId) {
      await destroyManagementReceipt(uploadedReceipt.publicId).catch(() => {});
    }
    console.error("[ADMIN UPDATE EVENT PAYOUT]", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode ? error.message : "Could not update event payout.",
    });
  }
}

module.exports = {
  getPaystackBalance,
  getPaystackSettlementSummary,
  syncEventPayoutsAdmin,
  listEventPayouts,
  getEventPayoutDetail,
  getEventPayoutReceiptAdmin,
  updateEventPayout,
};
