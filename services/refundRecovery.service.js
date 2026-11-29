const mongoose = require("mongoose");
const EventRefund = require("../models/client/eventRefund.schema");
const EventCenterRefund = require("../models/client/eventCenterRefund.schema");
const Audit = require("../models/management/adminAuditLog.schema");
const { queueNotices: queueEventNotices } = require("./refundNotifications.service");
const { queueNotices: queueVenueNotices } = require("./eventCenterRefundNotifications.service");

const fail = (message, statusCode = 409) =>
  Object.assign(new Error(message), { statusCode });

async function recoverUnpaidDirectRefund(req, res, kind = "event") {
  const isVenue = kind === "event-center";
  const RefundModel = isVenue ? EventCenterRefund : EventRefund;
  const queueNotices = isVenue ? queueVenueNotices : queueEventNotices;

  try {
    const { reason, confirmNoPayment } = req.body || {};
    if (
      !mongoose.isValidObjectId(req.params.id) ||
      typeof reason !== "string" ||
      !reason.trim() ||
      reason.length > 1000 ||
      confirmNoPayment !== true
    ) {
      throw fail(
        "Provide a reason and confirm with the organiser that no transfer has occurred.",
        400,
      );
    }

    await mongoose.connection.transaction(async (session) => {
      const matchQuery = {
        _id: req.params.id,
        ticketId: { $type: "objectId" },
        markedPaidAt: null,
        ...(isVenue ? { "installments.0": { $exists: false } } : {}),
        status: {
          $in: ["AWAITING_BUYER_DETAILS", "DUE_FROM_ORGANISER", "OVERDUE"],
        },
        "supportRequest.status": "OPEN",
      };

      const refund = await RefundModel.findOne(matchQuery)
        .select(
          "+bankDetails.accountNumber +bankDetails.bankCode +receipt.publicId +recoveryHistory +managementCase",
        )
        .session(session);

      if (!refund) {
        throw fail(
          "Only unpaid refunds with an open holder support request can be reopened. Paid records remain locked.",
        );
      }

      const actor = req.managementStaff?._id || req.user.id;
      refund.recoveryHistory = refund.recoveryHistory || [];
      refund.recoveryHistory.push({
        actor,
        reason: reason.trim(),
        recoveredAt: new Date(),
        bankDetails: refund.bankDetails?.toObject?.() || refund.bankDetails,
        receipt: refund.receipt?.toObject?.() || refund.receipt,
        settlement: refund.settlement?.toObject?.() || refund.settlement,
      });
      refund.settlement = undefined;
      refund.bankDetailsVersion = (refund.bankDetailsVersion || 0) + 1;
      refund.bankDetails = undefined;
      refund.receipt = undefined;
      refund.pendingReceiptPublicId = undefined;
      refund.bankDetailsSubmittedAt = undefined;
      refund.status =
        refund.dueAt < new Date() ? "OVERDUE" : "AWAITING_BUYER_DETAILS";
      refund.supportRequest.status = "RESOLVED";
      refund.managementCase.status = "IN_REVIEW";
      refund.managementCase.notes.push({
        author: actor,
        body: `Unpaid refund reopened after confirming no transfer: ${reason.trim()}`,
      });
      await refund.save({ session });

      await Audit.create(
        [
          {
            admin: actor,
            action: isVenue
              ? "REOPEN_UNPAID_EVENT_CENTER_REFUND"
              : "REOPEN_UNPAID_EVENT_REFUND",
            targetType: isVenue ? "EventCenterRefund" : "EventRefund",
            targetId: refund._id,
            metadata: {
              reason: reason.trim(),
              confirmedNoPayment: true,
              evidencePreserved: true,
            },
            ipAddress: req.ip,
          },
        ],
        { session },
      );

      await queueNotices(
        [refund.buyer, refund.organiser].map((recipient) => ({
          key: `refund-reopened:${refund._id}:${refund.recoveryHistory.length}:${recipient}`,
          recipient,
          type: "SYSTEM",
          title: "Refund account reopened",
          message:
            "Support reopened the unpaid refund. The holder must submit corrected bank details before payment.",
          data: isVenue
            ? {
                bookingId: String(refund.bookingId),
                refundId: String(refund._id),
                screen:
                  String(recipient) === String(refund.organiser)
                    ? "OrganiserVenueRefund"
                    : "VenueRefundDetails",
              }
            : {
                eventId: String(refund.eventId),
                refundId: String(refund._id),
                screen:
                  String(recipient) === String(refund.organiser)
                    ? "OrganiserRefunds"
                    : "RefundDetails",
              },
        })),
        session,
      );
    });

    return res.json({ success: true });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      message: error.statusCode
        ? error.message
        : "Could not reopen refund. No changes were committed.",
    });
  }
}

module.exports = {
  recoverUnpaidDirectRefund,
};
