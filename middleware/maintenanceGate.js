const { getPlatformSettings } = require("../services/platformSettings.service");

// Blocks public/client API traffic when emergency maintenance mode is active,
// while keeping admin governance (/api/admin/*), health checks, and payment
// provider webhooks operational.
module.exports = async function maintenanceGate(req, res, next) {
  if (
    req.path === "/health" ||
    req.path.startsWith("/admin/") ||
    req.path === "/admin" ||
    req.path.startsWith("/webhooks/")
  ) {
    return next();
  }

  try {
    const settings = await getPlatformSettings();
    if (settings.maintenanceMode === true) {
      return res.status(503).json({
        success: false,
        code: "MAINTENANCE_MODE",
        message:
          "The platform is currently undergoing scheduled maintenance. Please try again shortly.",
      });
    }
    return next();
  } catch (error) {
    return next(error);
  }
};
