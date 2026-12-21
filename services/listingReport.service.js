const crypto = require("crypto");
const mongoose = require("mongoose");
const ListingReport = require("../models/client/listingReport.schema");
const Event = require("../models/client/event.schema");
const EventCenter = require("../models/client/eventCenter.schema");
const User = require("../models/client/user.schema");
const { nextSequentialNumber } = require("./invoiceSequence.service");

const REASON_CATALOG = {
  SAFETY_HAZARD: {
    label: "Safety or security hazard",
    category: "SAFETY_HAZARD",
    severity: "CRITICAL",
  },
  SCAM: {
    label: "It's a scam",
    category: "FRAUD_FAKE_LISTING",
    severity: "HIGH",
  },
  FAKE_LISTING: {
    label: "It's not a real listing",
    category: "FRAUD_FAKE_LISTING",
    severity: "HIGH",
  },
  OFFENSIVE: {
    label: "Offensive or inappropriate content",
    category: "HARASSMENT_MISCONDUCT",
    severity: "MEDIUM",
  },
  INACCURATE: {
    label: "It's inaccurate or incorrect",
    category: "INACCURATE_LISTING",
    severity: "LOW",
  },
  OTHER: {
    label: "Something else",
    category: "OTHER",
    severity: "LOW",
  },
};

const TARGET_TYPE_ALIASES = {
  event: "Event",
  eventcenter: "EventCenter",
  "event-center": "EventCenter",
  event_center: "EventCenter",
  venue: "EventCenter",
};

const fail = (status, message) => Object.assign(new Error(message), { status });

function normalizeTargetType(raw) {
  if (typeof raw !== "string") {
    throw fail(400, "Choose a valid listing type to report.");
  }
  const normalized = TARGET_TYPE_ALIASES[raw.trim().toLowerCase()];
  if (!normalized) {
    throw fail(400, "Invalid listing type. Expected Event or EventCenter.");
  }
  return normalized;
}

function getTargetModel(targetType) {
  return targetType === "Event" ? Event : EventCenter;
}

async function allocateReportNumber() {
  if (mongoose.connection.readyState === 1) {
    try {
      return await nextSequentialNumber("RPT");
    } catch {
      // Fallback only if counter allocation fails unexpectedly
    }
  }
  const year = new Date().getUTCFullYear();
  const suffix = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `RPT-${year}-${suffix}`;
}

async function submitListingReport({
  targetType: rawTargetType,
  targetId,
  reasonCode,
  description = "",
  reporterId,
  sourceApp = "CLIENT",
  ipAddress = "",
  now = new Date(),
}) {
  const targetType = normalizeTargetType(rawTargetType);

  if (!targetId || !mongoose.Types.ObjectId.isValid(String(targetId))) {
    throw fail(400, "Invalid listing ID.");
  }
  if (!reporterId || !mongoose.Types.ObjectId.isValid(String(reporterId))) {
    throw fail(401, "Authentication is required to submit a report.");
  }
  if (!["CLIENT", "MERCHANT"].includes(sourceApp)) {
    throw fail(400, "Invalid report source.");
  }
  if (typeof reasonCode !== "string" || !Object.hasOwn(REASON_CATALOG, reasonCode)) {
    throw fail(400, "Select a valid reason for reporting this listing.");
  }
  if (description !== undefined && typeof description !== "string") {
    throw fail(400, "Report details must be plain text.");
  }

  const trimmedDescription = String(description || "").trim();
  if (trimmedDescription.length > 2000) {
    throw fail(400, "Keep report details under 2000 characters.");
  }
  if (reasonCode === "OTHER" && trimmedDescription.length < 10) {
    throw fail(
      400,
      "Please provide at least 10 characters of detail when choosing 'Something else'.",
    );
  }

  const Model = getTargetModel(targetType);
  const target = await Model.findOne({ _id: targetId, archivedAt: null })
    .select("title venueName createdBy status managementLocation")
    .lean();

  if (!target || target.status === "IN_PROGRESS") {
    throw fail(404, "The listing you are trying to report was not found.");
  }

  if (target.createdBy && String(target.createdBy) === String(reporterId)) {
    throw fail(400, "You cannot report your own listing.");
  }

  const twentyFourHoursAgo = new Date(now.getTime() - 24 * 3600000);
  const existingDuplicate = await ListingReport.findOne({
    reporter: reporterId,
    targetType,
    targetId: target._id,
    $or: [
      { status: { $in: ["OPEN", "INVESTIGATING"] } },
      { createdAt: { $gte: twentyFourHoursAgo } },
    ],
  })
    .select("_id reportNumber status reasonCode reasonLabel createdAt")
    .lean();

  if (existingDuplicate) {
    throw Object.assign(
      fail(
        409,
        "You have already reported this listing. Our moderation team is reviewing it.",
      ),
      {
        existingReport: {
          reportNumber: existingDuplicate.reportNumber,
          status: existingDuplicate.status || "OPEN",
          reasonCode: existingDuplicate.reasonCode,
          reasonLabel: existingDuplicate.reasonLabel,
          createdAt: existingDuplicate.createdAt,
        },
      },
    );
  }

  const reporterDoc = await User.findById(reporterId)
    .select("firstName surname email phoneNumber merchantProfile.businessName")
    .lean();

  const fullName = reporterDoc
    ? `${reporterDoc.firstName || ""} ${reporterDoc.surname || ""}`.trim() ||
      reporterDoc.merchantProfile?.businessName ||
      reporterDoc.email ||
      "Munasaba User"
    : "Munasaba User";

  const reporterSnapshot = {
    name: fullName,
    email: reporterDoc?.email || "",
    phone: reporterDoc?.phoneNumber || "",
    role: sourceApp === "MERCHANT" ? "Merchant Partner" : "Munasaba User",
  };

  const catalog = REASON_CATALOG[reasonCode];
  let severity = catalog.severity;

  // Auto-escalate to HIGH when 3+ distinct reporters have active open reports on the same listing.
  const otherReporters = await ListingReport.distinct("reporter", {
    targetType,
    targetId: target._id,
    status: { $in: ["OPEN", "INVESTIGATING"] },
    reporter: { $ne: reporterId },
  });

  if (Array.isArray(otherReporters) && otherReporters.length >= 2) {
    if (severity === "LOW" || severity === "MEDIUM") {
      severity = "HIGH";
    }
    await ListingReport.updateMany(
      {
        targetType,
        targetId: target._id,
        status: { $in: ["OPEN", "INVESTIGATING"] },
        severity: { $in: ["LOW", "MEDIUM"] },
      },
      { $set: { severity: "HIGH" } },
    );
  }

  const reportNumber = await allocateReportNumber();
  const targetName =
    (targetType === "Event" ? target.title : target.venueName) || "Untitled listing";

  const created = await ListingReport.create({
    reportNumber,
    targetType,
    targetId: target._id,
    targetName,
    targetOwner: target.createdBy || null,
    managementLocation: target.managementLocation || null,
    reporter: reporterId,
    reporterSnapshot,
    sourceApp,
    reasonCode,
    reasonLabel: catalog.label,
    category: catalog.category,
    severity,
    description: trimmedDescription,
    status: "OPEN",
    history: [
      {
        status: "OPEN",
        previousStatus: "",
        actor: null,
        actorName: reporterSnapshot.name,
        adminNotes: "",
        resolutionAction: "",
        at: now,
      },
    ],
    ipAddress: String(ipAddress || "").slice(0, 128),
  });

  return {
    _id: created._id,
    reportNumber: created.reportNumber,
    status: created.status,
    targetType: created.targetType,
    targetId: created.targetId,
    createdAt: created.createdAt,
  };
}

