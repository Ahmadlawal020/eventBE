const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const verifyModerator = require("../../middleware/management/verifyModerator");
const {
  listVerificationRequests,
  getVerificationDetails,
  updateMeetingAndDossier,
  decideVerification,
} = require("../../controllers/management/munasabaVerification.controller");

router.use(verifyAdmin, verifyModerator);
router.get("/", listVerificationRequests);
router.get("/:type/:id", getVerificationDetails);
router.patch("/:type/:id/meeting", updateMeetingAndDossier);
router.put("/:type/:id/decision", decideVerification);

module.exports = router;
