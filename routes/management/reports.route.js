const router = require("express").Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const verifyModerator = require("../../middleware/management/verifyModerator");
const controller = require("../../controllers/management/reports.controller");

router.use(verifyAdmin, verifyModerator);

router.get("/", controller.listReports);
router.get("/:id", controller.getReportDetail);
router.patch("/:id", controller.updateReport);
router.post("/:id/suspend-listing", controller.suspendReportedListing);

module.exports = router;
