const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

module.exports = (req, res, next) => {
  const isRead = READ_METHODS.has(req.method);
  if (req.hasPageGrant && isRead) return next();
  const roles = req.managementStaff?.roles || req.user?.roles || [];
  const allowed = ["admin", "superadmin", "super_admin", "moderator"];
  if (isRead && roles.some((role) => ["compliance_auditor", "auditor"].includes(role))) {
    return next();
  }
  if (!roles.some((role) => allowed.includes(role))) {
    return res.status(403).json({ success: false, message: "Moderator access required" });
  }
  next();
};
