const crypto = require("crypto");
const mongoose = require("mongoose");
const Event = require("../../models/client/event.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const User = require("../../models/client/user.schema");
const {
  MUNASABA_VERIFICATION_PUBLIC_FIELDS,
  resolveListingModel,
  isListingMunasabaVerified,
  loadOrganiserVerificationPrerequisites,
} = require("../../services/munasabaVerification.service");
const {
  MEETING_MODES,
  VERIFICATION_STATUSES,
} = require("../../models/client/munasabaVerification.plugin");
const {
  recordAdminAction,
} = require("../../services/management/adminAudit.service");
const {
  uploadVerificationAttachment,
  getSignedAttachmentUrl,
  destroyVerificationAttachment,
} = require("../../services/management/verificationAttachment.service");
const geo = require("../../services/management/geography.service");

const escapeRegex = (value = "") =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const getStaffId = (req) => req.managementStaff?._id || req.user?.id || null;

async function findAuthorizedListing(req, model, id, selectFields) {
  if (!mongoose.isValidObjectId(id)) {
    return {
      error: { status: 400, message: "Invalid listing ID." },
      listing: null,
    };
  }

  const workingLocation =
    req.query?.location || req.headers?.["x-working-location"];
  let geoFilter = {};
  if (req.managementStaff) {
    try {
      geoFilter = await geo.recordFilter(
        req.managementStaff,
        workingLocation,
        "records.read",
      );
    } catch (err) {
      return {
        error: {
          status: err.status || 403,
          message: err.message || "Access denied for this region.",
        },
        listing: null,
      };
    }
  }

  const query =
    Object.keys(geoFilter).length > 0
      ? { $and: [{ _id: id }, geoFilter] }
      : { _id: id };

  const listing = await model.findOne(query).select(selectFields);
  if (!listing) {
    return {
      error: { status: 404, message: "Listing not found." },
      listing: null,
    };
  }
  return { error: null, listing };
}

const safeNotifyOrganiser = async ({ recipient, title, message, data }) => {
  if (!recipient) return;
  try {
    const { dispatchNotification } = require("../../services/notification");
    const { NOTIFICATION_TYPES } = require("../../constants/notificationTypes");
    await dispatchNotification({
      recipient,
      type: NOTIFICATION_TYPES.SYSTEM || "SYSTEM",
      targetRole: "organiser",
      title,
      message,
      data: {
        ...data,
        targetRole: "organiser",
      },
    });
  } catch (err) {
    console.warn("[MUNASABA VERIFICATION NOTIFY]", err.message);
  }
};

const listVerificationRequests = async (req, res) => {
  try {
    const {
      type = "all",
      status,
      search,
      includeUnrequested,
      page = 1,
      limit = 20,
    } = req.query;

    if (!["all", "event", "event-center"].includes(type)) {
      return res.status(400).json({
        success: false,
        message: "Invalid type filter. Use 'all', 'event', or 'event-center'.",
      });
    }

    const workingLocation =
      req.query.location || req.headers["x-working-location"];
    let geoFilter = {};
    try {
      geoFilter = await geo.recordFilter(
        req.managementStaff,
        workingLocation,
        "records.read",
      );
    } catch (err) {
      return res
        .status(err.status || 403)
        .json({ success: false, message: err.message });
    }

    const pageNumber = Math.max(1, Number.parseInt(page, 10) || 1);
    const limitNumber = Math.min(
      100,
      Math.max(1, Number.parseInt(limit, 10) || 20),
    );
    const skip = (pageNumber - 1) * limitNumber;

    const allowUnrequested = String(includeUnrequested || "") === "true";
    const normalizedStatus =
      typeof status === "string" ? status.trim().toUpperCase() : "";

    let statusFilter = {};
    if (normalizedStatus === "PENDING_ACTION") {
      statusFilter = {
        "munasabaVerification.status": {
          $in: ["REQUESTED", "MEETING_SCHEDULED", "UNDER_REVIEW"],
        },
      };
    } else if (normalizedStatus && normalizedStatus !== "ALL") {
      if (!VERIFICATION_STATUSES.includes(normalizedStatus)) {
        return res.status(400).json({
          success: false,
          message: "Invalid status filter.",
        });
      }
      statusFilter =
        normalizedStatus === "NONE"
          ? {
              $or: [
                { "munasabaVerification.status": "NONE" },
                { "munasabaVerification.status": { $exists: false } },
                { "munasabaVerification.status": null },
              ],
            }
          : { "munasabaVerification.status": normalizedStatus };
    } else if (!allowUnrequested) {
      statusFilter = {
        "munasabaVerification.status": {
          $in: VERIFICATION_STATUSES.filter((s) => s !== "NONE"),
        },
      };
    }

    const filterParts = [{ archivedAt: null }];
    if (Object.keys(geoFilter).length > 0) filterParts.push(geoFilter);
    if (Object.keys(statusFilter).length > 0) filterParts.push(statusFilter);
    const baseFilter =
      filterParts.length === 1 ? filterParts[0] : { $and: filterParts };
    let searchCreatorIds = null;
    let searchRegex = null;
    if (search && typeof search === "string" && search.trim()) {
      searchRegex = new RegExp(escapeRegex(search.trim()), "i");
      const owners = await User.find({
        $or: [
          { firstName: searchRegex },
          { surname: searchRegex },
          { email: searchRegex },
        ],
      })
        .select("_id")
        .limit(200)
        .lean();
      searchCreatorIds = owners.map((o) => o._id);
    }

    const buildQuery = (titleField) => {
      if (!searchRegex) return baseFilter;
      const searchBranch = {
        $or: [
          { [titleField]: searchRegex },
          { createdBy: { $in: searchCreatorIds } },
        ],
      };
      return { $and: [baseFilter, searchBranch] };
    };

    const queryEvents = type === "all" || type === "event";
    const queryVenues = type === "all" || type === "event-center";
    const fetchWindow = skip + limitNumber;

    const [events, eventsTotal, venues, venuesTotal] = await Promise.all([
      queryEvents
        ? Event.find(buildQuery("title"))
            .select(
              "title status occurrence schedule location createdBy munasabaVerification createdAt",
            )
            .populate(
              "createdBy",
              "firstName surname email isIdentityVerified vendorAccountCode",
            )
            .sort({ "munasabaVerification.requestedAt": -1, updatedAt: -1 })
            .limit(fetchWindow)
            .lean()
        : [],
      queryEvents ? Event.countDocuments(buildQuery("title")) : 0,
      queryVenues
        ? EventCenter.find(buildQuery("venueName"))
            .select(
              "venueName status bookingSettings location createdBy munasabaVerification createdAt",
            )
            .populate(
              "createdBy",
              "firstName surname email isIdentityVerified vendorAccountCode",
            )
            .sort({ "munasabaVerification.requestedAt": -1, updatedAt: -1 })
            .limit(fetchWindow)
            .lean()
        : [],
      queryVenues ? EventCenter.countDocuments(buildQuery("venueName")) : 0,
    ]);

    const combined = [
      ...events.map((item) => ({
        listingType: "event",
        id: String(item._id),
        title: item.title || "Untitled event",
        status: item.status,
        occurrence: item.occurrence || 0,
        location: item.location || null,
        owner: item.createdBy || null,
        munasabaVerification: item.munasabaVerification || { status: "NONE" },
        isVerified: isListingMunasabaVerified(item, "event"),
        requestedAt: item.munasabaVerification?.requestedAt || item.createdAt,
      })),
      ...venues.map((item) => ({
        listingType: "event-center",
        id: String(item._id),
        title: item.venueName || "Untitled venue",
        status: item.status,
        bookingSettings: item.bookingSettings || "INSTANT",
        location: item.location || null,
        owner: item.createdBy || null,
        munasabaVerification: item.munasabaVerification || { status: "NONE" },
        isVerified: isListingMunasabaVerified(item, "event-center"),
        requestedAt: item.munasabaVerification?.requestedAt || item.createdAt,
      })),
    ].sort((a, b) => new Date(b.requestedAt) - new Date(a.requestedAt));

    const total = eventsTotal + venuesTotal;
    return res.status(200).json({
      success: true,
      data: {
        items: combined.slice(skip, skip + limitNumber),
        pagination: {
          total,
          page: pageNumber,
          limit: limitNumber,
          pages: Math.ceil(total / limitNumber),
        },
      },
    });
  } catch (error) {
    console.error("[ADMIN LIST MUNASABA VERIFICATIONS]", error);
    return res.status(500).json({
      success: false,
      message: "Could not fetch verification requests.",
    });
  }
};

const getVerificationDetails = async (req, res) => {
  try {
    const { model, type, titleField } = resolveListingModel(req.params.type);
    const { id } = req.params;
    const { error: authErr, listing: listingDoc } = await findAuthorizedListing(
      req,
      model,
      id,
      `${titleField} status occurrence schedule bookingSettings location createdBy managementLocation ${MUNASABA_VERIFICATION_PUBLIC_FIELDS} +munasabaVerification.dossier +munasabaVerification.meeting +munasabaVerification.history +munasabaVerification.requestNotes`,
    );
    if (authErr) {
      return res
        .status(authErr.status)
        .json({ success: false, message: authErr.message });
    }
    const listing = listingDoc.toObject ? listingDoc.toObject() : listingDoc;

    const prerequisites = await loadOrganiserVerificationPrerequisites(
      listing.createdBy,
    );

    return res.status(200).json({
      success: true,
      data: {
        listingType: type,
        listing: {
          id: String(listing._id),
          title: listing[titleField] || "",
          status: listing.status,
          occurrence: listing.occurrence ?? null,
          schedule: listing.schedule || null,
          bookingSettings: listing.bookingSettings || null,
          location: listing.location || null,
        },
        munasabaVerification: listing.munasabaVerification || { status: "NONE" },
        isVerified: isListingMunasabaVerified(listing, type),
        prerequisites,
      },
    });
  } catch (error) {
    console.error("[ADMIN GET MUNASABA VERIFICATION]", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode
        ? error.message
        : "Could not fetch verification details.",
    });
  }
};

