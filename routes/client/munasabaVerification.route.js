const express = require("express");
const router = express.Router();
const verifyJWT = require("../../middleware/verifyJWT");
const {
  requestMunasabaVerification,
  getMunasabaVerificationStatus,
  uploadOrganiserVerificationAttachment,
  getOrganiserVerificationAttachmentUrl,
  deleteOrganiserVerificationAttachment,
} = require("../../controllers/client/munasabaVerification.controller");

router.use(verifyJWT);
router.post("/:type/:id/request", requestMunasabaVerification);
router.post("/:type/:id/attachments", uploadOrganiserVerificationAttachment);
router.get("/:type/:id/attachments/:attachmentId", getOrganiserVerificationAttachmentUrl);
router.delete("/:type/:id/attachments/:attachmentId", deleteOrganiserVerificationAttachment);
router.get("/:type/:id", getMunasabaVerificationStatus);

module.exports = router;
