const GLOBAL_MODES = ["none", "tickets_only", "full"];
const SCOPE_KEYS = ["ticketSales", "venueBookings", "newListings", "ticketTransfers"];

const DEFAULT_MAINTENANCE_SCOPES = Object.freeze({
  ticketSales: false,
  venueBookings: false,
  newListings: false,
  ticketTransfers: false,
});

const DEFAULT_MAINTENANCE_CONFIG = Object.freeze({
  globalMode: "none",
  scopes: DEFAULT_MAINTENANCE_SCOPES,
  message: "",
  estimatedEndTime: null,
});

const GLOBAL_DEFAULT_MESSAGES = Object.freeze({
  tickets_only:
    "We are performing brief maintenance. Existing tickets remain accessible.",
  full:
    "The platform is currently undergoing scheduled maintenance. Please try again shortly.",
});

const SCOPE_DEFAULT_MESSAGES = Object.freeze({
  ticketSales:
    "Event ticket sales are temporarily paused for maintenance. Existing tickets still work normally.",
  venueBookings:
    "Venue bookings are temporarily paused for maintenance. Existing bookings still work normally.",
  newListings:
    "Creating or publishing new listings is temporarily paused for maintenance.",
  ticketTransfers:
    "Ticket transfers and refund requests are temporarily paused for maintenance.",
});

const PUBLISH_STATUSES = new Set(["PUBLISHED", "PENDING_REVIEW", "SUBMITTED", "ACTIVE"]);

function serializeEndTime(value) {
  if (value === null || value === undefined || value === "") return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function normalizeMaintenanceConfig(settings) {
  const raw =
    settings?.maintenanceConfig && typeof settings.maintenanceConfig === "object"
      ? settings.maintenanceConfig
      : {};
  const rawScopes = raw.scopes && typeof raw.scopes === "object" ? raw.scopes : {};

  let globalMode = GLOBAL_MODES.includes(raw.globalMode) ? raw.globalMode : "none";
  // Backwards compatibility with legacy boolean maintenanceMode flag
  if (globalMode === "none" && settings?.maintenanceMode === true) {
    globalMode = "full";
  }

  return {
    globalMode,
    scopes: {
      ticketSales: Boolean(rawScopes.ticketSales),
      venueBookings: Boolean(rawScopes.venueBookings),
      newListings: Boolean(rawScopes.newListings),
      ticketTransfers: Boolean(rawScopes.ticketTransfers),
    },
    message: typeof raw.message === "string" ? raw.message.trim().slice(0, 240) : "",
    estimatedEndTime: serializeEndTime(raw.estimatedEndTime),
  };
}

function validateMaintenanceConfigInput(input, existingSettings) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { error: "maintenanceConfig must be an object.", value: null };
  }

  const base = normalizeMaintenanceConfig(existingSettings);

  let globalMode = base.globalMode;
  if (input.globalMode !== undefined) {
    if (!GLOBAL_MODES.includes(input.globalMode)) {
      return {
        error: `globalMode must be one of: ${GLOBAL_MODES.join(", ")}.`,
        value: null,
      };
    }
    globalMode = input.globalMode;
  }

  const scopes = { ...base.scopes };
  if (input.scopes !== undefined) {
    if (!input.scopes || typeof input.scopes !== "object" || Array.isArray(input.scopes)) {
      return { error: "maintenanceConfig.scopes must be an object.", value: null };
    }
    for (const key of Object.keys(input.scopes)) {
      if (!SCOPE_KEYS.includes(key)) {
        return { error: `Unknown maintenance scope "${key}".`, value: null };
      }
      if (typeof input.scopes[key] !== "boolean") {
        return {
          error: `maintenanceConfig.scopes.${key} must be a boolean.`,
          value: null,
        };
      }
      scopes[key] = input.scopes[key];
    }
  }

  let message = base.message;
  if (input.message !== undefined) {
    if (typeof input.message !== "string") {
      return { error: "maintenanceConfig.message must be a string.", value: null };
    }
    const trimmed = input.message.trim();
    if (trimmed.length > 240) {
      return {
        error: "maintenanceConfig.message must be 240 characters or fewer.",
        value: null,
      };
    }
    message = trimmed;
  }

  let estimatedEndTime = base.estimatedEndTime;
  if (input.estimatedEndTime !== undefined) {
    if (input.estimatedEndTime === null || input.estimatedEndTime === "") {
      estimatedEndTime = null;
    } else {
      const parsedMs = Date.parse(String(input.estimatedEndTime));
      if (Number.isNaN(parsedMs)) {
        return {
          error: "maintenanceConfig.estimatedEndTime must be a valid date.",
          value: null,
        };
      }
      estimatedEndTime = new Date(parsedMs).toISOString();
    }
  }

  return {
    error: null,
    value: {
      globalMode,
      scopes,
      message,
      estimatedEndTime,
    },
  };
}

function normalizePath(reqPath = "") {
  const cleaned = String(reqPath || "").split("?")[0];
  if (cleaned.length > 1 && cleaned.endsWith("/")) {
    return cleaned.slice(0, -1);
  }
  return cleaned;
}

function isExemptFromAllMaintenance(reqPath = "") {
  const p = normalizePath(reqPath);
  return (
    p === "/health" ||
    p === "/admin" ||
    p.startsWith("/admin/") ||
    p.startsWith("/webhooks/") ||
    p === "/platform-config" ||
    p.startsWith("/platform-config/") ||
    p === "/maps" ||
    p.startsWith("/maps/")
  );
}

