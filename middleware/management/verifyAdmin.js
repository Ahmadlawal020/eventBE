const mongoose = require("mongoose");
const verifyJWT = require("../verifyJWT");
const Staff = require("../../models/management/staff.schema");
const { activeStaff, isOwner } = require("../../services/management/geographicPolicy");

const ADMIN_ROLES = [
  "admin",
  "super_admin",
  "superadmin",
  "compliance_auditor",
  "auditor",
  "finance_admin",
  "finance_manager",
  "finance",
  "finance_ops",
  "moderator",
  "marketplace_ops",
  "operations_admin",
  "support_admin",
  "support",
];

const ROLE_GROUPS = {
  SUPER: ["admin", "super_admin", "superadmin"],
  AUDITOR: ["compliance_auditor", "auditor"],
  FINANCE_MANAGER: ["admin", "super_admin", "superadmin", "finance_admin", "finance_manager", "finance"],
  FINANCE_ALL: [
    "admin",
    "super_admin",
    "superadmin",
    "finance_admin",
    "finance_manager",
    "finance",
    "finance_ops",
  ],
  MODERATOR: ["admin", "super_admin", "superadmin", "moderator"],
  OPS: ["admin", "super_admin", "superadmin", "marketplace_ops", "operations_admin"],
  SUPPORT: ["admin", "super_admin", "superadmin", "support_admin", "support"],
};

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const BACKGROUND_POLL_PATHS = new Set([
  "/dashboard/notifications",
  "/geography/context",
  "/payments/operations",
  "/payments/alerts",
]);

// Owner-only governance prefixes can never be granted via pageOverrides.
const OWNER_ONLY_PREFIXES = new Set([
  "staff",
  "settings",
  "audit-logs",
  "event-settings",
  "event-center-settings",
]);

// Maps /api/admin/* request paths (relative to /api/admin) to frontend routePaths
// so per-staff pageOverrides are enforced on the server as well as the UI.
const API_ROUTE_MAP = [
  ["/dashboard/overview", ["/super-admin-overview"]],
  ["/dashboard/analytics", ["/super-admin-overview"]],
  ["/payments/venue-payouts", ["/payouts"]],
  ["/payments/event-payouts", ["/payouts"]],
  ["/payments/paystack-balance", ["/payouts"]],
  ["/payments", ["/ledgers-reports", "/finance-overview"]],
  ["/platform-fees", ["/fees-commissions"]],
  ["/payout-settings", ["/payout-settings"]],
  ["/refund-settings", ["/refund-settings"]],
  ["/paystack-settings", ["/paystack-settings"]],
  ["/referrals", ["/referrals-affiliates"]],
  ["/refunds", ["/refunds-chargebacks"]],
  ["/event-center-refunds", ["/event-center-refunds"]],
  ["/event-center-reschedules", ["/event-center-reschedules"]],
  ["/kyc", ["/kyc"]],
  ["/munasaba-verification", ["/munasaba-verification"]],
  ["/reviews", ["/content-moderation"]],
  ["/merchants", ["/merchants-overview", "/merchants", "/merchant-sales"]],
  ["/users", ["/users"]],
  ["/content-moderation", ["/content-moderation"]],
  ["/reports", ["/incident-reports"]],
  ["/broadcasts", ["/broadcasts"]],
  ["/support", ["/customer-support-ticket", "/customer-messages"]],
  ["/transfers", ["/event-ticket-transfers", "/event-center-ticket-transfers"]],
  ["/co-organisers", ["/event-staff-and-co-organisers", "/event-center-staff-and-co-organisers"]],
  ["/bookings/calendar", ["/venue-calendar"]],
  ["/bookings", ["/event-bookings", "/event-center-booking"]],
  ["/tickets/gate-overview", ["/gate-operations"]],
  ["/tickets/manual-checkin", ["/gate-operations"]],
  ["/tickets", ["/event-ticket"]],
  ["/listings", ["/event-directory", "/event-center-directory", "/event-overview", "/event-center-overview"]],
];

