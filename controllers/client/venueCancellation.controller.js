const Booking = require("../../models/client/eventCenterBooking.schema");
const Refund = require("../../models/client/eventCenterRefund.schema");
const service = require("../../services/venueCancellation.service");
const valid = id => require("mongoose").Types.ObjectId.isValid(id);
exports.preview = async (req, res) => {
  try {
    if (!valid(req.params.id)) return res.status(400).json({ message: "Invalid booking ID." });
    const booking = await Booking.findOne({ _id: req.params.id, buyer: req.user.id }).lean();
    if (!booking) return res.status(404).json({ message: "Booking not found." });
    if (booking.status === "PENDING_REVIEW" && booking.paymentStatus === "COMPLETED") return res.json({ success: true, data: {
      canCancel: true, canWithdraw: true, refundMinor: Math.round(booking.totalPrice.amount * 100), currency: booking.totalPrice.currency,
      terms: "Withdraw this unapproved request. The full payment is queued for a payment-provider refund; completion is tracked separately.",
    } });
    res.json({ success: true, data: await service.preview(booking, true) });
  } catch (error) { res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : "Could not load cancellation policy." }); }
};
exports.cancel = async (req, res) => {
  try {
    if (!valid(req.params.id)) return res.status(400).json({ message: "Invalid booking ID." });
    const owned = await Booking.findOne({ _id: req.params.id, buyer: req.user.id }).select("status").lean();
    if (!owned) return res.status(404).json({ message: "Booking not found." });
    const booking = owned.status === "PENDING_REVIEW"
      ? await require("../../services/venueLifecycle.service").cancelVenueBooking(req.params.id, { actor: req.user.id, mode: "withdraw", reason: req.body.reason || "Guest withdrew request", expectedRefundMinor: req.body.expectedRefundMinor })
      : await service.cancel(req.params.id, { actor: req.user.id, guest: true, reason: req.body.reason, expectedRefundMinor: req.body.expectedRefundMinor });
    res.json({ success: true, data: booking });
  } catch (error) { res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : "Could not cancel booking." }); }
};
exports.organiserRefund = async (req, res) => {
  try {
    if (!valid(req.params.id)) return res.status(400).json({ message: "Invalid booking ID." });
    const booking = await Booking.findById(req.params.id)
      .populate("eventCenter", "createdBy coOrganisers").lean();
    if (!booking) return res.status(404).json({ message: "Booking not found." });
    const isOwner = String(booking.organiser) === String(req.user.id) || String(booking.eventCenter?.createdBy) === String(req.user.id);
    let canAccess = isOwner;
    if (!canAccess && booking.eventCenter?._id) {
      const isCoOrg = (booking.eventCenter.coOrganisers || []).some((id) => String(id) === String(req.user.id));
      if (isCoOrg) {
        const CoOrganiserInvitation = require("../../models/client/coOrganiserInvitation.schema");
        const invite = await CoOrganiserInvitation.findOne({
          coOrganiser: req.user.id,
          status: "ACCEPTED",
          listings: { $elemMatch: { listingType: "EventCenter", listingId: booking.eventCenter._id } },
        }).select("permissions").lean();
        const perms = invite?.permissions || [];
        canAccess = perms.includes("VIEW_FINANCES") || perms.includes("ALL_ACCESS");
      }
    }
    if (!canAccess) return res.status(404).json({ message: "Booking not found." });
    const refund = await Refund.findOne({ ticketId: booking._id })
      .select("+bankDetails.accountNumber +bankDetails.bankCode +bankDetails.bankName").populate("buyer", "firstName surname email").lean();
    res.json({ success: true, data: refund });
  } catch { res.status(500).json({ message: "Could not load refund." }); }
};
