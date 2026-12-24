const PII_KEYS = new Set([
  "email",
  "phoneNumber",
  "phone",
  "dob",
  "dateOfBirth",
  "coOrganiserEmail",
  "staffEmail",
  "authorEmail",
  "accountNumber",
  "accountName",
]);

function isPlainObject(value) {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function maskPiiValue(value, seen = new WeakSet()) {
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (value instanceof Date || Buffer.isBuffer(value) || value._bsontype) return value;
  if (seen.has(value)) return value;

  if (Array.isArray(value)) {
    seen.add(value);
    return value.map((item) => maskPiiValue(item, seen));
  }

  // Handle Mongoose documents by converting safely via toJSON/toObject when present.
  if (typeof value.toJSON === "function" && !isPlainObject(value)) {
    return value;
  }

  if (!isPlainObject(value)) return value;
  seen.add(value);

  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (PII_KEYS.has(key)) {
      if (entry === null || entry === undefined || entry === "" || entry === "[Restricted]") {
        out[key] = entry;
      } else {
        out[key] = "[Restricted]";
      }
    } else {
      out[key] = maskPiiValue(entry, seen);
    }
  }
  return out;
}

function enforceDataRestrictions(req, res, next) {
  const restrictions = req.managementStaff?.dataRestrictions || [];
  if (!Array.isArray(restrictions) || restrictions.length === 0) return next();

  const rawPath = req.originalUrl ? req.originalUrl.split("?")[0] : req.path || "";
  const relPath = rawPath.startsWith("/api/admin")
    ? rawPath.slice("/api/admin".length)
    : rawPath;

  if (
    restrictions.includes("export_data") &&
    (/\/export\.csv$/i.test(relPath) || String(req.query?.format || "").toLowerCase() === "csv")
  ) {
    return res.status(403).json({
      success: false,
      code: "DATA_RESTRICTION_EXPORT",
      message: "Bulk data export is restricted for this account.",
    });
  }

  if (
    restrictions.includes("financial_data") &&
    (/^\/(payments|platform-fees|referrals|refunds|event-center-refunds)(\/|$)/.test(relPath) ||
      /^\/merchants\/sales(\/|$)/.test(relPath) ||
      /^\/users\/[^/]+\/finance-ledger(\/|$)/.test(relPath))
  ) {
    return res.status(403).json({
      success: false,
      code: "DATA_RESTRICTION_FINANCIAL",
      message: "Financial data access is restricted for this account.",
    });
  }

  if (restrictions.includes("identity_documents") && /^\/kyc(\/|$)/.test(relPath)) {
    return res.status(403).json({
      success: false,
      code: "DATA_RESTRICTION_IDENTITY_DOCS",
      message: "Identity document access is restricted for this account.",
    });
  }

  if (
    restrictions.includes("attendee_pii") &&
    !relPath.startsWith("/staff") &&
    !relPath.startsWith("/auth") &&
    typeof res.json === "function"
  ) {
    const originalJson = res.json.bind(res);
    res.json = (body) => originalJson(maskPiiValue(body));
  }

  return next();
}

module.exports = enforceDataRestrictions;
module.exports.maskPiiValue = maskPiiValue;
