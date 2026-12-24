const { getPlatformSettings } = require("../services/platformSettings.service");
const { evaluateClientVersion } = require("../services/appVersionPolicy.service");

function readHeader(req, name) {
  if (!req) return "";
  if (typeof req.get === "function") {
    return req.get(name) || "";
  }
  const headers = req.headers || {};
  return headers[name.toLowerCase()] || headers[name] || "";
}

function isExemptPath(reqPath = "") {
  return (
    reqPath === "/health" ||
    reqPath === "/admin" ||
    reqPath.startsWith("/admin/") ||
    reqPath.startsWith("/webhooks/") ||
    reqPath === "/platform-config" ||
    reqPath.startsWith("/platform-config/") ||
    reqPath === "/maps" ||
    reqPath.startsWith("/maps/")
  );
}

// Rejects mobile API traffic with HTTP 426 Upgrade Required when the client's
// reported version is below the configured minimum version and the grace-period
// deadline has passed (or no deadline is configured).
module.exports = async function appVersionGate(req, res, next) {
  if (isExemptPath(req.path)) {
    return next();
  }

  const platform = String(readHeader(req, "x-app-platform")).trim().toLowerCase();
  const clientVersion = String(readHeader(req, "x-app-version")).trim();

  if (!platform || !clientVersion || (platform !== "ios" && platform !== "android")) {
    return next();
  }

  const headerAppId = String(readHeader(req, "x-app-id")).trim().toLowerCase();
  const appId =
    headerAppId === "merchant" ||
    (!headerAppId && typeof req.path === "string" && req.path.startsWith("/merchant"))
      ? "merchant"
      : "munasaba";

  try {
    const settings = await getPlatformSettings();
    const evaluation = evaluateClientVersion({
      appId,
      platform,
      clientVersion,
      settings,
    });

    if (evaluation.blocked === true) {
      return res.status(426).json({
        success: false,
        code: "APP_UPDATE_REQUIRED",
        message: "This version of the app is out of date. Please update to continue.",
        data: evaluation,
      });
    }

    return next();
  } catch (error) {
    return next(error);
  }
};