const updateMeetingAndDossier = async (req, res) => {
  try {
    const { model, type, targetType, titleField } = resolveListingModel(req.params.type);
    const { id } = req.params;
    const { error: authErr, listing } = await findAuthorizedListing(
      req,
      model,
      id,
      `${titleField} createdBy ${MUNASABA_VERIFICATION_PUBLIC_FIELDS} +munasabaVerification.meeting +munasabaVerification.dossier`,
    );
    if (authErr) {
      return res
        .status(authErr.status)
        .json({ success: false, message: authErr.message });
    }

    const staffId = getStaffId(req);
    const previousStatus = listing.munasabaVerification?.status || "NONE";
    const previousMeeting = listing.munasabaVerification?.meeting || {};
    const { meeting, dossier, status } = req.body || {};
    const $set = {};

    if (meeting && typeof meeting === "object") {
      if (meeting.mode !== undefined && !MEETING_MODES.includes(meeting.mode)) {
        return res.status(400).json({
          success: false,
          message: `Invalid meeting mode. Use one of: ${MEETING_MODES.join(", ")}.`,
        });
      }
      for (const field of [
        "scheduledAt",
        "completedAt",
        "mode",
        "location",
        "summary",
      ]) {
        if (meeting[field] !== undefined) {
          $set[`munasabaVerification.meeting.${field}`] = meeting[field];
        }
      }
      $set["munasabaVerification.meeting.conductedBy"] = staffId;
    }

    if (dossier && typeof dossier === "object") {
      for (const field of [
        "businessName",
        "businessRegistrationNumber",
        "eventPermitRef",
        "venueOwnershipProof",
        "emergencyContact",
        "additionalNotes",
      ]) {
        if (dossier[field] !== undefined) {
          $set[`munasabaVerification.dossier.${field}`] = dossier[field];
        }
      }
      if (Array.isArray(dossier.attachments)) {
        $set["munasabaVerification.dossier.attachments"] = dossier.attachments.map(
          (att) => ({
            label: att.label,
            url: att.url,
            publicId: att.publicId,
            uploadedAt: att.uploadedAt || new Date(),
            uploadedBy: att.uploadedBy || staffId,
          }),
        );
      }
    }

    const hasDossierContent =
      dossier &&
      typeof dossier === "object" &&
      [
        "businessName",
        "businessRegistrationNumber",
        "eventPermitRef",
        "venueOwnershipProof",
        "emergencyContact",
        "additionalNotes",
      ].some(
        (field) =>
          typeof dossier[field] === "string" && dossier[field].trim().length > 0,
      );

    let nextStatus = previousStatus;
    if (status !== undefined) {
      if (!["MEETING_SCHEDULED", "UNDER_REVIEW"].includes(status)) {
        return res.status(400).json({
          success: false,
          message:
            "Meeting updates may only set status to MEETING_SCHEDULED or UNDER_REVIEW.",
        });
      }
      nextStatus = status;
    } else if (meeting?.completedAt) {
      nextStatus = "UNDER_REVIEW";
    } else if (
      meeting?.scheduledAt &&
      ["NONE", "REQUESTED"].includes(previousStatus)
    ) {
      nextStatus = "MEETING_SCHEDULED";
    } else if (previousStatus === "NONE" && hasDossierContent) {
      nextStatus = "UNDER_REVIEW";
    }
    $set["munasabaVerification.status"] = nextStatus;

    const updated = await model
      .findByIdAndUpdate(
        id,
        {
          $set,
          $push: {
            "munasabaVerification.history": {
              action: "MEETING_UPDATED",
              previousStatus,
              nextStatus,
              reason:
                typeof req.body?.reason === "string"
                  ? req.body.reason.trim().slice(0, 1000)
                  : "Updated verification meeting or dossier",
              actor: staffId,
              actorModel: "Staff",
              createdAt: new Date(),
            },
          },
        },
        { new: true, runValidators: true },
      )
      .select(
        `${MUNASABA_VERIFICATION_PUBLIC_FIELDS} +munasabaVerification.meeting +munasabaVerification.dossier`,
      );

    await recordAdminAction({
      req,
      adminId: staffId,
      action: "MUNASABA_VERIFICATION_MEETING_UPDATED",
      targetType,
      targetId: id,
      previousValue: { status: previousStatus },
      newValue: { status: nextStatus },
      metadata: { listingType: type },
    });

    const nextMeeting = updated?.munasabaVerification?.meeting || {};
    const prevScheduledMs = previousMeeting.scheduledAt
      ? new Date(previousMeeting.scheduledAt).getTime()
      : null;
    const nextScheduledMs = nextMeeting.scheduledAt
      ? new Date(nextMeeting.scheduledAt).getTime()
      : null;
    const meetingDetailsChanged = Boolean(
      meeting &&
        typeof meeting === "object" &&
        nextScheduledMs &&
        (prevScheduledMs !== nextScheduledMs ||
          (meeting.mode !== undefined && previousMeeting.mode !== nextMeeting.mode) ||
          (meeting.location !== undefined && previousMeeting.location !== nextMeeting.location)),
    );

    const listingTitle = listing[titleField] || "your listing";
    const modeLabels = {
      IN_PERSON: "In person",
      VIDEO: "Video call",
      SITE_VISIT: "Site visit",
    };

    if (previousStatus !== "UNDER_REVIEW" && nextStatus === "UNDER_REVIEW") {
      await safeNotifyOrganiser({
        recipient: listing.createdBy,
        title: "Verification under review",
        message: `Your Munasaba Verified request for "${listingTitle}" is now under review.`,
        data: {
          screen: "MunasabaVerification",
          targetRole: "organiser",
          listingType: type,
          listingId: String(id),
        },
      });
    } else if (
      meetingDetailsChanged ||
      (previousStatus !== "MEETING_SCHEDULED" && nextStatus === "MEETING_SCHEDULED")
    ) {
      const formattedDate = nextMeeting.scheduledAt
        ? new Date(nextMeeting.scheduledAt).toLocaleString("en-GB", {
            day: "numeric",
            month: "short",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          })
        : null;
      const modeText = nextMeeting.mode ? modeLabels[nextMeeting.mode] || nextMeeting.mode : null;
      const detailParts = [
        formattedDate,
        modeText,
        nextMeeting.location ? `Location: ${nextMeeting.location}` : null,
      ].filter(Boolean);
      const isReschedule = Boolean(prevScheduledMs && prevScheduledMs !== nextScheduledMs);
      await safeNotifyOrganiser({
        recipient: listing.createdBy,
        title: isReschedule
          ? "Verification meeting updated"
          : "Verification meeting scheduled",
        message: detailParts.length
          ? `Verification meeting for "${listingTitle}": ${detailParts.join(" · ")}.`
          : `Management scheduled a verification meeting for "${listingTitle}". Open Event Settings to view details.`,
        data: {
          screen: "MunasabaVerification",
          targetRole: "organiser",
          listingType: type,
          listingId: String(id),
        },
      });
    }

    return res.status(200).json({
      success: true,
      message: "Verification meeting and dossier updated.",
      data: updated?.munasabaVerification || null,
    });
  } catch (error) {
    console.error("[ADMIN UPDATE MUNASABA MEETING]", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode
        ? error.message
        : "Could not update verification meeting.",
    });
  }
};

