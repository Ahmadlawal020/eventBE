const mongoose = require("mongoose");
const ListingReport = require("../../models/client/listingReport.schema");
const Event = require("../../models/client/event.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const geo = require("../../services/management/geography.service");
const { recordAdminAction } = require("../../services/management/adminAudit.service");
const { serializeReportForAdmin } = require("../../services/listingReport.service");

const VALID_STATUSES = ["OPEN", "INVESTIGATING", "ACTIONED", "DISMISSED"];
const VALID_SEVERITIES = ["CRITICAL", "HIGH", "MEDIUM", "LOW"];
const VALID_CATEGORIES = [
  "SAFETY_HAZARD",
  "FRAUD_FAKE_LISTING",
  "INACCURATE_LISTING",
  "HARASSMENT_MISCONDUCT",
  "PROPERTY_DAMAGE",
  "NO_SHOW",
  "OTHER",
];
const VALID_TARGETS = ["Event", "EventCenter"];
const VALID_SOURCES = ["CLIENT", "MERCHANT"];

const getTargetModel = (targetType) => (targetType === "Event" ? Event : EventCenter);

const staffDisplayName = (staff) =>
  staff ? `${staff.firstName || ""} ${staff.surname || ""}`.trim() || staff.email || "Moderator" : "Moderator";

const shouldMaskPii = (staff) => {
  const restrictions = staff?.dataRestrictions || [];
  return restrictions.includes("attendee_pii") || restrictions.includes("identity_documents");
};

const combineFilters = (...clauses) => {
  const active = clauses.filter((c) => c && Object.keys(c).length > 0);
  if (active.length === 0) return {};
  if (active.length === 1) return active[0];
  return { $and: active };
};

const resolveGeoFilter = async (req, action = "records.read") => {
  if (!req.managementStaff) return {};
  const workingLocation = req.query?.location || req.headers?.["x-working-location"];
  return geo.recordFilter(req.managementStaff, workingLocation, action);
};

const VALID_STATUS_FILTERS = [...VALID_STATUSES, "ACTIVE"];

const formatTargetLocation = (loc) => {
  if (!loc || typeof loc !== "object") return "";
  const parts = [loc.city, loc.state, loc.country].filter(
    (v) => typeof v === "string" && v.trim().length > 0,
  );
  if (parts.length > 0) return parts.join(", ");
  return typeof loc.addressString === "string" ? loc.addressString.trim() : "";
};

const formatTargetOwner = (owner) => {
  if (!owner || typeof owner !== "object") return null;
  const name = `${owner.firstName || ""} ${owner.surname || ""}`.trim();
  return {
    name: name || owner.email || "Unknown organiser",
    email: owner.email || "",
  };
};

exports.listReports = async (req, res, next) => {
  try {
    const {
      status = "",
      category = "",
      severity = "",
      targetType = "",
      targetId = "",
      sourceApp = "",
      search = "",
    } = req.query || {};

    if (status && !VALID_STATUS_FILTERS.includes(status)) {
      return res.status(400).json({ success: false, message: "Invalid report status filter." });
    }
    if (category && !VALID_CATEGORIES.includes(category)) {
      return res.status(400).json({ success: false, message: "Invalid report category filter." });
    }
    if (severity && !VALID_SEVERITIES.includes(severity)) {
      return res.status(400).json({ success: false, message: "Invalid severity filter." });
    }
    if (targetType && !VALID_TARGETS.includes(targetType)) {
      return res.status(400).json({ success: false, message: "Invalid target type filter." });
    }
    if (targetId && !mongoose.Types.ObjectId.isValid(String(targetId))) {
      return res.status(400).json({ success: false, message: "Invalid listing ID filter." });
    }
    if (sourceApp && !VALID_SOURCES.includes(sourceApp)) {
      return res.status(400).json({ success: false, message: "Invalid report source filter." });
    }
    if (typeof search !== "string") {
      return res.status(400).json({ success: false, message: "Invalid search filter." });
    }

    const page = Number(req.query?.page || 1);
    if (!Number.isSafeInteger(page) || page < 1 || page > 50000) {
      return res.status(400).json({ success: false, message: "Invalid page number." });
    }
    const limit = 25;
    const skip = (page - 1) * limit;

    let geoFilter = {};
    try {
      geoFilter = await resolveGeoFilter(req, "records.read");
    } catch (err) {
      return res.status(err.status || 403).json({ success: false, message: err.message });
    }

    const filterClauses = {};
    if (status === "ACTIVE") {
      filterClauses.status = { $in: ["OPEN", "INVESTIGATING"] };
    } else if (status) {
      filterClauses.status = status;
    }
    if (category) filterClauses.category = category;
    if (severity) filterClauses.severity = severity;
    if (targetType) filterClauses.targetType = targetType;
    if (targetId) filterClauses.targetId = new mongoose.Types.ObjectId(String(targetId));
    if (sourceApp) filterClauses.sourceApp = sourceApp;

    const trimmedSearch = search.trim().slice(0, 150);
    const searchClause = trimmedSearch
      ? (() => {
          const regex = new RegExp(trimmedSearch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
          return {
            $or: [
              { reportNumber: regex },
              { targetName: regex },
              { "reporterSnapshot.name": regex },
              { description: regex },
              { reasonLabel: regex },
            ],
          };
        })()
      : {};

    const finalQuery = combineFilters(geoFilter, filterClauses, searchClause);
    const maskPii = shouldMaskPii(req.managementStaff);

    const [
      items,
      total,
      totalReports,
      openInvestigating,
      criticalSafety,
      resolvedActioned,
    ] = await Promise.all([
      ListingReport.find(finalQuery)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      ListingReport.countDocuments(finalQuery),
      ListingReport.countDocuments(geoFilter),
      ListingReport.countDocuments(
        combineFilters(geoFilter, { status: { $in: ["OPEN", "INVESTIGATING"] } }),
      ),
      ListingReport.countDocuments(
        combineFilters(geoFilter, {
          status: { $in: ["OPEN", "INVESTIGATING"] },
          severity: "CRITICAL",
        }),
      ),
      ListingReport.countDocuments(combineFilters(geoFilter, { status: "ACTIONED" })),
    ]);

    const relatedCounts = new Map();
    const targetIds = Array.from(
      new Set(
        items
          .map((item) => item?.targetId)
          .filter((id) => id && mongoose.Types.ObjectId.isValid(String(id)))
          .map((id) => String(id)),
      ),
    );
    if (targetIds.length > 0 && typeof ListingReport.aggregate === "function") {
      try {
        const grouped = await ListingReport.aggregate([
          {
            $match: {
              targetId: {
                $in: targetIds.map((id) => new mongoose.Types.ObjectId(id)),
              },
            },
          },
          { $group: { _id: "$targetId", count: { $sum: 1 } } },
        ]);
        for (const row of grouped || []) {
          relatedCounts.set(String(row._id), row.count);
        }
      } catch {
        // Non-fatal: omit repeat-report badges if aggregation is unavailable
      }
    }

    const statusWeight = { OPEN: 0, INVESTIGATING: 1, ACTIONED: 2, DISMISSED: 3 };
    const severityWeight = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
    const sorted = [...items].sort((a, b) => {
      const sa = statusWeight[a.status] ?? 9;
      const sb = statusWeight[b.status] ?? 9;
      if (sa !== sb) return sa - sb;
      const va = severityWeight[a.severity] ?? 9;
      const vb = severityWeight[b.severity] ?? 9;
      if (va !== vb) return va - vb;
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });

    return res.json({
      success: true,
      data: {
        incidents: sorted.map((item) =>
          serializeReportForAdmin(item, {
            maskPii,
            ...(relatedCounts.has(String(item.targetId))
              ? { relatedReportsCount: relatedCounts.get(String(item.targetId)) }
              : {}),
          }),
        ),
        metrics: {
          totalReports,
          openInvestigating,
          criticalSafety,
          resolvedActioned,
        },
        pagination: {
          page,
          total,
          pages: Math.ceil(total / limit) || 1,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

exports.getReportDetail = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid report ID." });
    }

    let geoFilter = {};
    try {
      geoFilter = await resolveGeoFilter(req, "records.read");
    } catch (err) {
      return res.status(err.status || 403).json({ success: false, message: err.message });
    }

    const report = await ListingReport.findOne(combineFilters({ _id: id }, geoFilter)).lean();
    if (!report) {
      return res.status(404).json({ success: false, message: "Report not found." });
    }

    const TargetModel = getTargetModel(report.targetType);
    const [target, relatedReportsCount] = await Promise.all([
      TargetModel.findById(report.targetId)
        .select("title venueName status moderation.status updatedAt location createdBy")
        .populate("createdBy", "firstName surname email")
        .lean(),
      ListingReport.countDocuments({
        targetType: report.targetType,
        targetId: report.targetId,
      }),
    ]);

    return res.json({
      success: true,
      data: serializeReportForAdmin(report, {
        maskPii: shouldMaskPii(req.managementStaff),
        targetLocation: formatTargetLocation(target?.location),
        targetOwner: formatTargetOwner(target?.createdBy),
        targetStatus: target?.status ?? null,
        targetModerationStatus: target?.moderation?.status ?? "PENDING",
        targetUpdatedAt: target?.updatedAt ?? null,
        relatedReportsCount,
      }),
    });
  } catch (error) {
    next(error);
  }
};

exports.updateReport = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid report ID." });
    }

    const { status, severity, adminNotes, resolutionAction } = req.body || {};
    if (status !== undefined && !VALID_STATUSES.includes(status)) {
      return res.status(400).json({ success: false, message: "Choose a valid report status." });
    }
    if (severity !== undefined && !VALID_SEVERITIES.includes(severity)) {
      return res.status(400).json({ success: false, message: "Choose a valid severity level." });
    }
    if (adminNotes !== undefined && (typeof adminNotes !== "string" || adminNotes.trim().length > 4000)) {
      return res.status(400).json({ success: false, message: "Admin notes must be under 4000 characters." });
    }
    if (
      resolutionAction !== undefined &&
      (typeof resolutionAction !== "string" || resolutionAction.trim().length > 1000)
    ) {
      return res.status(400).json({ success: false, message: "Resolution action must be under 1000 characters." });
    }

    let geoFilter = {};
    try {
      geoFilter = await resolveGeoFilter(req, "records.read");
    } catch (err) {
      return res.status(err.status || 403).json({ success: false, message: err.message });
    }

    const report = await ListingReport.findOne(combineFilters({ _id: id }, geoFilter));
    if (!report) {
      return res.status(404).json({ success: false, message: "Report not found." });
    }

    const nextStatus = status ?? report.status;
    const nextNotes = adminNotes !== undefined ? adminNotes.trim() : report.adminNotes || "";
    const nextResolution =
      resolutionAction !== undefined ? resolutionAction.trim() : report.resolutionAction || "";

    if (["ACTIONED", "DISMISSED"].includes(nextStatus) && !nextNotes && !nextResolution) {
      return res.status(400).json({
        success: false,
        message: "Provide investigation notes or a resolution summary before closing this report.",
      });
    }

    const previousValue = {
      status: report.status,
      severity: report.severity,
      adminNotes: report.adminNotes,
      resolutionAction: report.resolutionAction,
    };

    const now = new Date();
    const prevStatus = report.status;
    report.status = nextStatus;
    if (severity !== undefined) report.severity = severity;
    report.adminNotes = nextNotes;
    report.resolutionAction = nextResolution;
    report.reviewedBy = req.user.id;
    report.reviewedAt = now;
    report.history.push({
      status: nextStatus,
      previousStatus: prevStatus,
      actor: req.user.id,
      actorName: staffDisplayName(req.managementStaff),
      adminNotes: nextNotes,
      resolutionAction: nextResolution,
      at: now,
    });

    await report.save();

    await recordAdminAction({
      req,
      action: "LISTING_REPORT_UPDATED",
      targetType: "ListingReport",
      targetId: report._id,
      previousValue,
      newValue: {
        status: report.status,
        severity: report.severity,
        adminNotes: report.adminNotes,
        resolutionAction: report.resolutionAction,
      },
      metadata: {
        reportNumber: report.reportNumber,
        listingType: report.targetType,
        listingId: String(report.targetId),
      },
    });

    return res.json({
      success: true,
      message: "Report updated successfully.",
      data: serializeReportForAdmin(report, { maskPii: shouldMaskPii(req.managementStaff) }),
    });
  } catch (error) {
    next(error);
  }
};

exports.suspendReportedListing = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid report ID." });
    }

    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (!reason || reason.length > 2000) {
      return res.status(400).json({
        success: false,
        message: "Provide a clear reason (up to 2000 characters) to suspend this listing.",
      });
    }
    const extraNotes = typeof req.body?.adminNotes === "string" ? req.body.adminNotes.trim() : "";
    if (extraNotes.length > 4000) {
      return res.status(400).json({ success: false, message: "Admin notes must be under 4000 characters." });
    }

    let geoFilter = {};
    try {
      geoFilter = await resolveGeoFilter(req, "records.unlist");
    } catch (err) {
      return res.status(err.status || 403).json({ success: false, message: err.message });
    }

    const report = await ListingReport.findOne(combineFilters({ _id: id }, geoFilter));
    if (!report) {
      return res.status(404).json({ success: false, message: "Report not found." });
    }

    const TargetModel = getTargetModel(report.targetType);
    const target = await TargetModel.findById(report.targetId);
    if (!target) {
      return res.status(404).json({ success: false, message: "Reported listing not found." });
    }
    if (report.targetType === "Event" && target.status === "CANCELLED") {
      return res.status(409).json({
        success: false,
        message: "This event is already cancelled and cannot be unlisted.",
      });
    }

    const now = new Date();
    const prevTargetStatus = target.status;
    const prevModerationStatus = target.moderation?.status || "PENDING";
    const prevReportStatus = report.status;

    target.status = "UNLISTED";
    target.moderation = target.moderation || {};
    target.moderation.status = "UNLISTED";
    target.moderation.reason = reason;
    target.moderation.reviewedAt = now;
    target.moderation.reviewedBy = req.user.id;
    target.moderation.history = Array.isArray(target.moderation.history)
      ? target.moderation.history
      : [];
    target.moderation.history.push({
      decision: "UNLISTED",
      reason,
      reviewer: req.user.id,
      previousStatus: prevModerationStatus,
      listingStatus: prevTargetStatus,
      createdAt: now,
    });
    await target.save();

    const resolutionText = `Listing unlisted by moderation: ${reason}`;
    report.status = "ACTIONED";
    report.resolutionAction = resolutionText.slice(0, 1000);
    if (extraNotes) {
      report.adminNotes = extraNotes;
    } else if (!report.adminNotes) {
      report.adminNotes = reason;
    }
    report.reviewedBy = req.user.id;
    report.reviewedAt = now;
    report.history.push({
      status: "ACTIONED",
      previousStatus: prevReportStatus,
      actor: req.user.id,
      actorName: staffDisplayName(req.managementStaff),
      adminNotes: report.adminNotes,
      resolutionAction: report.resolutionAction,
      at: now,
    });
    await report.save();

    await recordAdminAction({
      req,
      action: "LISTING_SUSPENDED_FROM_REPORT",
      targetType: report.targetType,
      targetId: target._id,
      previousValue: { status: prevTargetStatus, moderationStatus: prevModerationStatus },
      newValue: { status: "UNLISTED", moderationStatus: "UNLISTED" },
      metadata: {
        reportId: String(report._id),
        reportNumber: report.reportNumber,
        reason,
      },
    });

    if (target.createdBy) {
      try {
        const { dispatchNotification } = require("../../services/notification/notification.service");
        const listingLabel = report.targetType === "Event" ? "event" : "event center";
        await dispatchNotification({
          recipient: String(target.createdBy),
          type: "SYSTEM",
          title: `Listing unlisted following review`,
          message: `Your ${listingLabel} "${report.targetName}" was unlisted by our moderation team. Reason: ${reason}`,
          referenceId: target._id,
          referenceType: report.targetType,
          data: {
            listingType: report.targetType,
            listingId: String(target._id),
          },
        });
      } catch {
        // Non-blocking notification failure must not roll back moderation action
      }
    }

    return res.json({
      success: true,
      message: "Listing unlisted and report marked as actioned.",
      data: serializeReportForAdmin(report, {
        maskPii: shouldMaskPii(req.managementStaff),
        targetStatus: target.status,
        targetModerationStatus: target.moderation?.status || "UNLISTED",
        targetUpdatedAt: target.updatedAt,
      }),
    });
  } catch (error) {
    next(error);
  }
};
