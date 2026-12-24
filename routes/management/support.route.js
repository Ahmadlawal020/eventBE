const {
  dispatchBroadcast,
  getBroadcasts,
} = require("../../controllers/management/broadcasts.controller");
const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const {
  getConversations,
  getConversationMessages,
  sendReply,
} = require("../../controllers/management/support.controller");

const requireConversationRead = requireAdminRoles(
  [...ROLE_GROUPS.SUPER, ...ROLE_GROUPS.AUDITOR, ...ROLE_GROUPS.SUPPORT, ...ROLE_GROUPS.MODERATOR],
  "Support, moderator, or auditor access required",
);
const requireSupportReply = requireAdminRoles(
  ROLE_GROUPS.SUPPORT,
  "Customer support access required to reply to support tickets",
);
const requireBroadcastRead = requireAdminRoles(
  [...ROLE_GROUPS.SUPER, ...ROLE_GROUPS.AUDITOR, ...ROLE_GROUPS.OPS],
  "Operations, auditor, or super administrator access required",
);
const requireBroadcastWrite = requireAdminRoles(
  ROLE_GROUPS.OPS,
  "Operations or super administrator access required to send broadcasts",
);

router.use(verifyAdmin);

router.get("/conversations", requireConversationRead, getConversations);
router.get("/:id/messages", requireConversationRead, getConversationMessages);
router.post("/:id/reply", requireSupportReply, sendReply);
router.get("/broadcasts", requireBroadcastRead, getBroadcasts);
router.post("/broadcast", requireBroadcastWrite, dispatchBroadcast);

module.exports = router;
