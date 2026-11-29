const mongoose = require("mongoose");
const Event = require("../../models/client/event.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const User = require("../../models/client/user.schema");
const geo = require("../../services/management/geography.service");
const { recordAdminAction } = require("../../services/management/adminAudit.service");
const models = { event: Event, "event-center": EventCenter };
const decisions = ["APPROVED", "UNLISTED", "CANCELLED"];
const eligible = {
  archivedAt: null,
  $or: [
    { status: { $in: ["LISTED", "ACTION_REQUIRED", "UNLISTED", "COMPLETED"] } },
    { "moderation.reviewedAt": { $exists: true } },
  ],
};
const statusExpression = { $ifNull: ["$moderation.status", "PENDING"] };
const serialize = (item, type, maskPii = false) => {
  const createdBy =
    maskPii && item.createdBy && typeof item.createdBy === "object"
      ? { ...item.createdBy, email: "[Restricted]" }
      : item.createdBy;
  return {
    ...item,
    createdBy,
    listingType: type,
    displayName: item.title || item.venueName || "Untitled listing",
    moderation: { ...item.moderation, status: item.moderation?.status || "PENDING" },
  };
};
const identity = (req, res) => {
  const model = Object.hasOwn(models, req.params.type) ? models[req.params.type] : null;
  if (!model || !mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ success: false, message: "Invalid listing type or ID" });
    return null;
  }
  return model;
};
exports.getQueue = async (req, res, next) => {
  try {
    const { type = "all", status = "PENDING", search = "" } = req.query;
    if (!["all", ...Object.keys(models)].includes(type) ||
        !["all", "PENDING", ...decisions].includes(status) || typeof search !== "string") {
      return res.status(400).json({ success: false, message: "Invalid moderation filter" });
    }
    const workingLocation = req.query?.location || req.headers?.["x-working-location"];
    let geoFilter = {};
    if (req.managementStaff) {
      try {
        geoFilter = await geo.recordFilter(req.managementStaff, workingLocation, "records.read");
      } catch (err) {
        return res.status(err.status || 403).json({ success: false, message: err.message });
      }
    }
    const page = Number(req.query.page || 1);
    if (!Number.isSafeInteger(page) || page < 1 || page > 50000) return res.status(400).json({ success: false, message: "Invalid page number" });
    const limit = 20;
    const skip = (page - 1) * limit;
    const types = type === "all" ? Object.keys(models) : [type];
    const regex = new RegExp(search.slice(0, 150).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    const dataRestrictions = req.managementStaff?.dataRestrictions || [];
    const maskPii =
      dataRestrictions.includes("attendee_pii") ||
      dataRestrictions.includes("identity_documents");
    const results = await Promise.all(types.map(async listingType => {
      const model = models[listingType];
      const eligibleWithGeo = Object.keys(geoFilter).length ? { $and: [eligible, geoFilter] } : eligible;
      const base = search ? { $and: [eligibleWithGeo, { [listingType === "event" ? "title" : "venueName"]: regex }] } : eligibleWithGeo;
      const query = status === "all" ? base : { $and: [base,
        { $expr: { $eq: [statusExpression, status] } },
      ] };
      const [items, total, counts] = await Promise.all([
        model.find(query).select("title venueName shortDescription status images createdBy createdAt updatedAt moderation.status moderation.reason moderation.reviewedAt")
          .populate("createdBy", "firstName surname email").sort({ createdAt: -1, _id: -1 }).limit(skip + limit).lean(),
        model.countDocuments(query),
        model.aggregate([{ $match: base }, { $group: { _id: statusExpression, count: { $sum: 1 } } }]),
      ]);
      return { items: items.map(item => serialize(item, listingType, maskPii)), total, counts };
    }));
    const items = results.flatMap(result => result.items).sort((a, b) =>
      new Date(b.createdAt) - new Date(a.createdAt) || String(b._id).localeCompare(String(a._id))
    ).slice(skip, skip + limit);
    const counts = { PENDING: 0, APPROVED: 0, UNLISTED: 0, CANCELLED: 0 };
    for (const result of results) for (const row of result.counts) counts[row._id] = (counts[row._id] || 0) + row.count;
    const total = results.reduce((sum, result) => sum + result.total, 0);
    res.json({ success: true, data: { items, counts, pagination: { page, total, pages: Math.ceil(total / limit) } } });
  } catch (error) { next(error); }
};
exports.getReview = async (req, res, next) => {
  try {
    const model = identity(req, res);
    if (!model) return;
    const workingLocation = req.query?.location || req.headers?.["x-working-location"];
    let geoFilter = {};
    if (req.managementStaff) {
      try {
        geoFilter = await geo.recordFilter(req.managementStaff, workingLocation, "records.read");
      } catch (err) {
        return res.status(err.status || 403).json({ success: false, message: err.message });
      }
    }
    const item = await model.findOne({ $and: [{ _id: req.params.id }, eligible, geoFilter] })
      .select("-availability.unavailableDates -availability.unavailableSlots").select("+moderation.history")
      .populate("createdBy", "firstName surname email")
      .populate("moderation.history.reviewer", "firstName surname")
      .lean();
    if (!item) return res.status(404).json({ success: false, message: "Submitted listing not found" });
    const dataRestrictions = req.managementStaff?.dataRestrictions || [];
    const maskPii =
      dataRestrictions.includes("attendee_pii") ||
      dataRestrictions.includes("identity_documents");
    res.json({ success: true, data: serialize(item, req.params.type, maskPii) });
  } catch (error) { next(error); }
};
exports.decide = async (req, res, next) => {
  try {
    const model = identity(req, res);
    if (!model) return;
    const { decision, reason = "", updatedAt } = req.body;
    if (!decisions.includes(decision) || typeof reason !== "string" || reason.trim().length > 2000 ||
        (decision !== "APPROVED" && !reason.trim()) || typeof updatedAt !== "string" || !Number.isFinite(Date.parse(updatedAt))) {
      return res.status(400).json({ success: false, message: "Choose a valid decision, provide a reason for removal, and reload the current listing." });
    }
    const workingLocation = req.query?.location || req.headers?.["x-working-location"];
    let geoFilter = {};
    if (req.managementStaff) {
      try {
        geoFilter = await geo.recordFilter(req.managementStaff, workingLocation, "records.unlist");
      } catch (err) {
        return res.status(err.status || 403).json({ success: false, message: err.message });
      }
    }
    const item = await model.findOne({ $and: [{ _id: req.params.id }, eligible, geoFilter] }).lean();
    if (!item) return res.status(404).json({ success: false, message: "Submitted listing not found" });
    if (req.params.type === "event" && item.status === "CANCELLED") {
      return res.status(409).json({ success: false, message: "A cancelled event cannot be restored through moderation. Its buyer refund records must remain intact." });
    }
    if (decision === "APPROVED" && (item.status === "COMPLETED" ||
        (req.params.type === "event" && item.schedule?.to && new Date(item.schedule.to) <= new Date()))) {
      return res.status(409).json({ success: false, message: "An ended event cannot be made live. Its schedule must be updated first." });
    }
    if (decision === "APPROVED" && req.params.type === "event") {
      const {
        getEffectiveEventSettings,
        validateEventPayload,
        organiserMeetsPublishingRequirements,
      } = require("../../services/eventSettings.service");
      const settings = await getEffectiveEventSettings(item.managementLocation);
      const errors = validateEventPayload({ ...item, status: "LISTED" }, settings, {
        publishing: true,
        requireComplete: true,
        existing: true,
      });
      if (errors.length) return res.status(400).json({ success: false, message: errors[0], errors });
      const owner = await User.findById(item.createdBy).select("isIdentityVerified vendorAccountCode").lean();
      if (!organiserMeetsPublishingRequirements(owner)) {
        return res.status(409).json({
          success: false,
          message: "The event organiser must complete identity verification (KYC) and payout account setup before this event can be approved.",
        });
      }
    }
    if (decision === "APPROVED" && req.params.type === "event-center") {
      const {
        getEventCenterSettings,
        validateVenuePayload,
        payoutReadinessError,
      } = require("../../services/eventCenterSettings.service");
      const settings = await getEventCenterSettings();
      const errors = validateVenuePayload({ ...item, status: "LISTED" }, settings, {
        publishing: true,
        requireComplete: true,
        existing: true,
      });
      if (errors.length) return res.status(400).json({ success: false, message: errors[0], errors });
      const owner = await User.findById(item.createdBy).select("isIdentityVerified vendorAccountCode bankDetails").lean();
      if (settings.publishing?.requireIdentityVerification !== false && !owner?.isIdentityVerified) {
        return res.status(409).json({
          success: false,
          message: "The venue owner must complete identity verification (KYC) before this listing can be approved.",
        });
      }
      const payoutErr = payoutReadinessError(owner, item);
      if (payoutErr) {
        return res.status(409).json({
          success: false,
          message: payoutErr,
        });
      }
    }
    const listingStatus = decision === "APPROVED" ? "LISTED" : "UNLISTED";
    const now = new Date();
    // Decision and history are written atomically; updatedAt prevents stale reviews and duplicate retries.
    const result = await model.findOneAndUpdate({ _id: item._id, updatedAt: new Date(updatedAt) }, {
      $set: { status: listingStatus, "moderation.status": decision, "moderation.reason": reason.trim(),
        "moderation.reviewedAt": now, "moderation.reviewedBy": req.user.id },
      $push: { "moderation.history": { decision, reason: reason.trim(), previousStatus: item.status,
        listingStatus, reviewer: req.user.id, createdAt: now } },
    }, { new: true, runValidators: true });
    if (!result) return res.status(409).json({ success: false, message: "This listing changed during review. Refresh it before deciding." });
    await recordAdminAction({
      req,
      action: decision === "APPROVED" ? "LISTING_APPROVED" : decision === "UNLISTED" ? "LISTING_UNLISTED" : "LISTING_MODERATION_DECIDED",
      targetType: req.params.type === "event" ? "Event" : "EventCenter",
      targetId: result._id,
      previousValue: { status: item.status, moderationStatus: item.moderation?.status || "PENDING" },
      newValue: { status: result.status, moderationStatus: decision },
      metadata: { reason: reason.trim(), listingType: req.params.type },
    });

    try {
      const trimmedReason = reason.trim();
      const displayName = result.title || result.venueName || "your listing";
      const isVenue = req.params.type === "event-center";
      if (isVenue) {
        const { recordVenueActivity } = require("../../services/recordAudit.service");
        await recordVenueActivity({
          eventCenter: result,
          organiser: result.createdBy,
          action: decision === "APPROVED" ? "VENUE_PUBLISHED" : "VENUE_STATUS_CHANGED",
          actorId: null,
          actorRole: "ADMIN",
          summary:
            decision === "APPROVED"
              ? `Moderator approved and published "${displayName}".`
              : `Moderator ${decision === "CANCELLED" ? "rejected" : "unlisted"} "${displayName}".`,
          reason: trimmedReason,
          previousValue: { status: item.status, moderationStatus: item.moderation?.status || "PENDING" },
          newValue: { status: result.status, moderationStatus: decision },
          req,
        });
      } else {
        const { recordEventActivity } = require("../../services/recordAudit.service");
        await recordEventActivity({
          event: result._id,
          eventDoc: result,
          organiser: result.createdBy,
          action: decision === "APPROVED" ? "EVENT_PUBLISHED" : "EVENT_STATUS_CHANGED",
          actorId: null,
          actorRole: "ADMIN",
          summary:
            decision === "APPROVED"
              ? `Moderator approved and published "${displayName}".`
              : `Moderator ${decision === "CANCELLED" ? "rejected" : "unlisted"} "${displayName}".`,
          reason: trimmedReason,
          previousValue: { status: item.status, moderationStatus: item.moderation?.status || "PENDING" },
          newValue: { status: result.status, moderationStatus: decision },
          req,
        });
      }
      if (result.createdBy) {
        const { dispatchNotification, NOTIFICATION_TYPES } = require("../../services/notification");
        const title =
          decision === "APPROVED"
            ? `${isVenue ? "Event center" : "Event"} approved & live`
            : decision === "CANCELLED"
              ? `${isVenue ? "Event center" : "Event"} requires changes`
              : `${isVenue ? "Event center" : "Event"} unlisted by moderation`;
        const message =
          decision === "APPROVED"
            ? `"${displayName}" has been approved by moderation and is now live.`
            : `"${displayName}" was ${decision === "CANCELLED" ? "not approved" : "unlisted"} by moderation${trimmedReason ? `: ${trimmedReason}` : "."}`;
        await dispatchNotification({
          recipientId: result.createdBy,
          type: NOTIFICATION_TYPES.SYSTEM,
          title,
          message,
          data: {
            targetRole: "organiser",
            listingType: req.params.type,
            ...(isVenue
              ? { eventCenterId: String(result._id), venueId: String(result._id) }
              : { eventId: String(result._id), screen: "EventDetails" }),
          },
        });
      }
    } catch (notifyErr) {
      console.error("[MODERATION HOST NOTIFY ERROR]", notifyErr?.message || notifyErr);
    }

    res.json({ success: true, data: { id: result._id, status: result.status } });
  } catch (error) { next(error); }
};
