const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const verifyModerator = require("../../middleware/management/verifyModerator");
const {
  listVerificationRequests,
  getVerificationDetails,
  updateMeetingAndDossier,
  uploadVerificationDossierAttachment,
  getVerificationAttachmentUrl,
  deleteVerificationDossierAttachment,
  decideVerification,
} = require("../../controllers/management/munasabaVerification.controller");

const requireVerificationRead = requireAdminRoles(
  [...ROLE_GROUPS.SUPER, ...ROLE_GROUPS.AUDITOR, ...ROLE_GROUPS.MODERATOR, ...ROLE_GROUPS.OPS],
  "Moderator, operations, or auditor access required",
);

router.use(verifyAdmin);
router.get("/", requireVerificationRead, listVerificationRequests);
router.get("/:type/:id", requireVerificationRead, getVerificationDetails);
router.patch("/:type/:id/meeting", verifyModerator, updateMeetingAndDossier);
router.post("/:type/:id/attachments", verifyModerator, uploadVerificationDossierAttachment);
router.get("/:type/:id/attachments/:attachmentId", requireVerificationRead, getVerificationAttachmentUrl);
router.delete("/:type/:id/attachments/:attachmentId", verifyModerator, deleteVerificationDossierAttachment);
router.put("/:type/:id/decision", verifyModerator, decideVerification);

module.exports = router;