function isAllowedDuringTicketSafeMaintenance(method = "GET", reqPath = "") {
  const m = String(method || "GET").toUpperCase();
  const p = normalizePath(reqPath);

  if (m === "GET") {
    if (
      p === "/tickets" ||
      p.startsWith("/tickets/") ||
      p === "/user-event-tickets" ||
      p.startsWith("/user-event-tickets/") ||
      p === "/ticket-export" ||
      p.startsWith("/ticket-export/") ||
      p === "/event-bookings/my-bookings" ||
      p.startsWith("/event-bookings/status/") ||
      p.startsWith("/event-bookings/verify/") ||
      p === "/event-center-tickets/my-tickets" ||
      p.startsWith("/event-center-tickets/verify/") ||
      /^\/event-center-tickets\/[^/]+$/.test(p) ||
      p.startsWith("/payments/verify/") ||
      p.startsWith("/user-info/") ||
      p === "/merchant/sales" ||
      p.startsWith("/merchant/sales/events/") ||
      p.startsWith("/merchant/sales/venues/")
    ) {
      return true;
    }
    return false;
  }

  if (m === "POST") {
    if (
      p === "/event-center-tickets/verify-ticket" ||
      p === "/event-center-tickets/validate" ||
      p === "/auth/login" ||
      p === "/auth/refresh" ||
      p === "/auth/google" ||
      p === "/auth/apple" ||
      p === "/auth/check" ||
      p === "/merchant/auth/login" ||
      p === "/merchant/auth/refresh" ||
      p === "/merchant/auth/google" ||
      p === "/merchant/auth/apple"
    ) {
      return true;
    }
  }

  return false;
}

function isPublishAttempt(body) {
  if (!body || typeof body !== "object") return false;
  if (body.isPublished === true) return true;
  if (typeof body.status === "string" && PUBLISH_STATUSES.has(body.status.trim().toUpperCase())) {
    return true;
  }
  return false;
}

function matchScopedMaintenance({ method = "GET", reqPath = "", body, scopes }) {
  if (!scopes || typeof scopes !== "object") return null;
  const m = String(method || "GET").toUpperCase();
  const p = normalizePath(reqPath);

  if (scopes.ticketSales && m === "POST") {
    if (
      p === "/event-bookings" ||
      p === "/event-bookings/quote" ||
      p === "/merchant/sales/events" ||
      p === "/merchant/sales/events/quote"
    ) {
      return "ticketSales";
    }
  }

  if (scopes.venueBookings && m === "POST") {
    if (
      p === "/event-center-tickets" ||
      p === "/merchant/sales/venues" ||
      p === "/merchant/sales/venues/quote" ||
      p === "/manual-venue-bookings" ||
      /^\/event-centers\/[^/]+\/manual-bookings$/.test(p)
    ) {
      return "venueBookings";
    }
  }

  if (scopes.newListings) {
    if (m === "POST" && (p === "/events" || p === "/event-centers")) {
      return "newListings";
    }
    if (
      m === "PATCH" &&
      /^\/(?:events|event-centers)\/[^/]+$/.test(p) &&
      isPublishAttempt(body)
    ) {
      return "newListings";
    }
  }

  if (scopes.ticketTransfers && m === "POST") {
    if (
      p === "/ticket-transfer" ||
      p.startsWith("/ticket-transfer/") ||
      p === "/event-refunds" ||
      p.startsWith("/event-refunds/") ||
      p === "/event-center-refunds" ||
      p.startsWith("/event-center-refunds/")
    ) {
      return "ticketTransfers";
    }
  }

  return null;
}

function evaluateMaintenanceRequest({ method = "GET", reqPath = "", body, settings }) {
  if (isExemptFromAllMaintenance(reqPath)) {
    return { blocked: false };
  }

  const config = normalizeMaintenanceConfig(settings);

  // Scoped pauses apply even when globalMode is tickets_only (e.g. if an allowlisted route is scoped)
  if (config.globalMode === "full") {
    return {
      blocked: true,
      code: "MAINTENANCE_MODE",
      scope: "global",
      globalMode: "full",
      message: config.message || GLOBAL_DEFAULT_MESSAGES.full,
      estimatedEndTime: config.estimatedEndTime,
    };
  }

  if (config.globalMode === "tickets_only") {
    if (!isAllowedDuringTicketSafeMaintenance(method, reqPath)) {
      return {
        blocked: true,
        code: "MAINTENANCE_MODE",
        scope: "tickets_only",
        globalMode: "tickets_only",
        message: config.message || GLOBAL_DEFAULT_MESSAGES.tickets_only,
        estimatedEndTime: config.estimatedEndTime,
      };
    }
    return { blocked: false };
  }

  const matchedScope = matchScopedMaintenance({
    method,
    reqPath,
    body,
    scopes: config.scopes,
  });

  if (matchedScope) {
    return {
      blocked: true,
      code: "MAINTENANCE_MODE",
      scope: matchedScope,
      globalMode: config.globalMode,
      message: config.message || SCOPE_DEFAULT_MESSAGES[matchedScope],
      estimatedEndTime: config.estimatedEndTime,
    };
  }

  return { blocked: false };
}

module.exports = {
  GLOBAL_MODES,
  SCOPE_KEYS,
  DEFAULT_MAINTENANCE_SCOPES,
  DEFAULT_MAINTENANCE_CONFIG,
  GLOBAL_DEFAULT_MESSAGES,
  SCOPE_DEFAULT_MESSAGES,
  normalizeMaintenanceConfig,
  validateMaintenanceConfigInput,
  isExemptFromAllMaintenance,
  isAllowedDuringTicketSafeMaintenance,
  matchScopedMaintenance,
  evaluateMaintenanceRequest,
};
