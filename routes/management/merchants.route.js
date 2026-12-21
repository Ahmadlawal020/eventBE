const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles } = verifyAdmin;
const {
  getMerchantOverview,
  listMerchants,
  getMerchantDetail,
  updateMerchantStatus,
  updateMerchantProfile,
  listMerchantSales,
  exportMerchantSalesCsv,
} = require("../../controllers/management/merchants.controller");

const requireMerchantModerationAccess = requireAdminRoles(
  ["admin", "super_admin", "superadmin", "moderator"],
  "Moderator or administrator access required to change merchant status",
);

router.get("/overview", verifyAdmin, getMerchantOverview);
router.get("/sales/export.csv", verifyAdmin, exportMerchantSalesCsv);
router.get("/sales", verifyAdmin, listMerchantSales);
router.get("/", verifyAdmin, listMerchants);
router.get("/:id", verifyAdmin, getMerchantDetail);
router.patch(
  "/:id/status",
  verifyAdmin,
  requireMerchantModerationAccess,
  updateMerchantStatus,
);
router.patch(
  "/:id/profile",
  verifyAdmin,
  requireMerchantModerationAccess,
  updateMerchantProfile,
);

module.exports = router;
