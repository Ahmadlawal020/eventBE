const User = require("../../models/client/user.schema");
const CoOrganiserInvitation = require("../../models/client/coOrganiserInvitation.schema");
const Event = require("../../models/client/event.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const mongoose = require("mongoose");

/**
 * Get Aggregated Co-Organiser Statistics for Organiser Dashboard
 */
exports.getOrganiserCoOrganiserStats = async (req, res) => {
  try {
    const organiserId = req.user.id;

    // 1. Get all co-organisers associated with organiser's listings
    const [events, centers] = await Promise.all([
      Event.find({ createdBy: organiserId }).select("coOrganisers title"),
      EventCenter.find({ createdBy: organiserId }).select("coOrganisers venueName"),
    ]);

    const coOrganiserMap = new Map(); // Store coOrganiserId -> count of shared listings
    let sharedListingsCount = 0;

    events.forEach(e => {
      if (e.coOrganisers && e.coOrganisers.length > 0) {
        sharedListingsCount++;
        e.coOrganisers.forEach(id => {
          const strId = id.toString();
          coOrganiserMap.set(strId, (coOrganiserMap.get(strId) || 0) + 1);
        });
      }
    });

    centers.forEach(c => {
      if (c.coOrganisers && c.coOrganisers.length > 0) {
        sharedListingsCount++;
        c.coOrganisers.forEach(id => {
          const strId = id.toString();
          coOrganiserMap.set(strId, (coOrganiserMap.get(strId) || 0) + 1);
        });
      }
    });

    const activeCoOrganisersCount = coOrganiserMap.size;

    // 2. Get pending invitations
    const pendingInvites = await CoOrganiserInvitation.countDocuments({
      host: organiserId,
      status: "PENDING"
    });

    res.json({
      success: true,
      data: {
        activeCoOrganisers: activeCoOrganisersCount,
        sharedListings: sharedListingsCount,
        pendingInvitations: pendingInvites,
      }
    });
  } catch (error) {
    console.error("[GET ORGANISER CO-ORGANISER STATS] ERROR:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * Get All Co-Organisers
 */
exports.getAllCoOrganisers = async (req, res) => {
  try {
    const organiserId = req.user.id;

    // 1. Get all unique co-organisers
    const [events, centers] = await Promise.all([
      Event.find({ createdBy: organiserId }).select("coOrganisers"),
      EventCenter.find({ createdBy: organiserId }).select("coOrganisers"),
    ]);

    const coOrganiserMap = new Map(); // coOrganiserId -> shared events count
    
    const countCoOrganisers = (listings) => {
      listings.forEach(listing => {
        if (listing.coOrganisers) {
          listing.coOrganisers.forEach(id => {
            const strId = id.toString();
            coOrganiserMap.set(strId, (coOrganiserMap.get(strId) || 0) + 1);
          });
        }
      });
    };

    countCoOrganisers(events);
    countCoOrganisers(centers);

    const coOrganiserIds = Array.from(coOrganiserMap.keys());

    const coOrganisers = await User.find({ _id: { $in: coOrganiserIds } })
      .select("firstName surname email profilePicture isActive createdAt");

    // Map the shared listings count to each co-organiser
    const data = coOrganisers.map(user => ({
      ...user.toObject(),
      sharedListingsCount: coOrganiserMap.get(user._id.toString())
    }));

    res.json({
      success: true,
      data,
    });
  } catch (error) {
    console.error("[GET ALL CO-ORGANISERS] ERROR:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * Get Detailed Co-Organiser Profile
 */
exports.getCoOrganiserDetailedProfile = async (req, res) => {
  try {
    const { coOrganiserId } = req.params;
    const organiserId = req.user.id;

    const coOrganiserUser = await User.findById(coOrganiserId).select("firstName surname email profilePicture isActive createdAt");
    if (!coOrganiserUser) {
      return res.status(404).json({ success: false, message: "Co-organiser not found" });
    }

    // Find active and historical invitations + unified co-organiser activity timeline
    const { getUnifiedOrganiserActivities } = require("../../services/recordAudit.service");
    const [allInvitations, activityFeed] = await Promise.all([
      CoOrganiserInvitation.find({
        host: organiserId,
        coOrganiser: coOrganiserId,
        status: { $in: ["ACCEPTED", "REMOVED", "LEFT", "REVOKED"] },
      })
        .populate("listings.listingId", "title name venueName images bannerImage type")
        .populate("permissionHistory.actor", "firstName surname email")
        .sort({ updatedAt: -1 }),
      getUnifiedOrganiserActivities({
        userId: organiserId,
        actorId: coOrganiserId,
        limit: 40,
      }),
    ]);

    const invitations = allInvitations.filter((inv) => inv.status === "ACCEPTED");
    const historicalInvitations = allInvitations.filter((inv) => inv.status !== "ACCEPTED");
    const permissionHistory = allInvitations
      .flatMap((inv) => {
        const listingLabel = (inv.listings || [])
          .map((l) => l.listingId?.title || l.listingId?.venueName)
          .filter(Boolean)
          .join(", ");
        return (inv.permissionHistory || []).map((entry) => ({
          action: entry.action,
          listingTitle: listingLabel || "",
          previousPermissions: entry.previousPermissions || [],
          newPermissions: entry.permissions?.length
            ? entry.permissions
            : entry.newPermissions || inv.permissions || [],
          changedAt: entry.at || entry.changedAt || inv.updatedAt,
          reason: entry.reason || "",
          changedByName:
            entry.actor && typeof entry.actor === "object"
              ? `${entry.actor.firstName || ""} ${entry.actor.surname || ""}`.trim() || entry.actor.email
              : entry.actorSnapshot?.name || "Organiser",
        }));
      })
      .sort((a, b) => new Date(b.changedAt || 0).getTime() - new Date(a.changedAt || 0).getTime());

    res.json({
      success: true,
      data: {
        profile: coOrganiserUser,
        invitations,
        historicalInvitations,
        permissionHistory,
        activities: activityFeed.items || [],
      }
    });
  } catch (error) {
    console.error("[GET CO-ORGANISER DETAILED PROFILE] ERROR:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};