async function getMyListingReportStatus({
  targetType: rawTargetType,
  targetId,
  reporterId,
  now = new Date(),
}) {
  const targetType = normalizeTargetType(rawTargetType);
  if (!targetId || !mongoose.Types.ObjectId.isValid(String(targetId))) {
    throw fail(400, "Invalid listing ID.");
  }
  if (!reporterId || !mongoose.Types.ObjectId.isValid(String(reporterId))) {
    throw fail(401, "Authentication is required.");
  }

  const twentyFourHoursAgo = new Date(now.getTime() - 24 * 3600000);
  const existing = await ListingReport.findOne({
    reporter: reporterId,
    targetType,
    targetId: new mongoose.Types.ObjectId(String(targetId)),
    $or: [
      { status: { $in: ["OPEN", "INVESTIGATING"] } },
      { createdAt: { $gte: twentyFourHoursAgo } },
    ],
  })
    .sort({ createdAt: -1 })
    .select("reportNumber status reasonCode reasonLabel createdAt")
    .lean();

  if (!existing) {
    return { reported: false, report: null };
  }

  return {
    reported: true,
    report: {
      reportNumber: existing.reportNumber,
      status: existing.status || "OPEN",
      reasonCode: existing.reasonCode,
      reasonLabel: existing.reasonLabel,
      createdAt: existing.createdAt,
    },
  };
}

function serializeReportForAdmin(report, extras = {}) {
  const doc = typeof report?.toObject === "function" ? report.toObject() : report;
  const maskPii = Boolean(extras.maskPii);
  const snapshot = doc.reporterSnapshot || {};

  return {
    _id: doc._id,
    reportNumber: doc.reportNumber,
    category: doc.category,
    reasonCode: doc.reasonCode,
    reasonLabel: doc.reasonLabel,
    severity: doc.severity,
    status: doc.status,
    sourceApp: doc.sourceApp || "CLIENT",
    reporter: {
      name: snapshot.name || "Unknown user",
      email: maskPii ? "[Restricted]" : snapshot.email || "",
      phone: maskPii ? "[Restricted]" : snapshot.phone || "",
      role: snapshot.role || "Munasaba User",
    },
    targetType: doc.targetType,
    targetId: doc.targetId,
    targetName: doc.targetName,
    ...(extras.targetLocation !== undefined
      ? { targetLocation: extras.targetLocation }
      : {}),
    ...(extras.targetOwner !== undefined
      ? {
          targetOwner: extras.targetOwner
            ? {
                name: extras.targetOwner.name || "Unknown organiser",
                email: maskPii ? "[Restricted]" : extras.targetOwner.email || "",
              }
            : null,
        }
      : {}),
    ...(extras.targetStatus !== undefined ? { targetStatus: extras.targetStatus } : {}),
    ...(extras.targetModerationStatus !== undefined
      ? { targetModerationStatus: extras.targetModerationStatus }
      : {}),
    ...(extras.targetUpdatedAt !== undefined
      ? { targetUpdatedAt: extras.targetUpdatedAt }
      : {}),
    ...(extras.relatedReportsCount !== undefined
      ? { relatedReportsCount: extras.relatedReportsCount }
      : {}),
    incidentDate: doc.createdAt,
    description: doc.description || "",
    adminNotes: doc.adminNotes || "",
    resolutionAction: doc.resolutionAction || "",
    reviewedAt: doc.reviewedAt || null,
    history: Array.isArray(doc.history) ? doc.history : [],
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

module.exports = {
  REASON_CATALOG,
  normalizeTargetType,
  submitListingReport,
  getMyListingReportStatus,
  serializeReportForAdmin,
};
