const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const { requireAdminRoles, ROLE_GROUPS } = verifyAdmin;
const {
  getStaffMembers,
  getStaffById,
  updateStaffProfile,
  inviteStaff,
  updateStaffRole,
  updateStaffStatus,
  updateStaffPassword,
  getStaffActivity,
  deleteStaff,
} = require("../../controllers/management/staff.controller");

const requireStaffRead = requireAdminRoles(
  [...ROLE_GROUPS.SUPER, ...ROLE_GROUPS.AUDITOR],
  "Super administrator or auditor access required",
);
const requireStaffWrite = requireAdminRoles(
  ROLE_GROUPS.SUPER,
  "Super administrator access required",
);

router.use(verifyAdmin);

router.get("/", requireStaffRead, getStaffMembers);
router.post("/invite", requireStaffWrite, inviteStaff);
router.get("/:id", requireStaffRead, getStaffById);
router.patch("/:id", requireStaffWrite, updateStaffProfile);
router.patch("/:id/roles", requireStaffWrite, updateStaffRole);
router.patch("/:id/status", requireStaffWrite, updateStaffStatus);
router.patch("/:id/password", requireStaffWrite, updateStaffPassword);
router.get("/:id/activity", requireStaffRead, getStaffActivity);
router.delete("/:id", requireStaffWrite, deleteStaff);

module.exports = router;
