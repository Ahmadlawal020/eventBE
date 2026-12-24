const SEMVER_REGEX = /^\d+\.\d+\.\d+$/;
const STORE_URL_REGEX = /^(?:https?|market|itms-apps):\/\/.+/i;
const APP_KEYS = ["munasaba", "merchant"];
const PLATFORM_KEYS = ["ios", "android"];
const APP_LABELS = {
  munasaba: "Munasaba",
  merchant: "Munasaba Merchant",
};
const PLATFORM_LABELS = {
  ios: "iOS",
  android: "Android",
};

const DEFAULT_PLAY_STORE_URLS = Object.freeze({
  munasaba: "https://play.google.com/store/apps/details?id=com.ahmadlawal020.munasaba",
  merchant: "https://play.google.com/store/apps/details?id=com.ahmadlawal020.munasabamerchant",
});

const DEFAULT_PLATFORM_TARGET_POLICY = Object.freeze({
  latestVersion: "1.0.0",
  minimumVersion: "1.0.0",
  deprecationDeadline: null,
  storeUrl: "",
});

const DEFAULT_MOBILE_APP_POLICIES = Object.freeze({
  munasaba: Object.freeze({
    ios: Object.freeze({ ...DEFAULT_PLATFORM_TARGET_POLICY }),
    android: Object.freeze({ ...DEFAULT_PLATFORM_TARGET_POLICY }),
    releaseNotes: "",
  }),
  merchant: Object.freeze({
    ios: Object.freeze({ ...DEFAULT_PLATFORM_TARGET_POLICY }),
    android: Object.freeze({ ...DEFAULT_PLATFORM_TARGET_POLICY }),
    releaseNotes: "",
  }),
});

function parseSemver(version) {
  if (typeof version !== "string") return null;
  const cleaned = version.trim().replace(/^v/i, "").split(/[-+]/)[0];
  if (!SEMVER_REGEX.test(cleaned)) return null;
  const [major, minor, patch] = cleaned.split(".").map((part) => Number.parseInt(part, 10));
  if ([major, minor, patch].some((n) => !Number.isFinite(n) || n < 0)) return null;
  return [major, minor, patch];
}

function compareSemver(a, b) {
  const parsedA = parseSemver(a);
  const parsedB = parseSemver(b);
  if (!parsedA || !parsedB) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (parsedA[i] !== parsedB[i]) {
      return parsedA[i] > parsedB[i] ? 1 : -1;
    }
  }
  return 0;
}

