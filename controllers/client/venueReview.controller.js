const mongoose = require("mongoose");
const Review = require("../../models/client/venueReview.schema");
const Booking = require("../../models/client/eventCenterBooking.schema");
const User = require("../../models/client/user.schema");
const { bookingSessions } = require("../../services/bookingAttendance.service");

const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    res
      .status(e.code === 11000 ? 409 : e.name === "CastError" ? 400 : 500)
      .json({
        message:
          e.code === 11000
            ? "You already reviewed this booking."
            : "Could not complete the review request.",
      });
  }
};

exports.mine = handle(async (req, res) => {
  const booking = await Booking.findOne({
    _id: req.params.id,
    buyer: req.user.id,
  }).lean();
  if (!booking) return res.status(404).json({ message: "Booking not found." });
  const sessions = bookingSessions(booking);
  const eligible =
    (!booking.organiser || String(booking.organiser) !== String(req.user.id)) &&
    booking.paymentStatus === "COMPLETED" &&
    !booking.paymentResolutionRequired &&
    ["ACTIVE", "CONFIRMED", "COMPLETED"].includes(booking.status) &&
    sessions.length > 0 &&
    sessions.every((s) => new Date(s.endsAt) <= new Date());
  res.json({
    data: {
      eligible,
      review: await Review.findOne({
        booking: booking._id,
        author: req.user.id,
      })
        .select("-moderation")
        .lean(),
    },
  });
});

exports.create = handle(async (req, res) => {
  const { rating, reviewText } = req.body || {};
  if (
    !Number.isInteger(rating) ||
    rating < 1 ||
    rating > 5 ||
    typeof reviewText !== "string" ||
    !reviewText.trim() ||
    reviewText.length > 2000
  ) {
    return res.status(400).json({
      message: "Choose 1-5 stars and enter a review of up to 2000 characters.",
    });
  }
  const review = await mongoose.connection.transaction(async (session) => {
    const booking = await Booking.findOneAndUpdate(
      {
        _id: req.params.id,
        buyer: req.user.id,
        paymentStatus: "COMPLETED",
        paymentResolutionRequired: { $ne: true },
        status: { $in: ["ACTIVE", "CONFIRMED", "COMPLETED"] },
      },
      { $inc: { __v: 1 } },
      { new: true, session },
    );
    if (booking && booking.organiser && String(booking.organiser) === String(req.user.id)) {
      return { selfReview: true };
    }
    const sessions = booking && bookingSessions(booking);
    if (!sessions?.length || sessions.some((s) => new Date(s.endsAt) > new Date()))
      return null;
    const authorUser = await User.findById(req.user.id)
      .select("preferredFirstName firstName")
      .session(session)
      .lean();
    const preferredAuthorName =
      authorUser?.preferredFirstName?.trim() ||
      booking.guestDetails?.fullName ||
      authorUser?.firstName?.trim() ||
      "Verified guest";
    return (
      await Review.create(
        [
          {
            booking: booking._id,
            venue: booking.eventCenter,
            author: req.user.id,
            authorName: preferredAuthorName,
            rating,
            reviewText: reviewText.trim(),
          },
        ],
        { session },
      )
    )[0];
  });
  if (review?.selfReview) {
    return res
      .status(403)
      .json({ message: "You cannot review your own venue." });
  }
  if (!review) {
    return res
      .status(409)
      .json({ message: "Reviews are available after your paid booking ends." });
  }
  res.status(201).json({ data: review });
});

exports.public = handle(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.eventCenterId)) {
    return res.status(400).json({ message: "Invalid venue." });
  }
  const filter = {
    venue: new mongoose.Types.ObjectId(req.params.eventCenterId),
    status: "APPROVED",
  };
  const [reviews, totals] = await Promise.all([
    Review.find(filter)
      .select("author authorName rating reviewText createdAt")
      .sort({ createdAt: -1 })
      .limit(50)
      .lean(),
    Review.aggregate([
      { $match: filter },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          average: { $avg: "$rating" },
        },
      },
    ]),
  ]);

  const authorIds = [...new Set(reviews.map((r) => r.author).filter(Boolean))];
  const authors = authorIds.length
    ? await User.find({ _id: { $in: authorIds } })
        .select("residentialAddress privacyPreferences")
        .lean()
    : [];
  const authorMap = new Map(authors.map((u) => [String(u._id), u]));

  const serializedReviews = reviews.map(({ author, ...rest }) => {
    const authorDoc = author ? authorMap.get(String(author)) : null;
    const showLoc = authorDoc?.privacyPreferences?.showLocationOnReviews !== false;
    const showType = authorDoc?.privacyPreferences?.showEventTypeOnReviews !== false;
    const locParts = showLoc
      ? [authorDoc?.residentialAddress?.city, authorDoc?.residentialAddress?.country]
          .map((v) => (typeof v === "string" ? v.trim() : ""))
          .filter(Boolean)
      : [];
    return {
      ...rest,
      authorLocation: locParts.length > 0 ? locParts.join(", ") : null,
      bookingContext: showType ? "Venue booking" : null,
    };
  });

  res.json({
    data: {
      reviews: serializedReviews,
      count: totals[0]?.count || 0,
      average: totals[0]?.average || null,
    },
  });
});

// Backward-compatible delegates for existing integration test harnesses;
// HTTP admin routes use controllers/management/reviews.controller.js directly.
exports.list = (req, res) =>
  require("../management/reviews.controller").listReviews(req, res);
exports.moderate = (req, res) =>
  require("../management/reviews.controller").moderateReview(req, res);
