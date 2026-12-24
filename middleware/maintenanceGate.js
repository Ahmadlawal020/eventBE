const { getPlatformSettings } = require("../services/platformSettings.service");
const { evaluateMaintenanceRequest } = require("../services/maintenancePolicy.service");

// Enforces global (full or ticket-safe) and scoped maintenance rules on client
// API traffic while keeping admin governance, health checks, payment webhooks,
// maps, and /platform-config operational.
module.exports = async function maintenanceGate(req, res, next) {
  try {
    const settings = await getPlatformSettings();
    const result = evaluateMaintenanceRequest({
      method: req.method || "GET",
      reqPath: req.path,
      body: req.body,
      settings,
    });

    if (result.blocked) {
      return res.status(503).json({
        success: false,
        code: "MAINTENANCE_MODE",
        scope: result.scope,
        message: result.message,
        data: {
          globalMode: result.globalMode,
          scope: result.scope,
          message: result.message,
          estimatedEndTime: result.estimatedEndTime,
        },
      });
    }

    return next();
  } catch (error) {
    return next(error);
  }
};