function serializeDeadline(value) {
  if (value === null || value === undefined || value === "") return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function normalizeTargetPolicy(rawTarget, appKey, platform, includeDefaultStoreFallbacks) {
  const source = rawTarget && typeof rawTarget === "object" ? rawTarget : {};
  const latestVersion =
    typeof source.latestVersion === "string" && SEMVER_REGEX.test(source.latestVersion.trim())
      ? source.latestVersion.trim()
      : DEFAULT_PLATFORM_TARGET_POLICY.latestVersion;
  const minimumVersion =
    typeof source.minimumVersion === "string" && SEMVER_REGEX.test(source.minimumVersion.trim())
      ? source.minimumVersion.trim()
      : DEFAULT_PLATFORM_TARGET_POLICY.minimumVersion;
  const rawStoreUrl = typeof source.storeUrl === "string" ? source.storeUrl.trim() : "";
  const storeUrl =
    rawStoreUrl ||
    (includeDefaultStoreFallbacks && platform === "android"
      ? DEFAULT_PLAY_STORE_URLS[appKey] || ""
      : "");

  return {
    latestVersion,
    minimumVersion,
    deprecationDeadline: serializeDeadline(source.deprecationDeadline),
    storeUrl,
  };
}

function normalizeMobileAppPolicies(
  rawPolicies,
  { includeDefaultStoreFallbacks = false } = {},
) {
  const source = rawPolicies && typeof rawPolicies === "object" ? rawPolicies : {};
  const normalized = {};

  for (const appKey of APP_KEYS) {
    const appSource = source[appKey] && typeof source[appKey] === "object" ? source[appKey] : {};
    normalized[appKey] = {
      ios: normalizeTargetPolicy(appSource.ios, appKey, "ios", includeDefaultStoreFallbacks),
      android: normalizeTargetPolicy(
        appSource.android,
        appKey,
        "android",
        includeDefaultStoreFallbacks,
      ),
      releaseNotes:
        typeof appSource.releaseNotes === "string" ? appSource.releaseNotes.trim().slice(0, 400) : "",
    };
  }

  return normalized;
}

function validateMobileAppPoliciesInput(input, existingPolicies) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { error: "mobileAppPolicies must be an object.", value: null };
  }

  const base = normalizeMobileAppPolicies(existingPolicies, {
    includeDefaultStoreFallbacks: false,
  });

  for (const key of Object.keys(input)) {
    if (!APP_KEYS.includes(key)) {
      return { error: `Unknown app key "${key}" in mobileAppPolicies.`, value: null };
    }
  }

  const next = {};

  for (const appKey of APP_KEYS) {
    const existingApp = base[appKey];
    const incomingApp = input[appKey];

    if (incomingApp === undefined) {
      next[appKey] = existingApp;
      continue;
    }

    if (!incomingApp || typeof incomingApp !== "object" || Array.isArray(incomingApp)) {
      return { error: `${APP_LABELS[appKey]} policy must be an object.`, value: null };
    }

    for (const key of Object.keys(incomingApp)) {
      if (key !== "ios" && key !== "android" && key !== "releaseNotes") {
        return {
          error: `Unknown field "${key}" in mobileAppPolicies.${appKey}.`,
          value: null,
        };
      }
    }

    let releaseNotes = existingApp.releaseNotes;
    if (incomingApp.releaseNotes !== undefined) {
      if (typeof incomingApp.releaseNotes !== "string") {
        return {
          error: `Release notes for ${APP_LABELS[appKey]} must be a string.`,
          value: null,
        };
      }
      const trimmedNotes = incomingApp.releaseNotes.trim();
      if (trimmedNotes.length > 400) {
        return {
          error: `Release notes for ${APP_LABELS[appKey]} must be 400 characters or fewer.`,
          value: null,
        };
      }
      releaseNotes = trimmedNotes;
    }

    const appResult = { releaseNotes };

    for (const platform of PLATFORM_KEYS) {
      const existingTarget = existingApp[platform];
      const incomingTarget = incomingApp[platform];

      if (incomingTarget === undefined) {
        appResult[platform] = existingTarget;
        continue;
      }

      if (!incomingTarget || typeof incomingTarget !== "object" || Array.isArray(incomingTarget)) {
        return {
          error: `${APP_LABELS[appKey]} (${PLATFORM_LABELS[platform]}) policy must be an object.`,
          value: null,
        };
      }

      const latestVersion =
        incomingTarget.latestVersion !== undefined
          ? String(incomingTarget.latestVersion).trim()
          : existingTarget.latestVersion;
      const minimumVersion =
        incomingTarget.minimumVersion !== undefined
          ? String(incomingTarget.minimumVersion).trim()
          : existingTarget.minimumVersion;

      if (!SEMVER_REGEX.test(latestVersion)) {
        return {
          error: `Latest version for ${APP_LABELS[appKey]} (${PLATFORM_LABELS[platform]}) must use X.Y.Z format.`,
          value: null,
        };
      }

      if (!SEMVER_REGEX.test(minimumVersion)) {
        return {
          error: `Minimum version for ${APP_LABELS[appKey]} (${PLATFORM_LABELS[platform]}) must use X.Y.Z format.`,
          value: null,
        };
      }

      if (compareSemver(latestVersion, minimumVersion) < 0) {
        return {
          error: `Latest version must be greater than or equal to minimum version for ${APP_LABELS[appKey]} (${PLATFORM_LABELS[platform]}).`,
          value: null,
        };
      }

      let deprecationDeadline = existingTarget.deprecationDeadline;
      if (incomingTarget.deprecationDeadline !== undefined) {
        if (
          incomingTarget.deprecationDeadline === null ||
          incomingTarget.deprecationDeadline === ""
        ) {
          deprecationDeadline = null;
        } else {
          const parsedMs = Date.parse(String(incomingTarget.deprecationDeadline));
          if (Number.isNaN(parsedMs)) {
            return {
              error: `Deprecation deadline for ${APP_LABELS[appKey]} (${PLATFORM_LABELS[platform]}) must be a valid date.`,
              value: null,
            };
          }
          deprecationDeadline = new Date(parsedMs).toISOString();
        }
      }

      let storeUrl = existingTarget.storeUrl;
      if (incomingTarget.storeUrl !== undefined) {
        const trimmedUrl = String(incomingTarget.storeUrl || "").trim();
        if (trimmedUrl && !STORE_URL_REGEX.test(trimmedUrl)) {
          return {
            error: `Store URL for ${APP_LABELS[appKey]} (${PLATFORM_LABELS[platform]}) must start with https://, http://, market://, or itms-apps://.`,
            value: null,
          };
        }
        storeUrl = trimmedUrl;
      }

      appResult[platform] = {
        latestVersion,
        minimumVersion,
        deprecationDeadline,
        storeUrl,
      };
    }

    next[appKey] = appResult;
  }

  return { error: null, value: next };
}