const decideVerification = async (req, res) => {
  try {
    const { model, type, targetType, titleField } = resolveListingModel(
      req.params.type,
    );
    const { id } = req.params;

    const { decision, reason } = req.body || {};
    const normalizedDecision = String(decision || "").toUpperCase();
    if (!["VERIFY", "REJECT", "REVOKE"].includes(normalizedDecision)) {
      return res.status(400).json({
        success: false,
        message: "Decision must be VERIFY, REJECT, or REVOKE.",
      });
    }

    const cleanReason = typeof reason === "string" ? reason.trim().slice(0, 1000) : "";
    if (["REJECT", "REVOKE"].includes(normalizedDecision) && !cleanReason) {
      return res.status(400).json({
        success: false,
        message: `A reason is required to ${normalizedDecision.toLowerCase()} verification.`,
      });
    }

    const { error: authErr, listing } = await findAuthorizedListing(
      req,
      model,
      id,
      `${titleField} createdBy occurrence munasabaVerification`,
    );
    if (authErr) {
      return res
        .status(authErr.status)
        .json({ success: false, message: authErr.message });
    }

    const staffId = getStaffId(req);
    const previousStatus = listing.munasabaVerification?.status || "NONE";
    const now = new Date();
    const $set = {};
    let nextStatus;

    if (normalizedDecision === "VERIFY") {
      const prereq = await loadOrganiserVerificationPrerequisites(listing.createdBy);
      if (!prereq.isIdentityVerified) {
        return res.status(409).json({
          success: false,
          message:
            "Organiser must complete KYC identity verification before receiving Munasaba Verified.",
        });
      }
      if (!prereq.hasSubaccount) {
        return res.status(409).json({
          success: false,
          message:
            "Organiser must connect a Paystack subaccount before this listing can be Munasaba Verified.",
        });
      }
      if (prereq.openRefundDebt.overdueOrDisputedCount > 0) {
        const n = prereq.openRefundDebt.overdueOrDisputedCount;
        return res.status(409).json({
          success: false,
          message: `Cannot approve Munasaba Verified while the organiser has ${n} overdue or disputed refund obligation${n === 1 ? "" : "s"}. Resolve those refunds first.`,
        });
      }
      nextStatus = "VERIFIED";
      $set["munasabaVerification.status"] = nextStatus;
      $set["munasabaVerification.verifiedAt"] = now;
      $set["munasabaVerification.verifiedBy"] = staffId;
      $set["munasabaVerification.verifiedOccurrence"] =
        type === "event" ? listing.occurrence || 0 : null;
      $set["munasabaVerification.rejectedAt"] = null;
      $set["munasabaVerification.rejectionReason"] = null;
      $set["munasabaVerification.revokedAt"] = null;
      $set["munasabaVerification.revocationReason"] = null;
    } else if (normalizedDecision === "REJECT") {
      nextStatus = "REJECTED";
      $set["munasabaVerification.status"] = nextStatus;
      $set["munasabaVerification.rejectedAt"] = now;
      $set["munasabaVerification.rejectedBy"] = staffId;
      $set["munasabaVerification.rejectionReason"] = cleanReason;
    } else {
      if (previousStatus !== "VERIFIED") {
        return res.status(409).json({
          success: false,
          message: "Only currently verified listings can be revoked.",
        });
      }
      nextStatus = "REVOKED";
      $set["munasabaVerification.status"] = nextStatus;
      $set["munasabaVerification.revokedAt"] = now;
      $set["munasabaVerification.revokedBy"] = staffId;
      $set["munasabaVerification.revocationReason"] = cleanReason;
    }

    const updated = await model
      .findByIdAndUpdate(
        id,
        {
          $set,
          $push: {
            "munasabaVerification.history": {
              action: normalizedDecision,
              previousStatus,
              nextStatus,
              reason: cleanReason || `Management decision: ${normalizedDecision}`,
              actor: staffId,
              actorModel: "Staff",
              createdAt: now,
            },
          },
        },
        { new: true, runValidators: true },
      )
      .select("munasabaVerification");

    await recordAdminAction({
      req,
      adminId: staffId,
      action: `MUNASABA_VERIFICATION_${normalizedDecision}`,
      targetType,
      targetId: id,
      previousValue: { status: previousStatus },
      newValue: { status: nextStatus, reason: cleanReason || undefined },
      metadata: { listingType: type },
    });

    if (normalizedDecision === "REVOKE") {
      try {
        const {
          expirePendingSplitCheckouts,
        } = require("../../services/munasabaVerification.service");
        await expirePendingSplitCheckouts({
          listingType: type,
          listingId: id,
          reason: cleanReason,
        });
      } catch (expireErr) {
        console.error(
          "[MUNASABA VERIFICATION EXPIRE PENDING SPLIT]",
          expireErr?.message || expireErr,
        );
      }
    }

    if (["REVOKE", "VERIFY"].includes(normalizedDecision) && listing.createdBy) {
      const complianceSync = require("../../services/listingComplianceSync.service");
      if (
        mongoose.connection.readyState === 1 ||
        Boolean(complianceSync.syncUserListingsCompliance?.mock)
      ) {
        try {
          await complianceSync.syncUserListingsCompliance(listing.createdBy, {
            throwOnError: false,
          });
        } catch (syncErr) {
          console.error("[MUNASABA VERIFICATION COMPLIANCE SYNC]", syncErr?.message || syncErr);
        }
      }
    }

    const listingTitle = listing[titleField] || "your listing";
    const noticeMap = {
      VERIFY: {
        title: "Munasaba Verified approved",
        message: `"${listingTitle}" is now Munasaba Verified. New paid bookings will use Paystack split payments.`,
      },
      REJECT: {
        title: "Munasaba Verified not approved",
        message: `"${listingTitle}" was not approved for Munasaba Verified: ${cleanReason}`,
      },
      REVOKE: {
        title: "Munasaba Verified revoked",
        message: `Munasaba Verified status for "${listingTitle}" was revoked: ${cleanReason}. New bookings will use escrow.`,
      },
    };
    await safeNotifyOrganiser({
      recipient: listing.createdBy,
      ...noticeMap[normalizedDecision],
      data: {
        screen: "MunasabaVerification",
        targetRole: "organiser",
        listingType: type,
        listingId: String(id),
      },
    });

    return res.status(200).json({
      success: true,
      message: `Verification decision (${normalizedDecision}) recorded.`,
      data: updated?.munasabaVerification || null,
    });
  } catch (error) {
    console.error("[ADMIN DECIDE MUNASABA VERIFICATION]", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode
        ? error.message
        : "Could not record verification decision.",
    });
  }
};

