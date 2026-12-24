const express = require("express");
const router = express.Router();
const {
  lookupUserByEmail,
  getUserById,
  updateUser,
  getAccountDeletionCheck,
  deleteUserAccount,
  requestChangeEmailOTP,
  verifyChangeEmailOTP,
} = require("../../controllers/client/userProfile.controller");
const verifyJWT = require("../../middleware/verifyJWT");
const { createScopedMediaController } = require("../../controllers/client/userMedia.controller");
const profileMedia = createScopedMediaController("user-profiles");
const mediaLimit = require("../../middleware/generateLimiter")({
  windowMs: 15 * 60000,
  max: 30,
  message: "Too many profile photo uploads. Please retry later.",
});

router.post("/media/prepare", verifyJWT, mediaLimit, profileMedia.prepare);
router.post("/media/complete", verifyJWT, mediaLimit, profileMedia.complete);

// @route   POST /api/user-info/change-email/request
// @desc    Request OTP to change email address
// @access  Private
router.post("/change-email/request", verifyJWT, require("../../middleware/eventSecurityLimits").otpSend, requestChangeEmailOTP);

// @route   POST /api/user-info/change-email/verify
// @desc    Verify OTP and change email address
// @access  Private
router.post("/change-email/verify", verifyJWT, require("../../middleware/eventSecurityLimits").otpVerify, verifyChangeEmailOTP);

// @route   GET /api/user-info/lookup?email=...
// @desc    Look up a user by email (name + email + picture)
// @access  Private
router.get("/lookup", verifyJWT, lookupUserByEmail);

// @route   GET /api/user-info/:id/deletion-check
// @desc    Pre-check account deletion blockers (organiser) and warnings (client)
// @access  Private
router.get("/:id/deletion-check", verifyJWT, getAccountDeletionCheck);

// @route   GET /api/user-info/:id
// @desc    Get user by ID
// @access  Private
router.get("/:id", verifyJWT, getUserById);

// @route   PATCH /api/user-info/:id
// @desc    Update user
// @access  Private
router.patch("/:id", verifyJWT, updateUser);

// @route   DELETE /api/user-info/:id
// @desc    Delete user account and personal data
// @access  Private
router.delete("/:id", verifyJWT, deleteUserAccount);

module.exports = router;
