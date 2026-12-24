const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const {
  getMerchantOverview,
  listMerchants,
  getMerchantDetail,
  updateMerchantStatus,
  updateMerchantProfile,
  listMerchantSales,
  exportMerchantSalesCsv,
} = require("../../controllers/management/merchants.controller");

const requireMerchantSalesRead = requireAdminRoles(
  [...ROLE_GROUPS.FINANCE_ALL, ...ROLE_GROUPS.AUDITOR, ...ROLE_GROUPS.OPS],
  "Finance, operations, or auditor access required to view merchant sales",
);
const requireMerchantSalesExport = requireAdminRoles(
  [...ROLE_GROUPS.FINANCE_ALL, ...ROLE_GROUPS.AUDITOR],
  "Finance or auditor access required to export merchant sales",
);
const requireMerchantStatusAccess = requireAdminRoles(
  ROLE_GROUPS.MODERATOR,
  "Moderator or administrator access required to change merchant status",
);
const requireMerchantProfileAccess = requireAdminRoles(
  [...ROLE_GROUPS.MODERATOR, ...ROLE_GROUPS.OPS],
  "Moderator or operations access required to edit merchant profiles",
);

router.get("/overview", verifyAdmin, getMerchantOverview);
router.get("/sales/export.csv", verifyAdmin, requireMerchantSalesExport, exportMerchantSalesCsv);
router.get("/sales", verifyAdmin, requireMerchantSalesRead, listMerchantSales);
router.get("/", verifyAdmin, listMerchants);
router.get("/:id", verifyAdmin, getMerchantDetail);
router.patch(
  "/:id/status",
  verifyAdmin,
  requireMerchantStatusAccess,
  updateMerchantStatus,
);
router.patch(
  "/:id/profile",
  verifyAdmin,
  requireMerchantProfileAccess,
  updateMerchantProfile,
);

module.exports = router;