function evaluateClientVersion({ appId, platform, clientVersion, settings, nowMs = Date.now() }) {
  const normalizedPlatform = typeof platform === "string" ? platform.trim().toLowerCase() : "";
  const normalizedVersion = typeof clientVersion === "string" ? clientVersion.trim() : "";

  if (
    (normalizedPlatform !== "ios" && normalizedPlatform !== "android") ||
    !normalizedVersion
  ) {
    return { status: "up_to_date", blocked: false };
  }

  const appKey = appId === "merchant" ? "merchant" : "munasaba";
  const policies = normalizeMobileAppPolicies(settings?.mobileAppPolicies, {
    includeDefaultStoreFallbacks: true,
  });
  const appPolicy = policies[appKey];
  const target = appPolicy[normalizedPlatform];
  const serverTime = new Date(nowMs).toISOString();

  const basePayload = {
    appId: appKey,
    platform: normalizedPlatform,
    currentVersion: normalizedVersion,
    minimumVersion: target.minimumVersion,
    latestVersion: target.latestVersion,
    deprecationDeadline: target.deprecationDeadline,
    storeUrl: target.storeUrl,
    releaseNotes: appPolicy.releaseNotes,
    serverTime,
  };

  if (compareSemver(normalizedVersion, target.minimumVersion) < 0) {
    const deadlineMs = target.deprecationDeadline
      ? Date.parse(target.deprecationDeadline)
      : Number.NaN;

    if (Number.isFinite(deadlineMs) && nowMs < deadlineMs) {
      return {
        status: "expiring_soon",
        blocked: false,
        ...basePayload,
      };
    }

    return {
      status: "expired",
      blocked: true,
      ...basePayload,
    };
  }

  if (compareSemver(normalizedVersion, target.latestVersion) < 0) {
    return {
      status: "optional_update",
      blocked: false,
      ...basePayload,
    };
  }

  return {
    status: "up_to_date",
    blocked: false,
    ...basePayload,
  };
}

module.exports = {
  SEMVER_REGEX,
  STORE_URL_REGEX,
  APP_KEYS,
  PLATFORM_KEYS,
  DEFAULT_PLAY_STORE_URLS,
  DEFAULT_PLATFORM_TARGET_POLICY,
  DEFAULT_MOBILE_APP_POLICIES,
  parseSemver,
  compareSemver,
  normalizeMobileAppPolicies,
  validateMobileAppPoliciesInput,
  evaluateClientVersion,
};
