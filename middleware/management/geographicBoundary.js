const { isGlobal, isOwner } = require("../../services/management/geographicPolicy");

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const OWNER_ONLY_SEGMENTS = new Set([
  "staff",
  "settings",
  "audit-logs",
  "event-settings",
  "event-center-settings",
]);
const OPS_READABLE_SETTINGS = new Set(["event-settings", "event-center-settings"]);

// Fail closed for every old/new management endpoint until it has scope-aware queries.
module.exports = (req, res, next) => {
  const path = req.path || "";
  if (
    path === "/geography" || path.startsWith("/geography/") ||
    path === "/listings" || path.startsWith("/listings/") ||
    path === "/content-moderation" || path.startsWith("/content-moderation/") ||
    path === "/reports" || path.startsWith("/reports/") ||
    path === "/munasaba-verification" || path.startsWith("/munasaba-verification/") ||
    path === "/co-organisers" || path.startsWith("/co-organisers/") ||
    path === "/dashboard/notifications" ||
    path === "/search" || path.startsWith("/search/")
  ) {
    return next();
  }

  if (!isGlobal(req.managementStaff)) {
    return res.status(403).json({
      success: false,
      code: "REGIONAL_WORKSPACE_REQUIRED",
      message: "Use the regional workspace. This module requires unrestricted platform access.",
    });
  }

  const firstSegment = path.split("/")[1] || "";
  if (OWNER_ONLY_SEGMENTS.has(firstSegment) && !isOwner(req.managementStaff)) {
    const roles = req.managementStaff?.roles || [];
    const isRead = READ_METHODS.has(req.method);
    const auditorCanRead = isRead && roles.some((r) => ["compliance_auditor", "auditor"].includes(r));
    const opsCanRead =
      isRead &&
      OPS_READABLE_SETTINGS.has(firstSegment) &&
      roles.some((r) => ["marketplace_ops", "operations_admin"].includes(r));
    if (!auditorCanRead && !opsCanRead) {
      return res.status(403).json({ success: false, message: "Global administrator access required" });
    }
  }

  next();
};
