const mongoose = require("mongoose");
const CoOrganiserInvitation = require("../../models/client/coOrganiserInvitation.schema");
const StaffInvitation = require("../../models/client/staffInvitation.schema");
const StaffActivity = require("../../models/client/staffActivity.schema");
const User = require("../../models/client/user.schema");
const Event = require("../../models/client/event.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const geo = require("../../services/management/geography.service");

const maskPersonPii = (person) => {
  if (!person || typeof person !== "object") return person;
  return {
    ...person,
    email: person.email ? "[Restricted]" : person.email,
    phoneNumber: person.phoneNumber ? "[Restricted]" : person.phoneNumber,
  };
};

const applyTeamPiiRestrictions = (invitations, staff) => {
  const restrictions = staff?.dataRestrictions || [];
  if (
    !restrictions.includes("attendee_pii") &&
    !restrictions.includes("identity_documents")
  ) {
    return invitations;
  }
  return invitations.map((inv) => ({
    ...inv,
    coOrganiserEmail: inv.coOrganiserEmail ? "[Restricted]" : inv.coOrganiserEmail,
    staffEmail: inv.staffEmail ? "[Restricted]" : inv.staffEmail,
    host: maskPersonPii(inv.host),
    coOrganiser: maskPersonPii(inv.coOrganiser),
    organiser: maskPersonPii(inv.organiser),
    staff: maskPersonPii(inv.staff),
  }));
};

const PERSON_FIELDS =
  "firstName surname email phoneNumber profilePicture createdAt";
const LISTING_FIELDS =
  "title venueName status images location schedule createdBy";

const escapeRegex = (value = "") =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const normaliseView = (value) =>
  value === "staff" ? "staff" : "co-organisers";

const positiveInteger = (value, fallback, maximum) => {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return maximum ? Math.min(parsed, maximum) : parsed;
};

const getSummary = async (Model, includeExpired = false, listingType) => {
  const now = new Date();
  const pipeline = [];
  if (listingType && ["Event", "EventCenter"].includes(listingType)) {
    pipeline.push({ $match: { "listings.listingType": listingType } });
  }
  pipeline.push({
    $group: {
      _id: null,
      total: { $sum: 1 },
      accepted: { $sum: { $cond: [{ $eq: ["$status", "ACCEPTED"] }, 1, 0] } },
      pending: { $sum: { $cond: [{ $eq: ["$status", "PENDING"] }, 1, 0] } },
      declined: { $sum: { $cond: [{ $eq: ["$status", "DECLINED"] }, 1, 0] } },
      left: { $sum: { $cond: [{ $eq: ["$status", "LEFT"] }, 1, 0] } },
      assignments:
        listingType && ["Event", "EventCenter"].includes(listingType)
          ? {
              $sum: {
                $size: {
                  $filter: {
                    input: { $ifNull: ["$listings", []] },
                    as: "l",
                    cond: { $eq: ["$$l.listingType", listingType] },
                  },
                },
              },
            }
          : { $sum: { $size: { $ifNull: ["$listings", []] } } },
      ...(includeExpired
        ? {
            expired: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$status", "PENDING"] },
                      { $lt: ["$expiresAt", now] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
          }
        : {}),
    },
  });

  const [result = {}] = await Model.aggregate(pipeline);

  return {
    total: result.total || 0,
    accepted: result.accepted || 0,
    pending: result.pending || 0,
    declined: result.declined || 0,
    left: result.left || 0,
    assignments: result.assignments || 0,
    expired: result.expired || 0,
  };
};

const buildSearchQuery = async ({ view, status, listingType, search }) => {
  const query = {};
  const validStatuses =
    view === "staff"
      ? ["PENDING", "ACCEPTED", "DECLINED", "LEFT", "REVOKED", "CANCELLED", "REMOVED", "EXPIRED"]
      : ["PENDING", "ACCEPTED", "DECLINED", "REVOKED", "CANCELLED", "REMOVED", "EXPIRED"];

  if (validStatuses.includes(status)) query.status = status;
  if (["Event", "EventCenter"].includes(listingType)) {
    query["listings.listingType"] = listingType;
  }

  const term = typeof search === "string" ? search.trim() : "";
  if (!term) return query;

  const regex = new RegExp(escapeRegex(term), "i");
  const [people, events, eventCenters] = await Promise.all([
    User.find({
      $or: [{ firstName: regex }, { surname: regex }, { email: regex }],
    })
      .select("_id")
      .limit(250)
      .lean(),
    Event.find({ title: regex }).select("_id").limit(250).lean(),
    EventCenter.find({ venueName: regex }).select("_id").limit(250).lean(),
  ]);

  const peopleIds = people.map((person) => person._id);
  const listingIds = [...events, ...eventCenters].map((listing) => listing._id);

  query.$or =
    view === "staff"
      ? [
          { staffEmail: regex },
          { staff: { $in: peopleIds } },
          { organiser: { $in: peopleIds } },
          { "listings.listingId": { $in: listingIds } },
        ]
      : [
          { coOrganiserEmail: regex },
          { coOrganiser: { $in: peopleIds } },
          { host: { $in: peopleIds } },
          { "listings.listingId": { $in: listingIds } },
        ];

  if (mongoose.isValidObjectId(term)) query.$or.push({ _id: term });
  return query;
};

const populateListings = async (listings = []) =>
  Promise.all(
    listings.map(async (listing) => {
      const Model = listing.listingType === "Event" ? Event : EventCenter;
      const listingDetails = await Model.findById(listing.listingId)
        .select(LISTING_FIELDS)
        .populate("createdBy", PERSON_FIELDS)
        .lean();
      return { ...listing, listingDetails };
    }),
  );

const getCoOrganisers = async (req, res) => {
  try {
    const view = normaliseView(req.query.view);
    const page = positiveInteger(req.query.page, 1);
    const limit = positiveInteger(req.query.limit, 20, 100);
    const skip = (page - 1) * limit;
    const query = await buildSearchQuery({
      view,
      status: req.query.status,
      listingType: req.query.listingType,
      search: req.query.search,
    });
    const workingLocation = req.query.location || req.headers["x-working-location"];
    let geoFilter = {};
    try {
      geoFilter = await geo.recordFilter(req.managementStaff, workingLocation, "records.read");
    } catch (err) {
      return res.status(err.status || 403).json({ success: false, message: err.message });
    }
    if (Object.keys(geoFilter).length) {
      const [scopedEvents, scopedVenues] = await Promise.all([
        Event.find(geoFilter).select("_id").lean(),
        EventCenter.find(geoFilter).select("_id").lean(),
      ]);
      const scopedIds = [...scopedEvents, ...scopedVenues].map((l) => l._id);
      query["listings.listingId"] = { $in: scopedIds };
    }
    const sort =
      req.query.sort === "oldest" ? { createdAt: 1 } : { createdAt: -1 };
    const Model = view === "staff" ? StaffInvitation : CoOrganiserInvitation;
    const population =
      view === "staff"
        ? [
            { path: "organiser", select: PERSON_FIELDS },
            { path: "staff", select: PERSON_FIELDS },
          ]
        : [
            { path: "host", select: PERSON_FIELDS },
            { path: "coOrganiser", select: PERSON_FIELDS },
          ];

    const [invitations, total, coOrganiserSummary, staffSummary] =
      await Promise.all([
        Model.find(query)
          .populate(population)
          .populate("listings.listingId", LISTING_FIELDS)
          .sort(sort)
          .skip(skip)
          .limit(limit)
          .lean(),
        Model.countDocuments(query),
        getSummary(CoOrganiserInvitation, false, req.query.listingType),
        getSummary(StaffInvitation, true, req.query.listingType),
      ]);

    const safeInvitations = applyTeamPiiRestrictions(invitations, req.managementStaff);
    const pages = Math.ceil(total / limit);

    res.status(200).json({
      success: true,
      data: {
        view,
        metrics: {
          coOrganisers: coOrganiserSummary.accepted,
          staffMembers: staffSummary.accepted,
          pendingInvitations: coOrganiserSummary.pending + staffSummary.pending,
          listingAssignments:
            coOrganiserSummary.assignments + staffSummary.assignments,
          expiredInvitations: staffSummary.expired,
          totalInvitations: coOrganiserSummary.total + staffSummary.total,
        },
        summaries: {
          coOrganisers: coOrganiserSummary,
          staff: staffSummary,
        },
        invitations: safeInvitations,
        coOrganiserInvitations: view === "co-organisers" ? safeInvitations : [],
        staffInvitations: view === "staff" ? safeInvitations : [],
        pagination: { total, page, limit, pages },
      },
    });
  } catch (error) {
    console.error("[ADMIN GET EVENT TEAM ERROR]", error);
    res
      .status(500)
      .json({ success: false, message: "Server error fetching event team" });
  }
};

const getCoOrganiserDetail = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid team record ID" });
    }

    const requestedType = req.query.type;
    let recordType = requestedType === "staff" ? "staff" : "co-organiser";
    let invitation;

    if (recordType === "staff") {
      invitation = await StaffInvitation.findById(id)
        .populate("organiser", PERSON_FIELDS)
        .populate("staff", PERSON_FIELDS)
        .lean();
    } else {
      invitation = await CoOrganiserInvitation.findById(id)
        .populate("host", PERSON_FIELDS)
        .populate("coOrganiser", PERSON_FIELDS)
        .lean();

      if (!invitation && !requestedType) {
        recordType = "staff";
        invitation = await StaffInvitation.findById(id)
          .populate("organiser", PERSON_FIELDS)
          .populate("staff", PERSON_FIELDS)
          .lean();
      }
    }

    if (!invitation) {
      return res
        .status(404)
        .json({ success: false, message: "Event team record not found" });
    }

    invitation.listings = await populateListings(invitation.listings);
    const requestedListingType = req.query.listingType;
    if (
      requestedListingType &&
      ["Event", "EventCenter"].includes(requestedListingType)
    ) {
      invitation.listings = invitation.listings.filter(
        (assignment) => assignment.listingType === requestedListingType,
      );
    }

    let recentActivity = [];
    let activityCount = 0;
    if (recordType === "staff" && invitation.staff?._id) {
      const activityQuery = {
        staff: invitation.staff._id,
        organiser: invitation.organiser?._id,
      };
      [recentActivity, activityCount] = await Promise.all([
        StaffActivity.find(activityQuery)
          .sort({ createdAt: -1 })
          .limit(25)
          .populate("staff", PERSON_FIELDS)
          .populate("organiser", PERSON_FIELDS)
          .lean(),
        StaffActivity.countDocuments(activityQuery),
      ]);
    }

    const [safeInvitation] = applyTeamPiiRestrictions([invitation], req.managementStaff);
    res.status(200).json({
      success: true,
      data: {
        invitation: safeInvitation,
        recordType,
        recentActivity,
        activityCount,
      },
    });
  } catch (error) {
    console.error("[ADMIN GET EVENT TEAM DETAIL ERROR]", error);
    res.status(500).json({
      success: false,
      message: "Server error fetching event team detail",
    });
  }
};