const uploadVerificationDossierAttachment = async (req, res) => {
  let uploaded = null;
  try {
    const { model, type, targetType } = resolveListingModel(req.params.type);
    const { id } = req.params;
    const { fileBase64, label, fileName } = req.body || {};

    const rawLabel =
      typeof label === "string" && label.trim()
        ? label.trim()
        : typeof fileName === "string" && fileName.trim()
          ? fileName.trim()
          : "";
    const cleanLabel = rawLabel.slice(0, 120);
    if (!cleanLabel) {
      return res.status(400).json({
        success: false,
        message: "Provide a document label (e.g., CAC Certificate or Event Permit).",
      });
    }

    const { error: authErr, listing } = await findAuthorizedListing(
      req,
      model,
      id,
      "munasabaVerification.status +munasabaVerification.dossier",
    );
    if (authErr) {
      return res
        .status(authErr.status)
        .json({ success: false, message: authErr.message });
    }

    uploaded = await uploadVerificationAttachment(
      fileBase64,
      "munasaba-verification",
    );

    const staffId = getStaffId(req);
    const previousStatus = listing.munasabaVerification?.status || "NONE";
    const nextStatus = previousStatus === "NONE" ? "UNDER_REVIEW" : previousStatus;
    const attachment = {
      attachmentId: crypto.randomUUID(),
      label: cleanLabel,
      publicId: uploaded.publicId,
      format: uploaded.format,
      resourceType: uploaded.resourceType,
      mimeType: uploaded.mimeType,
      bytes: uploaded.bytes,
      uploadedAt: uploaded.uploadedAt,
      uploadedBy: staffId,
      uploadedByModel: "Staff",
    };

    await model.findByIdAndUpdate(
      id,
      {
        $set: { "munasabaVerification.status": nextStatus },
        $push: {
          "munasabaVerification.dossier.attachments": attachment,
          "munasabaVerification.history": {
            action: "ATTACHMENT_UPLOADED",
            previousStatus,
            nextStatus,
            reason: `Uploaded credential document: ${cleanLabel}`,
            actor: staffId,
            actorModel: "Staff",
            createdAt: attachment.uploadedAt,
          },
        },
      },
      { new: true, runValidators: true },
    );

    // Attachment is now referenced in MongoDB; never destroy it on post-write errors.
    uploaded = null;

    await recordAdminAction({
      req,
      adminId: staffId,
      action: "MUNASABA_VERIFICATION_ATTACHMENT_UPLOADED",
      targetType,
      targetId: id,
      newValue: {
        attachmentId: attachment.attachmentId,
        label: attachment.label,
        format: attachment.format,
        bytes: attachment.bytes,
      },
      metadata: { listingType: type },
    });

    return res.status(201).json({
      success: true,
      message: "Credential document uploaded.",
      data: { attachment, status: nextStatus },
    });
  } catch (error) {
    if (uploaded?.publicId) {
      await destroyVerificationAttachment(uploaded);
    }
    console.error("[ADMIN UPLOAD MUNASABA ATTACHMENT]", error);
    return res.status(error.statusCode || error.status || 500).json({
      success: false,
      message:
        error.statusCode || error.status
          ? error.message
          : "Could not upload credential document.",
    });
  }
};

