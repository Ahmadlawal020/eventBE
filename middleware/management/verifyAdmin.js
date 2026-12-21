const mongoose = require("mongoose");
const verifyJWT = require("../verifyJWT");
const Staff = require("../../models/management/staff.schema");
const { activeStaff, isOwner } = require("../../services/management/geographicPolicy");

const ADMIN_ROLES = [
  "admin",
  "super_admin",
  "superadmin",
  "support_admin",
  "support",
  "finance_admin",
  "finance",
  "moderator",
];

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
  ["/payments/venue-payouts", ["/payouts"]],
  ["/payments/event-payouts", ["/payouts"]],
  ["/payments/paystack-balance", ["/payouts"]],
  ["/payments", ["/ledgers-reports", "/finance-overview"]],
  ["/platform-fees", ["/fees-commissions"]],
  ["/referrals", ["/referrals-affiliates"]],
  ["/refunds", ["/refunds-chargebacks"]],
  ["/event-center-refunds", ["/event-center-refunds"]],
  ["/event-center-reschedules", ["/event-center-reschedules"]],
  ["/kyc", ["/kyc"]],
  ["/munasaba-verification", ["/munasaba-verification"]],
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

function requireAdminRoles(allowedRoles, message = "Insufficient administrator permissions") {
  const allowOwnerOnly = allowedRoles.every((r) =>
    ["admin", "super_admin", "superadmin"].includes(r),
  );
  return (req, res, next) => {
    if (!allowOwnerOnly && req.hasPageGrant) return next();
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
      let staff = req.managementStaff;
      if (!staff) {
        staff = await Staff.findById(req.user?.id).select("-password -refreshToken").lean();
        if (!activeStaff(staff) || !staff.roles?.some((role) => ADMIN_ROLES.includes(role))) {
          return res.status(403).json({ success: false, message: "Active admin access required" });
        }
        req.managementStaff = staff;
        req.user = { ...req.user, roles: staff.roles };

        // Throttle lastActiveAt updates to once per minute for true idle-timeout tracking.
        if (mongoose.connection.readyState === 1 && staff._id) {
          const lastMs = staff.lastActiveAt ? new Date(staff.lastActiveAt).getTime() : 0;
          if (!lastMs || Date.now() - lastMs > 60 * 1000) {
            Staff.updateOne({ _id: staff._id }, { $set: { lastActiveAt: new Date() } }).catch(() => {});
          }
        }
      }

      const fullUrl = req.originalUrl ? req.originalUrl.split("?")[0] : "";
      const adminRelPath = fullUrl.startsWith("/api/admin")
        ? fullUrl.slice("/api/admin".length)
        : req.baseUrl?.startsWith("/api/admin")
          ? req.baseUrl.slice("/api/admin".length) + (req.path === "/" ? "" : req.path)
          : req.path || "";

      const overrideResult = evaluatePageOverride(staff, adminRelPath);
      if (overrideResult.denied) {
        return res.status(403).json({
          success: false,
          code: "PAGE_OVERRIDE_DENIED",
          message: "Access to this module has been disabled by an administrator override.",
        });
      }
      if (overrideResult.granted) {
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
module.exports.requireAdminRoles = requireAdminRoles;
module.exports.evaluatePageOverride = evaluatePageOverride;
