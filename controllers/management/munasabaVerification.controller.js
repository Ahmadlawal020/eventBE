const mongoose = require("mongoose");
const Event = require("../../models/client/event.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const User = require("../../models/client/user.schema");
const {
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
const geo = require("../../services/management/geography.service");

const escapeRegex = (value = "") =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const getStaffId = (req) => req.managementStaff?._id || req.user?.id || null;

const safeNotifyOrganiser = async ({ recipient, title, message, data }) => {
  if (!recipient) return;
  try {
    const { dispatchNotification } = require("../../services/notification");
    const { NOTIFICATION_TYPES } = require("../../constants/notificationTypes");
    await dispatchNotification({
      recipient,
      type: NOTIFICATION_TYPES.SYSTEM || "SYSTEM",
      title,
      message,
      data,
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

    const statusFilter =
      status && status !== "all"
        ? VERIFICATION_STATUSES.includes(status.toUpperCase())
          ? { "munasabaVerification.status": status.toUpperCase() }
          : null
        : {
            "munasabaVerification.status": {
              $in: VERIFICATION_STATUSES.filter((s) => s !== "NONE"),
            },
          };

    if (!statusFilter) {
      return res.status(400).json({
        success: false,
        message: "Invalid status filter.",
      });
    }

    const baseFilter = { ...geoFilter, ...statusFilter };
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
      return {
        ...baseFilter,
        $or: [
          { [titleField]: searchRegex },
          { createdBy: { $in: searchCreatorIds } },
        ],
      };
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
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid listing ID." });
    }

    const listing = await model
      .findById(id)
      .select(
        `${titleField} status occurrence schedule bookingSettings location createdBy managementLocation munasabaVerification +munasabaVerification.dossier +munasabaVerification.meeting +munasabaVerification.history +munasabaVerification.requestNotes`,
      )
      .lean();

    if (!listing) {
      return res.status(404).json({ success: false, message: "Listing not found." });
    }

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
    const { model, type, targetType } = resolveListingModel(req.params.type);
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid listing ID." });
    }

    const listing = await model
      .findById(id)
      .select(
        "munasabaVerification +munasabaVerification.meeting +munasabaVerification.dossier",
      );
    if (!listing) {
      return res.status(404).json({ success: false, message: "Listing not found." });
    }

    const staffId = getStaffId(req);
    const previousStatus = listing.munasabaVerification?.status || "NONE";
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
    } else if (meeting?.scheduledAt && ["NONE", "REQUESTED"].includes(previousStatus)) {
      nextStatus = "MEETING_SCHEDULED";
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
        "munasabaVerification +munasabaVerification.meeting +munasabaVerification.dossier",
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
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid listing ID." });
    }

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

    const listing = await model
      .findById(id)
      .select(`${titleField} createdBy occurrence munasabaVerification`);
    if (!listing) {
      return res.status(404).json({ success: false, message: "Listing not found." });
    }

    const staffId = getStaffId(req);
    const previousStatus = listing.munasabaVerification?.status || "NONE";
    const now = new Date();
    const $set = {};
    let nextStatus;

    if (normalizedDecision === "VERIFY") {
      const owner = await User.findById(listing.createdBy)
        .select("isIdentityVerified vendorAccountCode")
        .lean();
      if (!owner?.isIdentityVerified) {
        return res.status(409).json({
          success: false,
          message:
            "Organiser must complete KYC identity verification before receiving Munasaba Verified.",
        });
      }
      if (!owner?.vendorAccountCode) {
        return res.status(409).json({
          success: false,
          message:
            "Organiser must connect a Paystack subaccount before this listing can be Munasaba Verified.",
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
        screen: type === "event" ? "EventDetails" : "VenueDetails",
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

module.exports = {
  listVerificationRequests,
  getVerificationDetails,
  updateMeetingAndDossier,
  decideVerification,
};