const getVerificationAttachmentUrl = async (req, res) => {
  try {
    const { model } = resolveListingModel(req.params.type);
    const { id, attachmentId } = req.params;
    const { error: authErr, listing } = await findAuthorizedListing(
      req,
      model,
      id,
      "munasabaVerification.status +munasabaVerification.dossier",
    );
    if (authErr) {
      return res
        .status(authErr.status)
        .json({ success: false, message: authErr.message });
    }

    const attachments = listing.munasabaVerification?.dossier?.attachments || [];
    const attachment = attachments.find(
      (att) =>
        att.attachmentId === attachmentId || att.publicId === attachmentId,
    );
    if (!attachment) {
      return res.status(404).json({
        success: false,
        message: "Credential document not found.",
      });
    }

    const url = getSignedAttachmentUrl(attachment, 300);
    if (!url) {
      return res.status(404).json({
        success: false,
        message: "No downloadable file is linked to this attachment.",
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        url,
        label: attachment.label,
        format: attachment.format,
        mimeType: attachment.mimeType,
        uploadedAt: attachment.uploadedAt,
      },
    });
  } catch (error) {
    console.error("[ADMIN GET MUNASABA ATTACHMENT]", error);
    return res.status(error.statusCode || error.status || 500).json({
      success: false,
      message:
        error.statusCode || error.status
          ? error.message
          : "Could not open credential document.",
    });
  }
};

