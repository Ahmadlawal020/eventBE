const Review = require("../../models/client/ticketVoidReview.schema");
const { allowed, allowedRead } = require("./paymentExceptions.controller");

const VALID_STATUSES = ["PENDING", "APPROVED", "REJECTED", "ALL"];

exports.list = async (req, res) => {
  if (!allowedRead(req)) return res.status(403).json({ success: false, message: "Finance access required" });
  try {
    const page = Math.max(1, Math.min(100000, parseInt(req.query.page, 10) || 1));
    const requestedStatus = typeof req.query.status === "string" ? req.query.status.toUpperCase() : "PENDING";
    if (!VALID_STATUSES.includes(requestedStatus)) {
      return res.status(400).json({ success: false, message: "Invalid void review status filter" });
    }
    const filter = requestedStatus === "ALL" ? {} : { status: requestedStatus };
    const [items, total] = await Promise.all([
      Review.find(filter)
        .sort({ createdAt: requestedStatus === "PENDING" ? 1 : -1 })
        .skip((page - 1) * 20)
        .limit(20)
        .populate("holder", "firstName surname email")
        .populate("requestedBy", "firstName surname email")
        .populate("eventId", "title schedule status")
        .populate("ticketId", "ticketNumber refundHold status")
        .lean(),
      Review.countDocuments(filter),
    ]);
    res.json({ success: true, data: { items, total, page, pages: Math.ceil(total / 20) } });
  } catch {
    res.status(500).json({ success: false, message: "Could not load void reviews" });
  }
};

exports.update = async (req, res) => {
  if (!allowed(req)) return res.status(403).json({ success: false, message: "Finance access required" });
  if (!require("mongoose").isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid review ID" });
  try {
    res.json({ success: true, data: await require("../../services/ticketVoidReview.service").reviewVoid(req.params.id, req.user.id, req.body) });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : "Could not save review" });
  }
};
