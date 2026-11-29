const mongoose = require("mongoose");
const Refund = require("../../models/client/eventCenterRefund.schema");
const { queueNotices } = require("../../services/eventCenterRefundNotifications.service");
const { recoverUnpaidDirectRefund } = require("../../services/refundRecovery.service");

async function requestSupport(req, res) {
  const reason = req.body?.reason;
  if (typeof reason !== "string" || !reason.trim() || reason.length > 1000)
    return res
      .status(400)
      .json({ message: "Describe the issue in 1 to 1000 characters." });
  const refund = await mongoose.connection.transaction(async (session) => {
    const record = await Refund.findOneAndUpdate(
      {
        _id: req.params.refundId,
        ticketId: { $type: "objectId" },
        buyer: req.user.id,
        status: { $ne: "CONFIRMED_BY_BUYER" },
        "supportRequest.status": { $ne: "OPEN" },
      },
      {
        $set: {
          supportRequest: {
            reason: reason.trim(),
            requestedAt: new Date(),
            status: "OPEN",
          },
          "managementCase.status": "OPEN",
        },
        $unset: {
          "managementCase.resolution": 1,
          "managementCase.resolvedAt": 1,
          "managementCase.resolvedBy": 1,
        },
      },
      { new: true, session },
    );
    if (record)
      await queueNotices(
        [
          {
            key: `refund-support:${record._id}:${record.updatedAt.getTime()}`,
            recipient: record.organiser,
            sender: req.user.id,
            type: "SYSTEM",
            title: "Refund support requested",
            message:
              "A ticket holder requested help with their refund. The request is available to support staff.",
            data: {
              bookingId: String(record.bookingId),
              refundId: String(record._id),
              screen: "OrganiserVenueRefund",
            },
          },
        ],
        session,
      );
    return record;
  });
  if (!refund)
    return res.status(409).json({
      message:
        "A support request is already open, or this refund is unavailable.",
    });
  return res.json({ success: true, data: refund.supportRequest });
}

const recoverUnpaidRefund = (req, res) =>
  recoverUnpaidDirectRefund(req, res, "event-center");

module.exports = { requestSupport, recoverUnpaidRefund };
