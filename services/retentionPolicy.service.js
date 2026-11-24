const { recordAdminAudit } = require("./management/adminAudit.service");

const RETENTION_YEARS_BY_CATEGORY = {
  FINANCIAL: 7,
  BOOKING: 7,
  AUDIT: 7,
  OPERATIONAL_PII: 3,
};

function computeRetainUntil(referenceDate, category = "FINANCIAL") {
  const years = RETENTION_YEARS_BY_CATEGORY[category] || 7;
  const base = referenceDate ? new Date(referenceDate) : new Date();
  const validBase = Number.isFinite(base.getTime()) ? base : new Date();
  const until = new Date(validBase);
  until.setUTCFullYear(until.getUTCFullYear() + years);
  return until;
}

/**
 * ISO 15489 Disposition & Retention Evaluator:
 * Blocks disposition/anonymization whenever a record has `legalHold.active === true`
 * or has not yet reached the statutory retention horizon.
 */
function canDisposeOrAnonymizeRecord(record, category = "FINANCIAL", now = new Date()) {
  if (!record) {
    return { allowed: false, reason: "MISSING_RECORD", retainUntil: null };
  }
  if (record.legalHold?.active) {
    return {
      allowed: false,
      reason: "LEGAL_HOLD_ACTIVE",
      holdReason: record.legalHold.reason || "",
      retainUntil: null,
    };
  }
  const anchor =
    record.completedAt ||
    record.cancelledAt ||
    record.archivedAt ||
    record.updatedAt ||
    record.createdAt;
  const retainUntil = computeRetainUntil(anchor, category);
  if (now.getTime() < retainUntil.getTime()) {
    return {
      allowed: false,
      reason: "RETENTION_PERIOD_ACTIVE",
      retainUntil,
    };
  }
  return {
    allowed: true,
    reason: "RETENTION_EXPIRED",
    retainUntil,
  };
}

async function placeLegalHold({ Model, targetType, id, reason, staffId, req = null }) {
  const cleanReason = typeof reason === "string" ? reason.trim() : "";
  if (!cleanReason) {
    const err = new Error("A reason is required to place a legal hold.");
    err.statusCode = 400;
    throw err;
  }
  const updated = await Model.findByIdAndUpdate(
    id,
    {
      $set: {
        "legalHold.active": true,
        "legalHold.reason": cleanReason.slice(0, 500),
        "legalHold.placedAt": new Date(),
        "legalHold.placedBy": staffId || null,
      },
    },
    { new: true }
  );
  if (!updated) {
    const err = new Error(`${targetType || "Record"} not found.`);
    err.statusCode = 404;
    throw err;
  }
  await recordAdminAudit({
    req,
    adminId: staffId,
    action: "LEGAL_HOLD_PLACED",
    targetType: targetType || Model.modelName || "System",
    targetId: updated._id,
    newValue: { active: true, reason: cleanReason.slice(0, 500) },
  });
  return updated;
}

async function releaseLegalHold({ Model, targetType, id, reason, staffId, req = null }) {
  const cleanReason = typeof reason === "string" ? reason.trim() : "";
  if (!cleanReason) {
    const err = new Error("A reason is required to release a legal hold.");
    err.statusCode = 400;
    throw err;
  }
  const updated = await Model.findByIdAndUpdate(
    id,
    {
      $set: {
        "legalHold.active": false,
        "legalHold.releasedAt": new Date(),
        "legalHold.releasedBy": staffId || null,
      },
    },
    { new: true }
  );
  if (!updated) {
    const err = new Error(`${targetType || "Record"} not found.`);
    err.statusCode = 404;
    throw err;
  }
  await recordAdminAudit({
    req,
    adminId: staffId,
    action: "LEGAL_HOLD_RELEASED",
    targetType: targetType || Model.modelName || "System",
    targetId: updated._id,
    previousValue: { active: true },
    newValue: { active: false, releaseReason: cleanReason.slice(0, 500) },
  });
  return updated;
}

module.exports = {
  RETENTION_YEARS_BY_CATEGORY,
  computeRetainUntil,
  canDisposeOrAnonymizeRecord,
  placeLegalHold,
  releaseLegalHold,
};
