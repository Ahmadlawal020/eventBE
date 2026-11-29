const mongoose = require("mongoose");
const Review = require("../../models/client/venueReview.schema");
const { recordAdminAction } = require("../../services/management/adminAudit.service");

const VALID_STATUSES = ["APPROVED", "FLAGGED", "HIDDEN"];

async function listReviews(req, res) {
  try {
    const filter = VALID_STATUSES.includes(req.query.status)
      ? { status: req.query.status }
      : {};
    const reviews = await Review.find(filter)
      .populate("venue", "venueName")
      .populate("author", "email")
      .sort({ createdAt: -1 })
      .limit(500)
      .lean();

    return res.json({
      data: reviews.map((r) => ({
        ...r,
        authorEmail: r.author?.email || "",
        subjectType: "VENUE",
        subjectTitle: r.venue?.venueName || "Venue",
        sentiment:
          r.rating > 3 ? "POSITIVE" : r.rating < 3 ? "NEGATIVE" : "NEUTRAL",
      })),
    });
  } catch {
    return res.status(500).json({ message: "Could not complete the review request." });
  }
}

async function moderateReview(req, res) {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid review ID." });
    }
    if (!VALID_STATUSES.includes(req.body?.status)) {
      return res.status(400).json({ message: "Invalid review status." });
    }
    const existing = await Review.findById(req.params.id)
      .select("status venue")
      .lean();
    if (!existing) {
      return res.status(404).json({ message: "Review not found." });
    }

    const actorId = req.managementStaff?._id || req.user?.id;
    const review = await Review.findByIdAndUpdate(
      req.params.id,
      {
        $set: { status: req.body.status },
        $push: {
          moderation: {
            status: req.body.status,
            actor: actorId,
            actorModel: req.managementStaff ? "Staff" : "User",
            at: new Date(),
          },
        },
      },
      { new: true },
    );

    await recordAdminAction({
      req,
      action: "VENUE_REVIEW_MODERATED",
      targetType: "VenueReview",
      targetId: review._id,
      previousValue: { status: existing.status },
      newValue: { status: review.status },
      metadata: { venueId: existing.venue },
    });

    return res.json({ data: review });
  } catch (error) {
    return res
      .status(error.name === "CastError" ? 400 : 500)
      .json({ message: "Could not complete the review request." });
  }
}

module.exports = {
  listReviews,
  moderateReview,
};
