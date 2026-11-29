const express = require("express");
const router = express.Router();
const verifyModerator = require("../../middleware/management/verifyModerator");
const {
  listReviews,
  moderateReview,
} = require("../../controllers/management/reviews.controller");

router.use(verifyModerator);
router.get("/", listReviews);
router.patch("/:id", moderateReview);

module.exports = router;
