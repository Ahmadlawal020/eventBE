const mongoose = require("mongoose");
const Event = require("../../models/client/event.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const User = require("../../models/client/user.schema");
const {
  recordAdminAction,
} = require("../../services/management/adminAudit.service");
const geo = require("../../services/management/geography.service");

const LISTING_MODELS = {
  event: {
    model: Event,
    targetType: "Event",
    titleField: "title",
    populate: "createdBy",
  },
  "event-center": {
    model: EventCenter,
    targetType: "EventCenter",
    titleField: "venueName",
    populate: "createdBy",
  },
};

const getListings = async (req, res) => {
  try {
    const {
      type = "all",
      status,
      archived,
      search,
      eventType,
      venueType,
      timing,
      sort = "newest",
      page = 1,
      limit = 20,
    } = req.query;

    const workingLocation = req.query.location || req.headers["x-working-location"];
    let geoFilter = {};
    try {
      geoFilter = await geo.recordFilter(req.managementStaff, workingLocation, "records.read");
    } catch (err) {
      return res.status(err.status || 403).json({ success: false, message: err.message });
    }

    const requestedTypes = type === "all" ? ["event", "event-center"] : [type];
    const pageNumber = Math.max(1, Number(page) || 1);
    const limitNumber = Math.min(100, Math.max(1, Number(limit) || 20));
    const skip = (pageNumber - 1) * limitNumber;
    const searchExpression = search
      ? new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")
      : null;
    const matchingCreators = searchExpression
      ? await User.find({
        $or: [
          { firstName: searchExpression },
          { surname: searchExpression },
          { email: searchExpression },
        ],
      })
        .select("_id")
        .limit(250)
        .lean()
      : [];
    const matchingCreatorIds = matchingCreators.map((creator) => creator._id);

    const geoMatch = geoFilter.managementLocation ? [{ $match: geoFilter }] : [];

    const eventMetricsPromise = requestedTypes.includes("event")
      ? Event.aggregate([
        ...geoMatch,
        {
          $facet: {
            summary: [
              {
                $group: {
                  _id: null,
                  total: { $sum: 1 },
                  listed: {
                    $sum: {
                      $cond: [{ $eq: ["$status", "LISTED"] }, 1, 0],
                    },
                  },
                  actionRequired: {
                    $sum: {
                      $cond: [{ $eq: ["$status", "ACTION_REQUIRED"] }, 1, 0],
                    },
                  },
                  inProgress: {
                    $sum: {
                      $cond: [{ $eq: ["$status", "IN_PROGRESS"] }, 1, 0],
                    },
                  },
                  unlisted: {
                    $sum: {
                      $cond: [{ $eq: ["$status", "UNLISTED"] }, 1, 0],
                    },
                  },
                  completed: {
                    $sum: {
                      $cond: [{ $eq: ["$status", "COMPLETED"] }, 1, 0],
                    },
                  },
                  cancelled: {
                    $sum: {
                      $cond: [{ $eq: ["$status", "CANCELLED"] }, 1, 0],
                    },
                  },
                  upcoming: {
                    $sum: {
                      $cond: [{ $gte: ["$schedule.to", new Date()] }, 1, 0],
                    },
                  },
                  past: {
                    $sum: {
                      $cond: [{ $lt: ["$schedule.to", new Date()] }, 1, 0],
                    },
                  },
                  capacity: { $sum: { $ifNull: ["$capacity", 0] } },
                  views: { $sum: { $ifNull: ["$performance.views", 0] } },
                  clicks: {
                    $sum: { $ifNull: ["$performance.clicks", 0] },
                  },
                  wishlists: {
                    $sum: { $ifNull: ["$performance.wishlists", 0] },
                  },
                  reach: { $sum: { $ifNull: ["$performance.reach", 0] } },
                  shares: {
                    $sum: { $ifNull: ["$performance.shares", 0] },
                  },
                  ticketSales: {
                    $sum: { $ifNull: ["$performance.ticketSales", 0] },
                  },
                  revenue: {
                    $sum: { $ifNull: ["$performance.revenue", 0] },
                  },
                },
              },
            ],
            categories: [
              { $match: { eventType: { $exists: true, $ne: null } } },
              { $group: { _id: "$eventType", count: { $sum: 1 } } },
              { $sort: { count: -1, _id: 1 } },
              { $limit: 8 },
            ],
          },
        },
      ])
      : Promise.resolve([]);

    const isActiveVenueExpr = { $not: [{ $ifNull: ["$archivedAt", false] }] };
    const isArchivedVenueExpr = { $ne: [{ $ifNull: ["$archivedAt", null] }, null] };

    const venueMetricsPromise = requestedTypes.includes("event-center")
      ? EventCenter.aggregate([
        ...geoMatch,
        {
          $facet: {
            summary: [
              {
                $group: {
                  _id: null,
                  total: { $sum: 1 },
                  activeTotal: {
                    $sum: { $cond: [isActiveVenueExpr, 1, 0] },
                  },
                  archived: {
                    $sum: { $cond: [isArchivedVenueExpr, 1, 0] },
                  },
                  listed: {
                    $sum: {
                      $cond: [{ $and: [{ $eq: ["$status", "LISTED"] }, isActiveVenueExpr] }, 1, 0],
                    },
                  },
                  actionRequired: {
                    $sum: {
                      $cond: [{ $and: [{ $eq: ["$status", "ACTION_REQUIRED"] }, isActiveVenueExpr] }, 1, 0],
                    },
                  },
                  inProgress: {
                    $sum: {
                      $cond: [{ $and: [{ $eq: ["$status", "IN_PROGRESS"] }, isActiveVenueExpr] }, 1, 0],
                    },
                  },
                  unlisted: {
                    $sum: {
                      $cond: [{ $and: [{ $eq: ["$status", "UNLISTED"] }, isActiveVenueExpr] }, 1, 0],
                    },
                  },
                  instantBooking: {
                    $sum: {
                      $cond: [{ $eq: ["$bookingSettings", "INSTANT"] }, 1, 0],
                    },
                  },
                  reviewBooking: {
                    $sum: {
                      $cond: [{ $eq: ["$bookingSettings", "REVIEW"] }, 1, 0],
                    },
                  },
                  totalCapacity: {
                    $sum: { $ifNull: ["$capacity.max", 0] },
                  },
                  views: {
                    $sum: { $ifNull: ["$performance.views", 0] },
                  },
                  clicks: {
                    $sum: { $ifNull: ["$performance.clicks", 0] },
                  },
                  reach: {
                    $sum: { $ifNull: ["$performance.reach", 0] },
                  },
                  wishlists: {
                    $sum: { $ifNull: ["$performance.wishlists", 0] },
                  },
                  shares: {
                    $sum: { $ifNull: ["$performance.shares", 0] },
                  },
                  pendingInquiries: {
                    $sum: {
                      $ifNull: ["$performance.pendingInquiries", 0],
                    },
                  },
                  bookings: {
                    $sum: { $ifNull: ["$performance.bookings", 0] },
                  },
                  revenue: {
                    $sum: { $ifNull: ["$performance.revenue", 0] },
                  },
                },
              },
            ],
            categories: [
              { $match: { venueType: { $exists: true, $ne: null } } },
              { $group: { _id: "$venueType", count: { $sum: 1 } } },
              { $sort: { count: -1, _id: 1 } },
              { $limit: 8 },
            ],
          },
        },
      ])
      : Promise.resolve([]);

    const [results, eventMetricRows, venueMetricRows] = await Promise.all([
      Promise.all(
        requestedTypes
          .filter((item) => LISTING_MODELS[item])
          .map(async (listingType) => {
            const config = LISTING_MODELS[listingType];
            const query = { ...geoFilter };

            if (status && !(listingType === "event-center" && archived === "only")) {
              query.status = status;
            }
            if (listingType === "event-center") {
              if (archived === "only") {
                query.archivedAt = { $ne: null };
              } else if (archived === "active") {
                query.archivedAt = null;
              }
            }
            if (searchExpression) {
              query.$or = [
                { [config.titleField]: searchExpression },
                { shortDescription: searchExpression },
                { "location.addressString": searchExpression },
                { "location.area": searchExpression },
                { "location.city": searchExpression },
                { "location.country": searchExpression },
                { createdBy: { $in: matchingCreatorIds } },
              ];
            }

            if (listingType === "event") {
              if (eventType) query.eventType = eventType;
              if (timing === "upcoming")
                query["schedule.to"] = { $gte: new Date() };
              if (timing === "past") query["schedule.to"] = { $lt: new Date() };
            }
            if (listingType === "event-center" && venueType) {
              query.venueType = venueType;
            }

            const sortOptions = {
              newest: { createdAt: -1 },
              oldest: { createdAt: 1 },
              recently_archived:
                listingType === "event-center"
                  ? { archivedAt: -1, updatedAt: -1 }
                  : { createdAt: -1 },
              start_soon:
                listingType === "event"
                  ? { "schedule.from": 1 }
                  : { createdAt: -1 },
              title: { [config.titleField]: 1 },
              capacity:
                listingType === "event-center"
                  ? { "capacity.max": -1 }
                  : { createdAt: -1 },
              most_viewed: { "performance.views": -1 },
              most_engaged: { "performance.engagement": -1 },
              most_sold: { "performance.ticketSales": -1 },
              most_booked:
                listingType === "event-center"
                  ? { "performance.bookings": -1 }
                  : { createdAt: -1 },
            };

            let itemsQuery = config.model
              .find(query)
              .populate(config.populate, "firstName surname email");
            if (listingType === "event-center") {
              itemsQuery = itemsQuery.populate("archivedBy", "firstName surname email");
            }
            const [items, total] = await Promise.all([
              itemsQuery
                .select(
                  `${config.titleField} shortDescription status images eventType venueType schedule location capacity totalArea basePrice weekendPrice bookingSettings amenities supportedEvents safety availability entry performance archivedAt archivedBy archiveReasons legalHold createdBy createdAt updatedAt`,
                )
                .sort(sortOptions[sort] || sortOptions.newest)
                .skip(type === "all" ? 0 : skip)
                .limit(limitNumber)
                .lean(),
              config.model.countDocuments(query),
            ]);

            return {
              type: listingType,
              total,
              items: items.map((item) => ({
                ...item,
                listingType,
                displayName: item[config.titleField],
              })),
            };
          }),
      ),
      eventMetricsPromise,
      venueMetricsPromise,
    ]);

    const listings = results.flatMap((result) => result.items);
    const total = results.reduce((sum, result) => sum + result.total, 0);
    const eventMetricFacet = eventMetricRows[0] || {};
    const eventMetrics = eventMetricFacet.summary?.[0] || {};
    const venueMetricFacet = venueMetricRows[0] || {};
    const venueMetrics = venueMetricFacet.summary?.[0] || {};

    const dataRestrictions = req.managementStaff?.dataRestrictions || [];
    if (
      dataRestrictions.includes("attendee_pii") ||
      dataRestrictions.includes("identity_documents")
    ) {
      for (const item of listings) {
        if (item.createdBy && typeof item.createdBy === "object") {
          item.createdBy.email = "[Restricted]";
          item.createdBy.phoneNumber = "[Restricted]";
        }
        if (item.archivedBy && typeof item.archivedBy === "object") {
          item.archivedBy.email = "[Restricted]";
        }
      }
    }
    if (dataRestrictions.includes("financial_data")) {
      for (const item of listings) {
        if (item.performance) {
          item.performance.revenue = 0;
          item.performance.ticketSales = 0;
        }
      }
      if (eventMetrics) {
        eventMetrics.revenue = 0;
        eventMetrics.ticketSales = 0;
      }
      if (venueMetrics) {
        venueMetrics.revenue = 0;
        venueMetrics.bookings = 0;
      }
    }

    res.status(200).json({
      success: true,
      data: {
        listings: listings.slice(0, limitNumber),
        metrics: {
          events: {
            total: eventMetrics.total || 0,
            listed: eventMetrics.listed || 0,
            actionRequired: eventMetrics.actionRequired || 0,
            inProgress: eventMetrics.inProgress || 0,
            unlisted: eventMetrics.unlisted || 0,
            cancelled: eventMetrics.cancelled || 0,
            completed: eventMetrics.completed || 0,
            upcoming: eventMetrics.upcoming || 0,
            past: eventMetrics.past || 0,
            capacity: eventMetrics.capacity || 0,
            views: eventMetrics.views || 0,
            clicks: eventMetrics.clicks || 0,
            wishlists: eventMetrics.wishlists || 0,
            reach: eventMetrics.reach || 0,
            shares: eventMetrics.shares || 0,
            ticketSales: eventMetrics.ticketSales || 0,
            revenue: eventMetrics.revenue || 0,
            categories: eventMetricFacet.categories || [],
          },
          eventCenters: {
            total: venueMetrics.activeTotal || 0,
            allTotal: venueMetrics.total || 0,
            archived: venueMetrics.archived || 0,
            listed: venueMetrics.listed || 0,
            actionRequired: venueMetrics.actionRequired || 0,
            inProgress: venueMetrics.inProgress || 0,
            unlisted: venueMetrics.unlisted || 0,
            instantBooking: venueMetrics.instantBooking || 0,
            reviewBooking: venueMetrics.reviewBooking || 0,
            totalCapacity: venueMetrics.totalCapacity || 0,
            views: venueMetrics.views || 0,
            clicks: venueMetrics.clicks || 0,
            reach: venueMetrics.reach || 0,
            wishlists: venueMetrics.wishlists || 0,
            shares: venueMetrics.shares || 0,
            pendingInquiries: venueMetrics.pendingInquiries || 0,
            bookings: venueMetrics.bookings || 0,
            revenue: venueMetrics.revenue || 0,
            categories: venueMetricFacet.categories || [],
          },
        },
        pagination: {
          total,
          page: pageNumber,
          pages: Math.ceil(total / limitNumber),
        },
      },
    });
  } catch (error) {
    console.error("[ADMIN GET LISTINGS ERROR]", error);
    res
      .status(500)
      .json({ success: false, message: "Server error fetching listings" });
  }
};

const getListingDetails = async (req, res) => {
  try {
    const { type, id } = req.params;
    const config = LISTING_MODELS[type];

    if (!config) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid listing type" });
    }
    if (!mongoose.isValidObjectId(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid listing ID" });
    }

    let detailsQuery = config.model
      .findById(id)
      .populate(
        "createdBy",
        "firstName surname email phoneNumber roles isActive",
      )
      .populate("coOrganisers", "firstName surname email")
      .populate("staff", "firstName surname email");
    if (type === "event-center") {
      detailsQuery = detailsQuery.populate("archivedBy", "firstName surname email");
    }
    const listing = await detailsQuery.lean();

    if (!listing) {
      return res
        .status(404)
        .json({ success: false, message: "Listing not found" });
    }

    // Management must never see organiser manual/off-platform booking entries embedded in venue availability.
    if (type === "event-center" && listing.availability) {
      if (Array.isArray(listing.availability.unavailableDates)) {
        listing.availability.unavailableDates =
          listing.availability.unavailableDates.filter((entry) => entry?.type !== "MANUAL");
      }
      if (Array.isArray(listing.availability.unavailableSlots)) {
        listing.availability.unavailableSlots =
          listing.availability.unavailableSlots.filter((entry) => entry?.type !== "MANUAL");
      }
    }

    if (!geo.isGlobal(req.managementStaff)) {
      const allowed = await geo.locationsFor(req.managementStaff, "records.read");
      const allowedIds = new Set(allowed.map((l) => String(l._id)));
      if (
        !listing.managementLocation ||
        !allowedIds.has(String(listing.managementLocation))
      ) {
        return res.status(404).json({
          success: false,
          message: "Listing not found or not accessible in your region",
        });
      }
    }

    const ActivityModel =
      type === "event-center"
        ? require("../../models/client/venueActivity.schema")
        : require("../../models/client/eventActivity.schema");
    const activityFilter =
      type === "event-center"
        ? {
            eventCenter: id,
            action: {
              $in: [
                "VENUE_CREATED",
                "VENUE_UPDATED",
                "VENUE_PUBLISHED",
                "VENUE_STATUS_CHANGED",
                "VENUE_ARCHIVED",
                "VENUE_PRICE_UPDATED",
                "VENUE_POLICY_UPDATED",
                "OPERATIONAL_HOURS_UPDATED",
              ],
            },
          }
        : {
            event: id,
            action: {
              $in: [
                "EVENT_CREATED",
                "EVENT_UPDATED",
                "EVENT_PUBLISHED",
                "EVENT_STATUS_CHANGED",
                "EVENT_RESCHEDULED",
                "EVENT_CANCELLED",
                "TICKET_PRICE_UPDATED",
                "TICKET_CAPACITY_UPDATED",
              ],
            },
          };

    const recentActivity = await ActivityModel.find(activityFilter)
      .select(
        "action actorRole actorSnapshot summary reason previousValue newValue createdAt",
      )
      .sort({ createdAt: -1 })
      .limit(25)
      .lean();

    const dataRestrictions = req.managementStaff?.dataRestrictions || [];
    if (
      dataRestrictions.includes("attendee_pii") ||
      dataRestrictions.includes("identity_documents")
    ) {
      if (listing.createdBy && typeof listing.createdBy === "object") {
        listing.createdBy.email = "[Restricted]";
        listing.createdBy.phoneNumber = "[Restricted]";
      }
      if (listing.archivedBy && typeof listing.archivedBy === "object") {
        listing.archivedBy.email = "[Restricted]";
      }
      if (Array.isArray(listing.coOrganisers)) {
        listing.coOrganisers.forEach((co) => {
          if (co && typeof co === "object") co.email = "[Restricted]";
        });
      }
      if (Array.isArray(listing.staff)) {
        listing.staff.forEach((st) => {
          if (st && typeof st === "object") st.email = "[Restricted]";
        });
      }
      recentActivity.forEach((act) => {
        if (act?.actorSnapshot?.email) {
          act.actorSnapshot.email = "[Restricted]";
        }
      });
    }
    if (dataRestrictions.includes("financial_data")) {
      if (listing.performance) {
        listing.performance.revenue = 0;
        listing.performance.ticketSales = 0;
      }
    }

    let activeUpcomingBookingsCount = 0;
    let historicalBookingsCount = 0;
    let refundsCount = 0;
    if (type === "event-center") {
      const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
      const EventCenterRefund = require("../../models/client/eventCenterRefund.schema");
      [activeUpcomingBookingsCount, historicalBookingsCount, refundsCount] =
        await Promise.all([
          EventCenterBooking.countDocuments({
            eventCenter: listing._id,
            status: { $in: ["ACTIVE", "CONFIRMED", "PENDING_REVIEW"] },
            "selectedDates.date": { $gte: new Date() },
          }),
          EventCenterBooking.countDocuments({ eventCenter: listing._id }),
          EventCenterRefund.countDocuments({ eventCenterId: listing._id }),
        ]);
    }

    res.status(200).json({
      success: true,
      data: {
        listing: {
          ...listing,
          listingType: type,
          displayName: listing[config.titleField],
          recentActivity,
          ...(type === "event-center"
            ? {
                activeUpcomingBookingsCount,
                historicalBookingsCount,
                refundsCount,
              }
            : {}),
        },
      },
    });
  } catch (error) {
    console.error("[ADMIN GET LISTING DETAILS ERROR]", error);
    res.status(500).json({
      success: false,
      message: "Server error fetching listing details",
    });
  }
};

const updateListingStatus = async (req, res, next) => {
  try {
    const { type, id } = req.params;
    const { status, reason } = req.body;
    const config = LISTING_MODELS[type];

    if (!config) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid listing type" });
    }

    if (
      !["IN_PROGRESS", "ACTION_REQUIRED", "LISTED", "UNLISTED"].includes(status)
    ) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid listing status" });
    }

    const listing = await config.model.findById(id);
    if (!listing) {
      return res
        .status(404)
        .json({ success: false, message: "Listing not found" });
    }

    // Management must never see organiser manual/off-platform booking entries embedded in venue availability.
    if (type === "event-center" && listing.availability) {
      if (Array.isArray(listing.availability.unavailableDates)) {
        listing.availability.unavailableDates =
          listing.availability.unavailableDates.filter((entry) => entry?.type !== "MANUAL");
      }
      if (Array.isArray(listing.availability.unavailableSlots)) {
        listing.availability.unavailableSlots =
          listing.availability.unavailableSlots.filter((entry) => entry?.type !== "MANUAL");
      }
    }

    if (!geo.isGlobal(req.managementStaff)) {
      const allowed = await geo.locationsFor(req.managementStaff, "records.unlist");
      const allowedIds = new Set(allowed.map((l) => String(l._id)));
      if (
        !listing.managementLocation ||
        !allowedIds.has(String(listing.managementLocation))
      ) {
        return res.status(403).json({
          success: false,
          message: "You do not have permission to moderate listings for this location",
        });
      }
    }

    if (type === "event" && listing.status === "CANCELLED" && status !== "CANCELLED") {
      return res.status(409).json({
        success: false,
        message: "A cancelled event cannot be transitioned to another status. Its buyer refund records must remain intact.",
      });
    }

    if (listing.status === "COMPLETED" && status !== "COMPLETED" && status !== "UNLISTED") {
      return res.status(409).json({
        success: false,
        message: "A completed listing cannot be reverted to an active or draft status.",
      });
    }

    if (type === "event-center" && listing.archivedAt) {
      return res.status(409).json({
        success: false,
        message: "This event center was removed by the organiser and is archived for record-keeping and dispute review. Its status cannot be changed.",
      });
    }

    if (status === "LISTED" || status === "UNLISTED") {
      const isUnreviewedDraft =
        listing.status === "IN_PROGRESS" && !listing.moderation?.reviewedAt;
      if (isUnreviewedDraft && status === "LISTED") {
        return res.status(409).json({
          success: false,
          message:
            "Draft listings cannot be published directly. The organiser must submit the listing for review first.",
        });
      }
      if (isUnreviewedDraft && status === "UNLISTED") {
        const trimmedReason = typeof reason === "string" ? reason.trim() : "";
        if (!trimmedReason) {
          return res.status(400).json({
            success: false,
            message: "Provide a reason before unlisting a draft.",
          });
        }
        const now = new Date();
        const updated = await config.model.findOneAndUpdate(
          { _id: listing._id, updatedAt: listing.updatedAt },
          {
            $set: {
              status: "UNLISTED",
              "moderation.status": "UNLISTED",
              "moderation.reason": trimmedReason,
              "moderation.reviewedAt": now,
              "moderation.reviewedBy": req.user.id,
            },
            $push: {
              "moderation.history": {
                decision: "UNLISTED",
                reason: trimmedReason,
                previousStatus: listing.status,
                listingStatus: "UNLISTED",
                reviewer: req.user.id,
                createdAt: now,
              },
            },
          },
          { new: true, runValidators: true },
        );
        if (!updated) {
          return res.status(409).json({
            success: false,
            message: "This listing changed during review. Refresh it before deciding.",
          });
        }
        await recordAdminAction({
          req,
          action: "LISTING_UNLISTED",
          targetType: config.targetType,
          targetId: updated._id,
          previousValue: { status: listing.status, moderationStatus: listing.moderation?.status || "PENDING" },
          newValue: { status: updated.status, moderationStatus: "UNLISTED" },
          metadata: { reason: trimmedReason, listingType: type },
        });
        try {
          const displayName = updated.title || updated.venueName || "your listing";
          if (type === "event-center") {
            const { recordVenueActivity } = require("../../services/recordAudit.service");
            await recordVenueActivity({
              eventCenter: updated,
              organiser: updated.createdBy,
              action: "VENUE_STATUS_CHANGED",
              actorId: null,
              actorRole: "ADMIN",
              summary: `Moderator unlisted draft "${displayName}".`,
              reason: trimmedReason,
              previousValue: { status: listing.status },
              newValue: { status: "UNLISTED" },
              req,
            });
          } else if (type === "event") {
            const { recordEventActivity } = require("../../services/recordAudit.service");
            await recordEventActivity({
              event: updated._id,
              eventDoc: updated,
              organiser: updated.createdBy,
              action: "EVENT_STATUS_CHANGED",
              actorId: null,
              actorRole: "ADMIN",
              summary: `Moderator unlisted draft "${displayName}".`,
              reason: trimmedReason,
              previousValue: { status: listing.status },
              newValue: { status: "UNLISTED" },
              req,
            });
          }
          if (updated.createdBy) {
            const { dispatchNotification, NOTIFICATION_TYPES } = require("../../services/notification");
            await dispatchNotification({
              recipientId: updated.createdBy,
              type: NOTIFICATION_TYPES.SYSTEM,
              title: `${type === "event-center" ? "Event center" : "Event"} unlisted by moderation`,
              message: `"${displayName}" was unlisted by moderation: ${trimmedReason}`,
              data: {
                targetRole: "organiser",
                listingType: type,
                ...(type === "event-center"
                  ? { eventCenterId: String(updated._id), venueId: String(updated._id) }
                  : { eventId: String(updated._id), screen: "EventDetails" }),
              },
            });
          }
        } catch (notifyErr) {
          console.error("[ADMIN UNLIST DRAFT NOTIFY ERROR]", notifyErr?.message || notifyErr);
        }
        return res.status(200).json({
          success: true,
          message: "Listing status updated",
          data: { id: updated._id, status: updated.status },
        });
      }
      req.body = {
        decision: status === "LISTED" ? "APPROVED" : "UNLISTED",
        reason: reason || "",
        updatedAt: req.body.updatedAt || listing.updatedAt.toISOString(),
      };
      return require("./moderation.controller").decide(req, res, next);
    }

    const previousValue = { status: listing.status };
    const updated = await config.model.findOneAndUpdate(
      { _id: listing._id, updatedAt: listing.updatedAt },
      { $set: { status } },
      { new: true, runValidators: true },
    );
    if (!updated) return res.status(409).json({ success: false, message: "Listing changed or was removed by a moderator. Reload and use content moderation to restore it." });
    listing.status = updated.status;

    await recordAdminAction({
      req,
      action: "LISTING_STATUS_UPDATED",
      targetType: config.targetType,
      targetId: listing._id,
      previousValue,
      newValue: { status },
      metadata: { reason, listingType: type },
    });

    try {
      const displayName = updated.title || updated.venueName || "your listing";
      if (type === "event-center") {
        const { recordVenueActivity } = require("../../services/recordAudit.service");
        await recordVenueActivity({
          eventCenter: updated,
          organiser: updated.createdBy,
          action: "VENUE_STATUS_CHANGED",
          actorId: null,
          actorRole: "ADMIN",
          summary: `Platform support updated status of "${displayName}" to ${status}.`,
          reason: typeof reason === "string" ? reason.trim() : "",
          previousValue,
          newValue: { status },
          req,
        });
      } else if (type === "event") {
        const { recordEventActivity } = require("../../services/recordAudit.service");
        await recordEventActivity({
          event: updated._id,
          eventDoc: updated,
          organiser: updated.createdBy,
          action: "EVENT_STATUS_CHANGED",
          actorId: null,
          actorRole: "ADMIN",
          summary: `Platform support updated status of "${displayName}" to ${status}.`,
          reason: typeof reason === "string" ? reason.trim() : "",
          previousValue,
          newValue: { status },
          req,
        });
      }
      if (updated.createdBy && previousValue.status !== status) {
        const { dispatchNotification, NOTIFICATION_TYPES } = require("../../services/notification");
        const trimmedReason = typeof reason === "string" ? reason.trim() : "";
        await dispatchNotification({
          recipientId: updated.createdBy,
          type: NOTIFICATION_TYPES.SYSTEM,
          title: `${type === "event-center" ? "Event center" : "Event"} status updated`,
          message: `"${displayName}" status was updated to ${status} by platform support${trimmedReason ? `: ${trimmedReason}` : "."}`,
          data: {
            targetRole: "organiser",
            listingType: type,
            ...(type === "event-center"
              ? { eventCenterId: String(updated._id), venueId: String(updated._id) }
              : { eventId: String(updated._id), screen: "EventDetails" }),
          },
        });
      }
    } catch (notifyErr) {
      console.error("[ADMIN STATUS UPDATE NOTIFY ERROR]", notifyErr?.message || notifyErr);
    }

    res.status(200).json({
      success: true,
      message: "Listing status updated",
      data: { id: listing._id, status: listing.status },
    });
  } catch (error) {
    console.error("[ADMIN UPDATE LISTING STATUS ERROR]", error);
    res.status(500).json({
      success: false,
      message: "Server error updating listing status",
    });
  }
};

