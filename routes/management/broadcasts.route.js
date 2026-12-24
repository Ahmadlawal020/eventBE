const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const {
  dispatchBroadcast,
  getBroadcasts,
} = require("../../controllers/management/broadcasts.controller");

const requireBroadcastRead = requireAdminRoles(
  [...ROLE_GROUPS.SUPER, ...ROLE_GROUPS.AUDITOR, ...ROLE_GROUPS.OPS],
  "Operations, auditor, or super administrator access required",
);
const requireBroadcastWrite = requireAdminRoles(
  ROLE_GROUPS.OPS,
  "Operations or super administrator access required to send broadcasts",
);

router.use(verifyAdmin);
router.get("/", requireBroadcastRead, getBroadcasts);
router.post("/", requireBroadcastWrite, dispatchBroadcast);

module.exports = router;
