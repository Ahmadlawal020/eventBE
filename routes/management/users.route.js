const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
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

const requireUserRead = requireAdminRoles(
  [
    ...ROLE_GROUPS.SUPER,
    ...ROLE_GROUPS.AUDITOR,
    ...ROLE_GROUPS.MODERATOR,
    ...ROLE_GROUPS.FINANCE_ALL,
    ...ROLE_GROUPS.SUPPORT,
  ],
  "Administrator access required to view users",
);
const requireFinanceLedgerRead = requireAdminRoles(
  [...ROLE_GROUPS.FINANCE_ALL, ...ROLE_GROUPS.AUDITOR],
  "Finance or auditor access required to view organiser finance ledger",
);

router.use(verifyAdmin);
router.get("/", requireUserRead, getUsers);
router.get("/:id/finance-ledger/export.csv", requireFinanceLedgerRead, exportAdminOrganiserFinanceLedgerCsv);
router.get("/:id/finance-ledger", requireFinanceLedgerRead, getAdminOrganiserFinanceLedger);
router.get("/:id", requireUserRead, getUserDetails);
router.patch("/:id/status", verifyModerator, updateUserStatus);
router.patch("/:id/merchant-status", verifyModerator, updateUserMerchantStatus);
router.patch("/:id/verification", verifyModerator, updateUserVerification);
router.patch("/:id/legal-identity", verifyModerator, updateUserLegalIdentity);

module.exports = router;
