const User = require("../../models/client/user.schema");
const UserEventTicket = require("../../models/client/userEventTicket.schema");
const StaffActivity = require("../../models/client/staffActivity.schema");
const StaffInvitation = require("../../models/client/staffInvitation.schema");
const Event = require("../../models/client/event.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const mongoose = require("mongoose");

/**
 * 📊 Get Aggregated Staff Statistics for Organiser Dashboard
 */
exports.getOrganiserStaffStats = async (req, res) => {
  try {
    const organiserId = req.user.id;

    // 1. Get all staff associated with organiser's listings
    const [events, centers] = await Promise.all([
      Event.find({ createdBy: organiserId }).select("staff"),
      EventCenter.find({ createdBy: organiserId }).select("staff"),
    ]);

    const staffIds = new Set();
    events.forEach(e => (e.staff || []).forEach(id => staffIds.add(id.toString())));
    centers.forEach(c => (c.staff || []).forEach(id => staffIds.add(id.toString())));

    const totalStaffCount = staffIds.size;

    // 2. Get active staff count (last 24h activity)
    const activeStaffCount = await StaffActivity.distinct("staff", {
      organiser: organiserId,
      createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) }
    }).then(ids => ids.length);

    // 3. Get pending invitations
    const pendingInvites = await StaffInvitation.countDocuments({
      organiser: organiserId,
      status: "PENDING"
    });

    // 4. Get total scans & check-ins for all organiser events
    const ticketStats = await UserEventTicket.aggregate([
      { 
        $match: { 
          eventId: { $in: events.map(e => e._id) },
          "checkIn.isCheckedIn": true 
        } 
      },
      {
        $group: {
          _id: null,
          totalCheckIns: { $sum: 1 },
          qrScans: { $sum: { $cond: [{ $eq: ["$checkIn.method", "QR"] }, 1, 0] } },
          manualCheckIns: { $sum: { $cond: [{ $eq: ["$checkIn.method", "MANUAL"] }, 1, 0] } }
        }
      }
    ]);

    res.json({
      success: true,
      data: {
        totalStaff: totalStaffCount,
        activeStaff: activeStaffCount,
        pendingInvitations: pendingInvites,
        performance: ticketStats[0] || { totalCheckIns: 0, qrScans: 0, manualCheckIns: 0 }
      }
    });
  } catch (error) {
    console.error("[GET ORGANISER STAFF STATS] ERROR:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * 👤 Get Detailed Staff Profile & Activity
 */
exports.getStaffDetailedProfile = async (req, res) => {
  try {
    const { staffId } = req.params;
    const organiserId = req.user.id;

    // 1. Basic User Info
    const staffUser = await User.findById(staffId).select("firstName surname email profilePicture isActive createdAt");
    if (!staffUser) {
      return res.status(404).json({ success: false, message: "Staff member not found" });
    }

    // 2. Fetch specific stats for this staff member (Scans & Check-ins)
    const performance = await UserEventTicket.aggregate([
      {
        $match: {
          $or: [
            { "checkIn.checkedInBy": new mongoose.Types.ObjectId(staffId) },
            { redeemedBy: new mongoose.Types.ObjectId(staffId) }
          ]
        }
      },
      {
        $group: {
          _id: null,
          ticketScans: { $sum: { $cond: [{ $eq: ["$checkIn.method", "QR"] }, 1, 0] } },
          manualCheckIns: { $sum: { $cond: [{ $eq: ["$checkIn.method", "MANUAL"] }, 1, 0] } },
        }
      }
    ]);

    // Fetch all events and centers owned or co-organised by the user
    const [events, centers] = await Promise.all([
      Event.find({ $or: [{ createdBy: organiserId }, { coOrganisers: organiserId }] }).select("_id"),
      EventCenter.find({ $or: [{ createdBy: organiserId }, { coOrganisers: organiserId }] }).select("_id"),
    ]);

    const listingIds = [
      ...events.map(e => e._id),
      ...centers.map(c => c._id)
    ];

    // Find active or historical staff invitations managed by this organiser
    const allInvitations = await StaffInvitation.find({
      staff: staffId,
      status: { $in: ["ACCEPTED", "REMOVED", "LEFT", "REVOKED"] },
      $or: [
        { organiser: organiserId },
        { "listings.listingId": { $in: listingIds } }
      ]
    })
      .populate("listings.listingId", "title venueName images")
      .populate("permissionHistory.actor", "firstName surname email")
      .select("permissions listings organiser status permissionHistory acceptedAt revokedAt leftAt createdAt updatedAt")
      .sort({ updatedAt: -1 });

    if (!allInvitations.length) {
      return res.status(403).json({ success: false, message: "Authorization failed: You do not manage this staff member." });
    }

    const invitation = allInvitations.find((inv) => inv.status === "ACCEPTED") || null;
    const permissionHistory = allInvitations
      .flatMap((inv) =>
        (inv.permissionHistory || []).map((entry) => ({
          action: entry.action,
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
        }))
      )
      .sort((a, b) => new Date(b.changedAt || 0).getTime() - new Date(a.changedAt || 0).getTime());

    // 3. Fetch Recent Activities
    const organiserIdsForActs = [...new Set([organiserId, ...allInvitations.map((i) => i.organiser)].filter(Boolean))];
    const activities = await StaffActivity.find({ 
      staff: staffId,
      organiser: { $in: organiserIdsForActs },
    })
    .sort({ createdAt: -1 })
    .limit(30);

    res.json({
      success: true,
      data: {
        profile: staffUser,
        stats: performance[0] || { ticketScans: 0, manualCheckIns: 0 },
        activities,
        permissionHistory,
        access: invitation || { permissions: [], listings: [] }
      }
    });
  } catch (error) {
    console.error("[GET STAFF DETAILED PROFILE] ERROR:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * 🛠️ Update Staff Roles & Permissions
 */
exports.updateStaffAccess = async (req, res) => {
  try {
    const { staffId } = req.params;
    const { permissions, listings } = req.body;
    const organiserId = req.user.id;

    if (!Array.isArray(permissions) || !Array.isArray(listings) || listings.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Permissions (array) and listings (non-empty array) are required",
      });
    }

    // Verify user has authority (owner or co-organiser with MANAGE_STAFF/ALL_ACCESS) for all requested listings
    const CoOrganiserInvitation = require("../../models/client/coOrganiserInvitation.schema");
    
    for (const item of listings) {
      let listingObj;
      if (item.listingType === "Event") {
        listingObj = await Event.findById(item.listingId).select("createdBy");
      } else {
        listingObj = await EventCenter.findById(item.listingId).select("createdBy");
      }

      if (!listingObj) {
        return res.status(404).json({ success: false, message: `Listing not found: ${item.listingId}` });
      }

      const isOwner = listingObj.createdBy && listingObj.createdBy.toString() === organiserId;

      if (!isOwner) {
        const acceptedCoOrganiserInvite = await CoOrganiserInvitation.findOne({
          "listings.listingId": item.listingId,
          coOrganiser: organiserId,
          status: "ACCEPTED",
          permissions: { $in: ["MANAGE_STAFF", "ALL_ACCESS"] }
        });

        if (!acceptedCoOrganiserInvite) {
          return res.status(403).json({
            success: false,
            message: `Authorization failed: You do not have permission to manage staff for listing ${item.listingId}`,
          });
        }
      }
    }

    const existingInvitation = await StaffInvitation.findOne({
      staff: staffId,
      status: "ACCEPTED",
      $or: [
        { organiser: organiserId },
        { "listings.listingId": { $in: listings.map((l) => l.listingId) } },
      ],
    });

    if (!existingInvitation) {
      return res.status(404).json({ success: false, message: "Staff relationship not found" });
    }

    const previousPermissions = [...(existingInvitation.permissions || [])];
    const replaceListings = req.body.replaceListings === true;
    const mergedListings = replaceListings
      ? listings
      : (() => {
          const byId = new Map();
          for (const item of existingInvitation.listings || []) {
            byId.set(String(item.listingId), {
              listingId: item.listingId,
              listingType: item.listingType,
            });
          }
          for (const item of listings) {
            byId.set(String(item.listingId), {
              listingId: item.listingId,
              listingType: item.listingType,
            });
          }
          return Array.from(byId.values());
        })();

    const invitation = await StaffInvitation.findByIdAndUpdate(
      existingInvitation._id,
      {
        $set: { permissions, listings: mergedListings },
        $push: {
          permissionHistory: {
            action: "PERMISSIONS_UPDATED",
            permissions,
            listings: mergedListings,
            actor: organiserId,
            actorRole: "ORGANISER",
            at: new Date(),
          },
        },
      },
      { new: true }
    );

    // Ensure staff is added to the listing documents
    for (const item of mergedListings) {
      if (item.listingType === "Event") {
        await Event.findByIdAndUpdate(item.listingId, { $addToSet: { staff: staffId } });
      } else if (item.listingType === "EventCenter") {
        await EventCenter.findByIdAndUpdate(item.listingId, { $addToSet: { staff: staffId } });
      }
    }

    // Log the permission change under the listing owner with before/after snapshot
    await StaffActivity.create({
      staff: staffId,
      organiser: invitation.organiser,
      action: "PERMISSION_CHANGE",
      title: "Permissions Updated",
      description:
        String(invitation.organiser) === String(organiserId)
          ? "Organiser updated permissions for staff"
          : "Co-organiser updated permissions for staff",
      metadata: {
        updatedBy: organiserId,
        previousPermissions,
        newPermissions: permissions,
      },
    });

    res.json({
      success: true,
      message: "Permissions updated successfully",
      data: invitation
    });
  } catch (error) {
    console.error("[UPDATE STAFF ACCESS] ERROR:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * 🚀 Log Staff Activity (Internal helper or endpoint)
 */
exports.logActivity = async (staffId, organiserId, action, title, description, metadata = {}) => {
  try {
    await StaffActivity.create({
      staff: staffId,
      organiser: organiserId,
      action,
      title,
      description,
      metadata
    });
  } catch (error) {
    console.error("[LOG STAFF ACTIVITY] ERROR:", error);
  }
};