const revokeTeamInvitation = async (req, res) => {
  try {
    const { id } = req.params;
    const { reason, type } = req.body || {};
    if (!mongoose.isValidObjectId(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid team record ID" });
    }
    const trimmedReason = typeof reason === "string" ? reason.trim() : "";
    if (trimmedReason.length < 5 || trimmedReason.length > 500) {
      return res.status(400).json({
        success: false,
        message: "Provide a revocation reason between 5 and 500 characters",
      });
    }

    let recordType = type === "staff" ? "staff" : "co-organiser";
    let Model = recordType === "staff" ? StaffInvitation : CoOrganiserInvitation;
    let doc = await Model.findById(id);

    if (!doc && !type) {
      recordType = "staff";
      Model = StaffInvitation;
      doc = await Model.findById(id);
    }

    if (!doc) {
      return res
        .status(404)
        .json({ success: false, message: "Team invitation record not found" });
    }

    if (!["PENDING", "ACCEPTED"].includes(doc.status)) {
      return res.status(409).json({
        success: false,
        message: `Cannot revoke a team record already in ${doc.status} status`,
      });
    }

    const previousStatus = doc.status;
    const staffActor = req.managementStaff;
    const actorName = staffActor
      ? `${staffActor.firstName || ""} ${staffActor.surname || ""}`.trim()
      : "Platform Administrator";
    const actorEmail = staffActor?.email || req.user?.email || "";
    const now = new Date();

    doc.status = previousStatus === "PENDING" ? "CANCELLED" : "REVOKED";
    doc.revokedAt = now;
    doc.revocationReason = trimmedReason;
    doc.permissionHistory = doc.permissionHistory || [];
    doc.permissionHistory.push({
      action: previousStatus === "PENDING" ? "CANCELLED" : "REVOKED",
      permissions: doc.permissions || [],
      listings: (doc.listings || []).map((l) => ({
        listingId: l.listingId,
        listingType: l.listingType,
      })),
      actor: null,
      actorRole: "PLATFORM_ADMIN",
      actorSnapshot: { name: actorName, email: actorEmail },
      reason: trimmedReason,
      at: now,
    });
    await doc.save();

    const memberUserId = recordType === "staff" ? doc.staff : doc.coOrganiser;
    if (memberUserId && Array.isArray(doc.listings) && doc.listings.length > 0) {
      const eventIds = doc.listings
        .filter((l) => l.listingType === "Event")
        .map((l) => l.listingId);
      const venueIds = doc.listings
        .filter((l) => l.listingType === "EventCenter")
        .map((l) => l.listingId);
      const arrayField = recordType === "staff" ? "staff" : "coOrganisers";

      await Promise.all([
        eventIds.length
          ? Event.updateMany(
              { _id: { $in: eventIds } },
              { $pull: { [arrayField]: memberUserId } },
            )
          : Promise.resolve(),
        venueIds.length
          ? EventCenter.updateMany(
              { _id: { $in: venueIds } },
              { $pull: { [arrayField]: memberUserId } },
            )
          : Promise.resolve(),
      ]);
    }

    const { recordAdminAction } = require("../../services/management/adminAudit.service");
    await recordAdminAction({
      req,
      action: "ADMIN_TEAM_ACCESS_REVOKED",
      targetType: recordType === "staff" ? "StaffInvitation" : "CoOrganiserInvitation",
      targetId: doc._id,
      previousValue: { status: previousStatus },
      newValue: { status: doc.status },
      metadata: { reason: trimmedReason, recordType },
    });

    return res.status(200).json({
      success: true,
      message: "Team access revoked",
      data: { id: doc._id, status: doc.status },
    });
  } catch (error) {
    console.error("[ADMIN REVOKE TEAM INVITATION ERROR]", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error revoking team access" });
  }
};

module.exports = {
  getCoOrganisers,
  getCoOrganiserDetail,
  revokeTeamInvitation,
};
