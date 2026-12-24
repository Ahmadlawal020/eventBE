const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const {
  getAdminReferralStats,
  getAdminReferralEarnings,
  getAdminReferrers,
  getAdminReferrerDetails,
  getAdminReferralPayouts,
  createDirectReferralPayout,
  settleOrRejectReferralPayout,
  getAdminReferralPayoutReceipt,
} = require("../../controllers/management/referrals.controller");

const policies = require("../../controllers/management/referralPolicy.controller");
const canRead = requireAdminRoles(
  [...ROLE_GROUPS.FINANCE_ALL, ...ROLE_GROUPS.AUDITOR],
  "Finance or auditor access required",
);
const canManage = requireAdminRoles(
  ROLE_GROUPS.FINANCE_MANAGER,
  "Finance manager or full administrator access required",
);

router.get("/stats", verifyAdmin, canRead, getAdminReferralStats);
router.get("/earnings", verifyAdmin, canRead, getAdminReferralEarnings);
router.get("/referrers", verifyAdmin, canRead, getAdminReferrers);
router.get("/referrers/:id", verifyAdmin, canRead, getAdminReferrerDetails);
router.post("/referrers/:id/payouts", verifyAdmin, canManage, createDirectReferralPayout);
router.get("/payouts", verifyAdmin, canRead, getAdminReferralPayouts);
router.post("/payouts/:payoutId/settle", verifyAdmin, canManage, settleOrRejectReferralPayout);
router.get("/payouts/:payoutId/receipt", verifyAdmin, canRead, getAdminReferralPayoutReceipt);

router.get("/policies", verifyAdmin, canRead, policies.listPolicies);
router.get("/users", verifyAdmin, canManage, policies.searchUsers);
router.put("/policies/:key", verifyAdmin, canManage, policies.updatePolicy);
router.post("/groups", verifyAdmin, canManage, policies.createGroup);
router.post("/adjustments/preview", verifyAdmin, canManage, policies.previewRates);
router.post("/adjustments/:id/apply", verifyAdmin, canManage, policies.applyRates);

module.exports = router;
