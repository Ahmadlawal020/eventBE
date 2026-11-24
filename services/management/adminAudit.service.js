const AdminAuditLog = require("../../models/management/adminAuditLog.schema");
const Staff = require("../../models/management/staff.schema");

const recordAdminAction = async ({
  req = null,
  adminId = null,
  system = false,
  action,
  targetType,
  targetId = null,
  previousValue = null,
  newValue = null,
  metadata = {},
  session = null,
}) => {
  const resolvedAdminId = adminId || req?.user?.id || null;
  if ((!resolvedAdminId && !system) || !action || !targetType) return null;

  let actorSnapshot = {
    name: system ? "Automated System" : "",
    email: system ? "system@munasaba.internal" : "",
    roles: system ? ["system"] : [],
  };

  if (resolvedAdminId) {
    const staffCtx = req?.managementStaff || null;
    if (staffCtx && (staffCtx.email || staffCtx.firstName)) {
      actorSnapshot = {
        name: `${staffCtx.firstName || ""} ${staffCtx.surname || ""}`.trim(),
        email: staffCtx.email || "",
        roles: Array.isArray(staffCtx.roles) ? staffCtx.roles : [],
      };
    } else {
      try {
        const staffDoc = await Staff.findById(resolvedAdminId)
          .select("firstName surname email roles")
          .lean();
        if (staffDoc) {
          actorSnapshot = {
            name: `${staffDoc.firstName || ""} ${staffDoc.surname || ""}`.trim(),
            email: staffDoc.email || "",
            roles: Array.isArray(staffDoc.roles) ? staffDoc.roles : [],
          };
        }
      } catch (_) {
        // Resilient when invoked inside disconnected unit tests
      }
    }
  }

  const payload = {
    admin: resolvedAdminId,
    actorSnapshot,
    action,
    targetType,
    targetId,
    previousValue,
    newValue,
    metadata,
    ipAddress: req?.ip || "",
    userAgent:
      (typeof req?.get === "function" ? req.get("user-agent") : req?.headers?.["user-agent"]) ||
      "",
  };

  if (session) {
    const [created] = await AdminAuditLog.create([payload], { session });
    return created;
  }
  return AdminAuditLog.create(payload);
};

module.exports = {
  recordAdminAction,
};
