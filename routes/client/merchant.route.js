const express = require("express");
const router = express.Router();
const verifyJWT = require("../../middleware/verifyJWT");
const requireMerchant = require("../../middleware/requireMerchant");
const validateRequest = require("../../middleware/validateRequest");
const limits = require("../../middleware/eventSecurityLimits");
const {
  merchantEventSaleSchema,
  merchantVenueQuoteSchema,
  merchantVenueSaleSchema,
} = require("../../utils/merchantValidationSchemas");
const {
  getMerchantListings,
  getMerchantDiscoveryHome,
  getMerchantEventById,
  getMerchantVenueById,
  lookupCustomerByEmail,
  quoteMerchantEventSale,
  createMerchantEventSale,
  getMerchantEventSaleStatus,
  verifyMerchantEventSale,
  quoteMerchantVenueSale,
  createMerchantVenueSale,
  verifyMerchantVenueSale,
  getMerchantSales,
  getMerchantEventSaleDetail,
  getMerchantVenueSaleDetail,
  getMerchantDashboard,
} = require("../../controllers/client/merchantSales.controller");

router.use(verifyJWT, requireMerchant);

// Catalogue & customer lookup
router.get("/listings", getMerchantListings);
router.get("/discovery/home", getMerchantDiscoveryHome);
router.get("/events/:id", getMerchantEventById);
router.get("/venues/:id", getMerchantVenueById);
router.get(
  "/venues/:eventCenterId/reviews",
  require("../../controllers/client/venueReview.controller").public,
);
router.get("/customers/lookup", lookupCustomerByEmail);

// Event ticket sales
router.post("/sales/events/quote", limits.quote, quoteMerchantEventSale);
router.post(
  "/sales/events",
  limits.checkout,
  validateRequest(merchantEventSaleSchema),
  createMerchantEventSale,
);
router.get("/sales/events/status/:reference", getMerchantEventSaleStatus);
router.get("/sales/events/verify/:reference", verifyMerchantEventSale);
router.get("/sales/events/:bookingId", getMerchantEventSaleDetail);

// Venue (Event Center) sales
router.post(
  "/sales/venues/quote",
  limits.quote,
  validateRequest(merchantVenueQuoteSchema),
  quoteMerchantVenueSale,
);
router.post(
  "/sales/venues",
  limits.checkout,
  validateRequest(merchantVenueSaleSchema),
  createMerchantVenueSale,
);
router.get("/sales/venues/verify/:reference", verifyMerchantVenueSale);
router.get("/sales/venues/:bookingId", getMerchantVenueSaleDetail);

// Unified sales feed & dashboard
router.get("/sales", getMerchantSales);
router.get("/dashboard", getMerchantDashboard);

// Listing reports (merchant scope)
router.get(
  "/reports/status",
  require("../../controllers/client/listingReport.controller").getMyReportStatus,
);
router.post(
  "/reports",
  limits.report,
  require("../../controllers/client/listingReport.controller").submitMerchantReport,
);

module.exports = router;