function evaluatePageOverride(staff, adminRelativePath) {
  if (!staff || isOwner(staff)) return { denied: false, granted: false };
  const overrides = Array.isArray(staff.pageOverrides) ? staff.pageOverrides : [];
  if (!overrides.length) return { denied: false, granted: false };

  const firstSegment = (adminRelativePath || "").split("/")[1] || "";
  if (OWNER_ONLY_PREFIXES.has(firstSegment)) return { denied: false, granted: false };

  const matched = API_ROUTE_MAP.find(
    ([prefix]) => adminRelativePath === prefix || adminRelativePath.startsWith(prefix + "/"),
  );
  if (!matched) return { denied: false, granted: false };

  const [, candidateRoutes] = matched;
  const relevant = candidateRoutes
    .map((routePath) => overrides.find((o) => o.routePath === routePath))
    .filter(Boolean);
  if (!relevant.length) return { denied: false, granted: false };

  if (relevant.some((o) => o.allowed === true)) return { denied: false, granted: true };
  if (relevant.length === candidateRoutes.length && relevant.every((o) => o.allowed === false)) {
    return { denied: true, granted: false };
  }
  return { denied: false, granted: false };
}

function isAuditorOnly(staff) {
  const roles = staff?.roles || [];
  if (roles.some((r) => ROLE_GROUPS.SUPER.includes(r))) return false;
  return roles.some((r) => ROLE_GROUPS.AUDITOR.includes(r));
}

function requireAdminRoles(allowedRoles, message = "Insufficient administrator permissions") {
  const allowOwnerOnly = allowedRoles.every((r) => ROLE_GROUPS.SUPER.includes(r));
  return (req, res, next) => {
    const isRead = READ_METHODS.has(req.method);
    if (!allowOwnerOnly && req.hasPageGrant && isRead) return next();
    const roles = req.managementStaff?.roles || req.user?.roles || [];
    if (!roles.some((role) => allowedRoles.includes(role))) {
      return res.status(403).json({ success: false, message });
    }
    next();
  };
}

const verifyAdmin = [
  (req, res, next) => (req.managementStaff ? next() : verifyJWT(req, res, next)),
  async (req, res, next) => {
    try {
      const fullUrl = req.originalUrl ? req.originalUrl.split("?")[0] : "";
      const adminRelPath = fullUrl.startsWith("/api/admin")
        ? fullUrl.slice("/api/admin".length)
        : req.baseUrl?.startsWith("/api/admin")
          ? req.baseUrl.slice("/api/admin".length) + (req.path === "/" ? "" : req.path)
          : req.path || "";

      let staff = req.managementStaff;
      if (!staff) {
        staff = await Staff.findById(req.user?.id).select("-password -refreshToken").lean();
        if (!activeStaff(staff) || !staff.roles?.some((role) => ADMIN_ROLES.includes(role))) {
          return res.status(403).json({ success: false, message: "Active admin access required" });
        }
        req.managementStaff = staff;
        req.user = { ...req.user, roles: staff.roles };

        const isBackgroundPoll =
          BACKGROUND_POLL_PATHS.has(adminRelPath) ||
          req.headers?.["x-background-poll"] === "1";
        // Throttle lastActiveAt updates to once per minute for true idle-timeout tracking.
        if (!isBackgroundPoll && mongoose.connection.readyState === 1 && staff._id) {
          const lastMs = staff.lastActiveAt ? new Date(staff.lastActiveAt).getTime() : 0;
          if (!lastMs || Date.now() - lastMs > 60 * 1000) {
            Staff.updateOne({ _id: staff._id }, { $set: { lastActiveAt: new Date() } }).catch(() => {});
          }
        }
      }

      if (isAuditorOnly(staff) && !READ_METHODS.has(req.method)) {
        return res.status(403).json({
          success: false,
          code: "READ_ONLY_ROLE",
          message: "Compliance auditor accounts have read-only access.",
        });
      }

      const overrideResult = evaluatePageOverride(staff, adminRelPath);
      if (overrideResult.denied) {
        return res.status(403).json({
          success: false,
          code: "PAGE_OVERRIDE_DENIED",
          message: "Access to this module has been disabled by an administrator override.",
        });
      }
      // Custom page overrides grant read visibility only — never elevate into write/approval mutations.
      if (overrideResult.granted && READ_METHODS.has(req.method)) {
        req.hasPageGrant = true;
      }

      next();
    } catch (error) {
      next(error);
    }
  },
];

module.exports = verifyAdmin;
module.exports.ADMIN_ROLES = ADMIN_ROLES;
module.exports.ROLE_GROUPS = ROLE_GROUPS;
module.exports.READ_METHODS = READ_METHODS;
module.exports.BACKGROUND_POLL_PATHS = BACKGROUND_POLL_PATHS;
module.exports.requireAdminRoles = requireAdminRoles;
module.exports.evaluatePageOverride = evaluatePageOverride;
module.exports.isAuditorOnly = isAuditorOnly;
