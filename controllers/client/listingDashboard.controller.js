const Event = require("../../models/client/event.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const Conversation = require("../../models/client/conversation.schema");
const { occurrenceEnded } = require("../../services/eventOccurrence.service");
const mongoose = require("mongoose");

/**
 * @desc    Get aggregate listing statistics for an organiser across all their events and venues
 * @route   GET /api/organiser/listing-stats
 * @access  Private (Organiser only)
 */
const getOrganiserListingStats = async (req, res) => {
  const organiserId = req.user.id;

  try {
    // 1. Fetch Organiser's Events (Created or Co-organised, NOT where user is staff)
    const events = await Event.find({
      $or: [
        { createdBy: organiserId },
        { coOrganisers: organiserId },
      ],
      staff: { $ne: organiserId },
    }).select("performance status schedule occurrence").lean();

    // 2. Fetch Organiser's Event Centers (Created or Co-organised, NOT where user is staff)
    const eventCenters = await EventCenter.find({
      archivedAt: null,
      $or: [
        { createdBy: organiserId },
        { coOrganisers: organiserId },
      ],
      staff: { $ne: organiserId },
    }).select("performance status").lean();

    const allListings = [...events, ...eventCenters];

    if (allListings.length === 0) {
      return res.status(200).json({
        success: true,
        data: {
          aggregate: {
            totalListings: 0,
            activeListings: 0,
            totalViews: 0,
            totalWishlists: 0,
            totalReach: 0,
            totalEngagement: 0,
            totalMessages: 0,
            totalShares: 0,
            eventCount: 0,
            eventCenterCount: 0,
            publishedEventCount: 0,
            publishedEventCenterCount: 0,
            hasDraftEvent: false,
            hasDraftEventCenter: false,
          },
        },
      });
    }

    // 3. Aggregate Performance
    let totalViews = 0;
    let totalWishlists = 0;
    let totalReach = 0;
    let totalEngagement = 0;
    let totalMessages = 0;
    let totalShares = 0;
    let activeListings = 0;

    events.forEach((e) => {
      if (e.status === "LISTED" && !occurrenceEnded(e)) activeListings++;
    });
    eventCenters.forEach((v) => {
      if (v.status === "LISTED") activeListings++;
    });

    allListings.forEach((l) => {
      const p = l.performance || {};
      totalViews += p.views || 0;
      totalWishlists += p.wishlists || 0;
      totalReach += p.reach || 0;
      totalEngagement += p.engagement || 0;
      totalMessages += p.messages || 0;
      totalShares += p.shares || 0;
    });

    const publishedEventCount = events.filter((e) => e.status !== "IN_PROGRESS").length;
    const publishedEventCenterCount = eventCenters.filter((v) => v.status !== "IN_PROGRESS").length;

    res.status(200).json({
      success: true,
      data: {
        aggregate: {
          totalListings: allListings.length,
          activeListings,
          totalViews,
          totalWishlists,
          totalReach,
          totalEngagement,
          totalMessages,
          totalShares,
          eventCount: events.length,
          eventCenterCount: eventCenters.length,
          publishedEventCount,
          publishedEventCenterCount,
          hasDraftEvent: events.some((e) => e.status === "IN_PROGRESS"),
          hasDraftEventCenter: eventCenters.some((v) => v.status === "IN_PROGRESS"),
        },
      },
    });
  } catch (error) {
    console.error("[GET ORGANISER LISTING STATS ERROR]", error);
    res.status(500).json({ success: false, message: "Server error fetching listing statistics" });
  }
};

/**
 * @desc    Get detailed performance statistics for a single listing (Event or Event Center)
 * @route   GET /api/organiser/listing-stats/:id
 * @access  Private (Organiser/Co-organiser/Staff)
 */
const getSingleListingStats = async (req, res) => {
  const { id } = req.params;
  const { type } = req.query; // 'event' or 'event-center'
  const organiserId = req.user.id;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid listing ID" });
  }

  try {
    const isEvent = type === "event";
    const listing = isEvent
      ? await Event.findOne({
        _id: id,
        $or: [
          { createdBy: organiserId },
          { coOrganisers: organiserId },
          { staff: organiserId },
        ],
      })
        .select("title images status performance eventType schedule occurrence location")
        .lean()
      : await EventCenter.findOne({
        _id: id,
        archivedAt: null,
        $or: [
          { createdBy: organiserId },
          { coOrganisers: organiserId },
          { staff: organiserId },
        ],
      })
        .select("venueName images status performance venueType location basePrice")
        .lean();

    if (!listing) {
      return res.status(404).json({ success: false, message: "Listing not found or access denied" });
    }

    const contextType = isEvent ? "Event" : "EventCenter";
    const [conversationCount, pendingConversationCount] = await Promise.all([
      Conversation.countDocuments({ contextId: listing._id, contextType }),
      Conversation.countDocuments({ contextId: listing._id, contextType, isReplied: false }),
    ]);

    const performance = listing.performance || {};
    const views = performance.views || 0;
    const clicks = performance.clicks || 0;
    const wishlists = performance.wishlists || 0;
    const shares = performance.shares || 0;
    const messages = Math.max(conversationCount, performance.messages || 0);
    const pendingInquiries =
      conversationCount > 0 ? pendingConversationCount : (performance.pendingInquiries || 0);
    const responseRate =
      messages > 0
        ? Math.round(((messages - Math.min(messages, pendingInquiries)) / messages) * 100)
        : null;

    res.status(200).json({
      success: true,
      data: {
        listing: {
          id: listing._id,
          title: listing.title || listing.venueName,
          type: isEvent ? "event" : "event-center",
          status:
            isEvent && listing.status === "LISTED" && occurrenceEnded(listing)
              ? "COMPLETED"
              : listing.status || "IN_PROGRESS",
          image: listing.images?.[0]?.url || "",
          eventType: listing.eventType || null,
          venueType: listing.venueType || null,
          subtitle: isEvent
            ? Event.eventLabels?.[listing.eventType] || listing.eventType
            : listing.venueType,
          location: listing.location?.city || "",
          schedule: listing.schedule || null,
          basePrice: listing.basePrice || null,
        },
        stats: {
          views,
          clicks,
          wishlists,
          shares,
          messages,
          pendingInquiries,
          responseRate,
        },
      },
    });
  } catch (error) {
    console.error("[GET SINGLE LISTING STATS ERROR]", error);
    res.status(500).json({ success: false, message: "Server error fetching listing performance" });
  }
};

module.exports = {
  getOrganiserListingStats,
  getSingleListingStats,
};
