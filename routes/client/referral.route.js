const express = require("express");
const router = express.Router();
const verifyJWT = require("../../middleware/verifyJWT");
const {
  getUserReferralStats,
  applyUserReferralCode,
  createUserReferralPayoutRequest,
  setupUserReferralPayoutMethod,
  removeUserReferralPayoutMethod,
  getReferralPayoutReceipt,
  flagUserReferralPayout,
} = require("../../controllers/client/referral.controller");

router.use(verifyJWT);

router.get("/stats", getUserReferralStats);
router.post("/apply", applyUserReferralCode);
router.post("/payout-method", setupUserReferralPayoutMethod);
router.delete("/payout-method", removeUserReferralPayoutMethod);
router.post("/payout-requests", createUserReferralPayoutRequest);
router.get("/payouts/:id/receipt", getReferralPayoutReceipt);
router.post("/payouts/:id/flag", flagUserReferralPayout);

module.exports = router;
