const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const verifyModerator = require("../../middleware/management/verifyModerator");
const {
  getUsers,
  getUserDetails,
  getAdminOrganiserFinanceLedger,
  exportAdminOrganiserFinanceLedgerCsv,
  updateUserStatus,
  updateUserMerchantStatus,
  updateUserVerification,
  updateUserLegalIdentity,
} = require("../../controllers/management/users.controller");

// User account and identity management is restricted to moderators and owners.
router.use(verifyAdmin, verifyModerator);
router.get("/", getUsers);
router.get("/:id/finance-ledger/export.csv", exportAdminOrganiserFinanceLedgerCsv);
router.get("/:id/finance-ledger", getAdminOrganiserFinanceLedger);
router.get("/:id", getUserDetails);
router.patch("/:id/status", updateUserStatus);
router.patch("/:id/merchant-status", updateUserMerchantStatus);
router.patch("/:id/verification", updateUserVerification);
router.patch("/:id/legal-identity", updateUserLegalIdentity);

module.exports = router;