const EVENT_ALLOWED_FIELDS = [
  "title",
  "shortDescription",
  "description",
  "eventType",
  "ageRestriction",
  "schedule",
  "location",
  "capacity",
  "highlights",
  "amenities",
  "safety",
  "entry",
];

const VENUE_ALLOWED_FIELDS = [
  "venueName",
  "shortDescription",
  "description",
  "venueType",
  "location",
  "capacity",
  "totalArea",
  "amenities",
  "supportedEvents",
  "basePrice",
  "weekendPrice",
  "venueRules",
  "customVenueRules",
  "safety",
  "safetyConsiderations",
  "bookingSettings",
  "checkIn",
  "checkOut",
];

const updateListing = async (req, res) => {
  try {
    const { type, id } = req.params;
    const config = LISTING_MODELS[type];

    if (!config) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid listing type" });
    }

    const listing = await config.model.findById(id);
    if (!listing) {
      return res
        .status(404)
        .json({ success: false, message: "Listing not found" });
    }

    // Management must never see organiser manual/off-platform booking entries embedded in venue availability.
    if (type === "event-center" && listing.availability) {
      if (Array.isArray(listing.availability.unavailableDates)) {
        listing.availability.unavailableDates =
          listing.availability.unavailableDates.filter((entry) => entry?.type !== "MANUAL");
      }
      if (Array.isArray(listing.availability.unavailableSlots)) {
        listing.availability.unavailableSlots =
          listing.availability.unavailableSlots.filter((entry) => entry?.type !== "MANUAL");
      }
    }

    if (!geo.isGlobal(req.managementStaff)) {
      const allowed = await geo.locationsFor(req.managementStaff, "settings.write");
      const allowedIds = new Set(allowed.map((l) => String(l._id)));
      if (
        !listing.managementLocation ||
        !allowedIds.has(String(listing.managementLocation))
      ) {
        return res.status(403).json({
          success: false,
          message: "You do not have edit permission for this location",
        });
      }
    }

    const allowedFields =
      type === "event" ? EVENT_ALLOWED_FIELDS : VENUE_ALLOWED_FIELDS;
    const previousSnapshot = listing.toObject ? listing.toObject() : { ...listing };
    const previousValue = {};
    const newValue = {};

    for (const field of allowedFields) {
      if (req.body[field] !== undefined) {
        previousValue[field] = previousSnapshot[field];
        newValue[field] = req.body[field];
      }
    }

    if (Object.keys(newValue).length === 0) {
      return res
        .status(400)
        .json({ success: false, message: "No valid fields to update" });
    }

    let activeVenueBookings = [];
    let venueOperationalChanges = [];
    let activeEventTickets = [];
    let eventOperationalChanges = [];

    if (type === "event") {
      if (newValue.location) {
        const prevLoc = previousSnapshot.location || {};
        const nextLoc = newValue.location || {};
        newValue.location = {
          ...prevLoc,
          ...nextLoc,
          coordinates: {
            latitude: nextLoc.coordinates?.latitude ?? prevLoc.coordinates?.latitude,
            longitude: nextLoc.coordinates?.longitude ?? prevLoc.coordinates?.longitude,
          },
        };
      }

      const candidateEvent = { ...previousSnapshot, ...newValue };
      const {
        getEffectiveEventSettings,
        validateEventPayload,
      } = require("../../services/eventSettings.service");
      const settings = await getEffectiveEventSettings(listing.managementLocation);
      const validationErrors = validateEventPayload(candidateEvent, settings, {
        publishing: listing.status === "LISTED",
        existing: true,
        changes: newValue,
      });
      if (validationErrors.length) {
        return res.status(400).json({
          success: false,
          message: validationErrors.join("; "),
          errors: validationErrors,
        });
      }

      const {
        findActiveEventTickets,
        evaluateEventPostBookingEdit,
      } = require("../../services/listingBookingGuard.service");
      activeEventTickets = await findActiveEventTickets(listing._id, listing.occurrence || 0);
      if (activeEventTickets.length > 0) {
        const guard = evaluateEventPostBookingEdit(
          previousSnapshot,
          candidateEvent,
          Object.keys(newValue),
        );
        if (guard.blockedReason) {
          return res.status(409).json({
            success: false,
            code: guard.code || "ACTIVE_TICKETS_LOCK",
            message: guard.blockedReason,
          });
        }
        eventOperationalChanges = guard.operationalChanges || [];
      }
    } else if (type === "event-center") {
      // Synchronize basePrice / weekendPrice units
      if (newValue.basePrice?.unit) {
        const targetUnit = newValue.basePrice.unit;
        if (newValue.weekendPrice) {
          newValue.weekendPrice = { ...newValue.weekendPrice, unit: targetUnit };
        } else if (previousSnapshot.weekendPrice) {
          newValue.weekendPrice = { ...previousSnapshot.weekendPrice, unit: targetUnit };
        }
      } else if (newValue.weekendPrice && previousSnapshot.basePrice?.unit) {
        newValue.weekendPrice = {
          ...newValue.weekendPrice,
          unit: previousSnapshot.basePrice.unit,
        };
      }

      if (newValue.location) {
        const prevLoc = previousSnapshot.location || {};
        const nextLoc = newValue.location || {};
        newValue.location = {
          ...prevLoc,
          ...nextLoc,
          coordinates: {
            latitude: nextLoc.coordinates?.latitude ?? prevLoc.coordinates?.latitude,
            longitude: nextLoc.coordinates?.longitude ?? prevLoc.coordinates?.longitude,
          },
        };
      }

      const candidateVenue = { ...previousSnapshot, ...newValue };
      const {
        getEventCenterSettings,
        validateVenuePayload,
      } = require("../../services/eventCenterSettings.service");
      const settings = await getEventCenterSettings();
      const validationErrors = validateVenuePayload(candidateVenue, settings, {
        publishing: listing.status === "LISTED",
        isListed: listing.status === "LISTED",
        existing: true,
        changes: newValue,
      });
      if (validationErrors.length) {
        return res.status(400).json({
          success: false,
          message: validationErrors.join("; "),
        });
      }

      const {
        findActiveUpcomingVenueBookings,
        evaluateVenuePostBookingEdit,
      } = require("../../services/listingBookingGuard.service");
      activeVenueBookings = await findActiveUpcomingVenueBookings(listing._id);
      if (activeVenueBookings.length > 0) {
        const guard = evaluateVenuePostBookingEdit(
          previousSnapshot,
          candidateVenue,
          Object.keys(newValue),
        );
        if (guard.blockedReason) {
          return res.status(409).json({
            success: false,
            code: guard.code || "ACTIVE_BOOKINGS_LOCK",
            message: guard.blockedReason,
          });
        }
        venueOperationalChanges = guard.operationalChanges || [];
      }

      // Preserve rate history on price edits
      if (
        listing.status !== "IN_PROGRESS" &&
        (newValue.basePrice || newValue.weekendPrice)
      ) {
        const prevBase = previousSnapshot.basePrice?.amount;
        const prevWeekend = previousSnapshot.weekendPrice?.amount;
        const prevCurrency =
          previousSnapshot.basePrice?.currency || previousSnapshot.weekendPrice?.currency;
        const nextBase = newValue.basePrice?.amount ?? prevBase;
        const nextWeekend = newValue.weekendPrice?.amount ?? prevWeekend;
        const nextCurrency =
          newValue.basePrice?.currency ??
          newValue.weekendPrice?.currency ??
          prevCurrency;
        if (
          (prevBase != null && nextBase !== prevBase) ||
          (prevWeekend != null && nextWeekend !== prevWeekend) ||
          (prevBase != null && prevWeekend == null && nextWeekend != null) ||
          (prevCurrency && nextCurrency && nextCurrency !== prevCurrency)
        ) {
          const existingHistory = Array.isArray(previousSnapshot.priceHistory)
            ? [...previousSnapshot.priceHistory]
            : [];
          listing.priceHistory = [
            ...existingHistory,
            {
              effectiveUntil: new Date(),
              basePrice: prevBase,
              weekendPrice: prevWeekend,
              currency: prevCurrency,
              updatedBy: null,
            },
          ];
        }
      }
    }

    for (const [field, val] of Object.entries(newValue)) {
      listing[field] = val;
    }

    await listing.save();

    if (type === "event-center") {
      try {
        const { recordVenueActivity } = require("../../services/recordAudit.service");
        await recordVenueActivity({
          eventCenter: listing,
          organiser: listing.createdBy,
          action:
            newValue.basePrice || newValue.weekendPrice
              ? "VENUE_PRICE_UPDATED"
              : "VENUE_UPDATED",
          actorId: null,
          actorRole: "ADMIN",
          summary: `Platform support updated venue fields (${Object.keys(newValue).join(", ")}).`,
          previousValue,
          newValue,
          req,
        });
        if (activeVenueBookings.length > 0 && venueOperationalChanges.length > 0) {
          const { notifyVenueBuyersOfListingUpdate } = require("../../services/listingBookingGuard.service");
          await notifyVenueBuyersOfListingUpdate({
            venue: listing,
            bookings: activeVenueBookings,
            changes: venueOperationalChanges,
            actorId: null,
          });
        }
      } catch (auditErr) {
        console.error("[ADMIN UPDATE VENUE ACTIVITY/NOTIFY ERROR]", auditErr?.message || auditErr);
      }
    } else if (type === "event") {
      try {
        const { recordEventActivity } = require("../../services/recordAudit.service");
        await recordEventActivity({
          event: listing._id,
          eventDoc: listing,
          organiser: listing.createdBy,
          action: "EVENT_UPDATED",
          actorId: null,
          actorRole: "ADMIN",
          summary: `Platform support updated event fields (${Object.keys(newValue).join(", ")}).`,
          previousValue,
          newValue,
          req,
        });
        if (activeEventTickets.length > 0 && eventOperationalChanges.length > 0) {
          const { notifyEventHoldersOfDetailsUpdate } = require("../../services/listingBookingGuard.service");
          await notifyEventHoldersOfDetailsUpdate({
            event: listing,
            tickets: activeEventTickets,
            changes: eventOperationalChanges,
            actorId: null,
          });
        }
      } catch (auditErr) {
        console.error("[ADMIN UPDATE EVENT ACTIVITY/NOTIFY ERROR]", auditErr?.message || auditErr);
      }
    }

    await recordAdminAction({
      req,
      action: "LISTING_DETAILS_UPDATED",
      targetType: config.targetType,
      targetId: listing._id,
      previousValue,
      newValue,
      metadata: { listingType: type },
    });

    res.status(200).json({
      success: true,
      message: "Listing updated successfully",
      data: { id: listing._id },
    });
  } catch (error) {
    console.error("[ADMIN UPDATE LISTING ERROR]", error);
    res
      .status(500)
      .json({ success: false, message: "Server error updating listing" });
  }
};

module.exports = {
  getListings,
  getListingDetails,
  updateListingStatus,
  updateListing,
};
