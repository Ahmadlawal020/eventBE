const router = require("express").Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const verifyModerator = require("../../middleware/management/verifyModerator");
const controller = require("../../controllers/management/reports.controller");

const requireReportsRead = requireAdminRoles(
  [
    ...ROLE_GROUPS.SUPER,
    ...ROLE_GROUPS.AUDITOR,
    ...ROLE_GROUPS.MODERATOR,
    ...ROLE_GROUPS.OPS,
    ...ROLE_GROUPS.SUPPORT,
  ],
  "Administrator access required to view safety reports",
);

router.use(verifyAdmin);

router.get("/", requireReportsRead, controller.listReports);
router.get("/:id", requireReportsRead, controller.getReportDetail);
router.patch("/:id", verifyModerator, controller.updateReport);
router.post("/:id/suspend-listing", verifyModerator, controller.suspendReportedListing);

module.exports = router;