const deleteVerificationDossierAttachment = async (req, res) => {
  try {
    const { model, type, targetType } = resolveListingModel(req.params.type);
    const { id, attachmentId } = req.params;
    const { error: authErr, listing } = await findAuthorizedListing(
      req,
      model,
      id,
      "munasabaVerification.status +munasabaVerification.dossier",
    );
    if (authErr) {
      return res
        .status(authErr.status)
        .json({ success: false, message: authErr.message });
    }

    const attachments = listing.munasabaVerification?.dossier?.attachments || [];
    const attachment = attachments.find(
      (att) =>
        att.attachmentId === attachmentId || att.publicId === attachmentId,
    );
    if (!attachment) {
      return res.status(404).json({
        success: false,
        message: "Credential document not found.",
      });
    }

    const staffId = getStaffId(req);
    const status = listing.munasabaVerification?.status || "NONE";
    const pullFilter = attachment.attachmentId
      ? { attachmentId: attachment.attachmentId }
      : { publicId: attachment.publicId };

    await model.findByIdAndUpdate(id, {
      $pull: { "munasabaVerification.dossier.attachments": pullFilter },
      $push: {
        "munasabaVerification.history": {
          action: "ATTACHMENT_REMOVED",
          previousStatus: status,
          nextStatus: status,
          reason: `Removed credential document: ${attachment.label || attachmentId}`,
          actor: staffId,
          actorModel: "Staff",
          createdAt: new Date(),
        },
      },
    });

    await destroyVerificationAttachment(attachment);

    await recordAdminAction({
      req,
      adminId: staffId,
      action: "MUNASABA_VERIFICATION_ATTACHMENT_REMOVED",
      targetType,
      targetId: id,
      previousValue: {
        attachmentId: attachment.attachmentId,
        label: attachment.label,
        publicId: attachment.publicId,
      },
      metadata: { listingType: type },
    });

    return res.status(200).json({
      success: true,
      message: "Attachment removed.",
    });
  } catch (error) {
    console.error("[ADMIN DELETE MUNASABA ATTACHMENT]", error);
    return res.status(error.statusCode || error.status || 500).json({
      success: false,
      message:
        error.statusCode || error.status
          ? error.message
          : "Could not remove credential document.",
    });
  }
};

module.exports = {
  listVerificationRequests,
  getVerificationDetails,
  updateMeetingAndDossier,
  uploadVerificationDossierAttachment,
  getVerificationAttachmentUrl,
  deleteVerificationDossierAttachment,
  decideVerification,
};
