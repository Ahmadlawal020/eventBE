const asyncHandler = require("express-async-handler");
const {
  getReferralStats,
  applyReferralCode,
  requestReferralPayout,
  setupReferralPayoutMethod,
  removeReferralPayoutMethod,
  getUserReferralPayoutReceipt,
  flagReferralPayoutIssue,
} = require("../../services/referral.service");

// @desc    Get user referral dashboard stats, link, list of referred users, earnings & payouts
// @route   GET /api/referrals/stats
// @access  Private
const getUserReferralStats = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const data = await getReferralStats(userId);
  return res.status(200).json({
    success: true,
    data,
  });
});

// @desc    Apply a referral code to the user's account
// @route   POST /api/referrals/apply
// @access  Private
const applyUserReferralCode = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const { referralCode } = req.body;

  if (!referralCode) {
    return res.status(400).json({
      success: false,
      message: "Referral code is required",
    });
  }

  try {
    const result = await applyReferralCode(userId, referralCode);
    return res.status(200).json({
      success: true,
      message: `Successfully referred by ${result.referrerName}`,
      data: result,
    });
  } catch (error) {
    return res.status(400).json({
      success: false,
      message: error.message || "Failed to apply referral code",
    });
  }
});

// @desc    Request manual referral commission payout
// @route   POST /api/referrals/payout-requests
// @access  Private
const createUserReferralPayoutRequest = asyncHandler(async (req, res) => {
  try {
    const created = await requestReferralPayout(req.user.id, req.body || {});
    return res.status(201).json({
      success: true,
      message: "Referral payout request submitted. Management will transfer your funds and upload the receipt.",
      data: created,
    });
  } catch (error) {
    return res.status(error.statusCode || 400).json({
      success: false,
      message: error.message || "Could not submit payout request.",
    });
  }
});

// @desc    View signed receipt URL for a settled referral payout
// @route   GET /api/referrals/payouts/:id/receipt
// @access  Private
const getReferralPayoutReceipt = asyncHandler(async (req, res) => {
  try {
    const data = await getUserReferralPayoutReceipt(req.user.id, req.params.id);
    res.set("Cache-Control", "no-store");
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return res.status(error.statusCode || 404).json({
      success: false,
      message: error.message || "Could not load payout receipt.",
    });
  }
});

// @desc    Flag an issue with a referral payout for finance support review
// @route   POST /api/referrals/payouts/:id/flag
// @access  Private
const flagUserReferralPayout = asyncHandler(async (req, res) => {
  try {
    const updated = await flagReferralPayoutIssue(req.user.id, req.params.id, req.body?.message);
    return res.status(200).json({
      success: true,
      message: "Issue reported to Finance Management.",
      data: updated,
    });
  } catch (error) {
    return res.status(error.statusCode || 400).json({
      success: false,
      message: error.message || "Could not report payout issue.",
    });
  }
});

// @desc    Connect a dedicated referral payout bank account (separate from organiser payout)
// @route   POST /api/referrals/payout-method
// @access  Private
const setupUserReferralPayoutMethod = asyncHandler(async (req, res) => {
  try {
    const result = await setupReferralPayoutMethod(req.user.id, req.body || {});
    return res.status(200).json({
      success: true,
      message: "Referral payout account connected successfully",
      nameMatchesProfile: result.nameMatchesProfile,
      data: result.data,
    });
  } catch (error) {
    return res.status(error.statusCode || 400).json({
      success: false,
      message: error.message || "Failed to connect referral payout account",
    });
  }
});

// @desc    Remove the dedicated referral payout bank account (does not affect organiser payout)
// @route   DELETE /api/referrals/payout-method
// @access  Private
const removeUserReferralPayoutMethod = asyncHandler(async (req, res) => {
  try {
    await removeReferralPayoutMethod(req.user.id, req.body || {});
    return res.status(200).json({
      success: true,
      message: "Referral payout account removed successfully",
    });
  } catch (error) {
    return res.status(error.statusCode || 400).json({
      success: false,
      message: error.message || "Failed to remove referral payout account",
    });
  }
});

module.exports = {
  getUserReferralStats,
  applyUserReferralCode,
  createUserReferralPayoutRequest,
  setupUserReferralPayoutMethod,
  removeUserReferralPayoutMethod,
  getReferralPayoutReceipt,
  flagUserReferralPayout,
};
