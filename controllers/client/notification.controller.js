const Notification = require("../../models/client/notification.schema");
const User = require("../../models/client/user.schema");
const Event = require("../../models/client/event.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const Conversation = require("../../models/client/conversation.schema");
const CoOrganiserInvitation = require("../../models/client/coOrganiserInvitation.schema");
const StaffInvitation = require("../../models/client/staffInvitation.schema");
const { isExpoPushToken } = require("../../services/notification/push.service");
const {
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_ROLES,
  ORGANISER_SCREENS,
  ORGANISER_ONLY_TYPES,
} = require("../../constants/notificationTypes");

const normalizeRole = (role) => {
  if (typeof role !== "string") return null;
  const value = role.trim().toLowerCase();
  if (
    value === NOTIFICATION_ROLES.USER ||
    value === NOTIFICATION_ROLES.ORGANISER ||
    value === NOTIFICATION_ROLES.STAFF
  ) {
    return value;
  }
  return null;
};

const DEFAULT_PREFERENCES = {
  channels: {
    push: true,
    email: true,
    sms: false,
  },
  categories: {
    bookings: true,
    tickets: true,
    teamAndInvites: true,
    messages: true,
    reminders: true,
    offersAndPromotions: true,
    newsAndUpdates: true,
  },
};

const ALLOWED_CHANNEL_KEYS = ["push", "email", "sms"];
const ALLOWED_CATEGORY_KEYS = [
  "bookings",
  "tickets",
  "teamAndInvites",
  "messages",
  "reminders",
  "offersAndPromotions",
  "newsAndUpdates",
];

const getStaffConversationIds = async (userId) => {
  const staffInvites = await StaffInvitation.find({
    staff: userId,
    status: "ACCEPTED",
    permissions: { $in: ["CUSTOMER_CARE", "MANAGE_CUSTOMER_CARE", "ALL_ACCESS"] },
  }).select("listings.listingId").lean();

  const listingIds = new Set();
  staffInvites.forEach((inv) =>
    (inv.listings || []).forEach((l) => l?.listingId && listingIds.add(String(l.listingId)))
  );

  if (listingIds.size === 0) return [];

  const conversations = await Conversation.find({
    contextId: { $in: Array.from(listingIds) },
  }).select("_id").lean();

  return conversations.map((c) => c._id);
};

/**
 * Resolves conversation IDs where the logged-in user acts as an organiser/host representative
 * (mirrors getConversations in message.controller.js) so legacy MESSAGE_RECEIVED notifications
 * without an explicit targetRole are scoped accurately.
 */
const getOrganiserConversationIds = async (userId) => {
  const [events, centers, coOrganiserInvites, staffInvites] = await Promise.all([
    Event.find({ $or: [{ createdBy: userId }, { coOrganisers: userId }] }).select("_id").lean(),
    EventCenter.find({ $or: [{ createdBy: userId }, { coOrganisers: userId }] }).select("_id").lean(),
    CoOrganiserInvitation.find({
      coOrganiser: userId,
      status: "ACCEPTED",
      permissions: { $in: ["CUSTOMER_CARE", "MANAGE_CUSTOMER_CARE", "ALL_ACCESS"] },
    }).select("listings.listingId").lean(),
    StaffInvitation.find({
      staff: userId,
      status: "ACCEPTED",
      permissions: { $in: ["CUSTOMER_CARE", "MANAGE_CUSTOMER_CARE", "ALL_ACCESS"] },
    }).select("listings.listingId").lean(),
  ]);

  const listingIds = new Set([
    ...events.map((e) => String(e._id)),
    ...centers.map((c) => String(c._id)),
  ]);
  coOrganiserInvites.forEach((inv) =>
    (inv.listings || []).forEach((l) => l?.listingId && listingIds.add(String(l.listingId)))
  );
  staffInvites.forEach((inv) =>
    (inv.listings || []).forEach((l) => l?.listingId && listingIds.add(String(l.listingId)))
  );

  if (listingIds.size === 0) return [];

  const conversations = await Conversation.find({
    contextId: { $in: Array.from(listingIds) },
  }).select("_id").lean();

  return conversations.map((c) => c._id);
};

const buildRoleFilter = async (userId, rawRole) => {
  const role = normalizeRole(rawRole);
  if (!role) return null;

  if (role === NOTIFICATION_ROLES.STAFF) {
    const staffConvIds = await getStaffConversationIds(userId);
    const staffBranches = [
      { type: "ANNOUNCEMENT", "data.targetGroup": "staff" },
    ];
    if (staffConvIds.length > 0) {
      staffBranches.push({
        type: "MESSAGE_RECEIVED",
        $or: [
          { referenceId: { $in: staffConvIds } },
          { "data.conversationId": { $in: staffConvIds.map(String) } },
        ],
      });
    }
    return {
      $or: [
        { targetRole: NOTIFICATION_ROLES.STAFF },
        { "data.targetRole": NOTIFICATION_ROLES.STAFF },
        {
          targetRole: { $nin: [NOTIFICATION_ROLES.USER, NOTIFICATION_ROLES.ORGANISER] },
          "data.targetRole": { $nin: [NOTIFICATION_ROLES.USER, NOTIFICATION_ROLES.ORGANISER] },
          $or: staffBranches,
        },
      ],
    };
  }

  const organiserConvIds = await getOrganiserConversationIds(userId);
  const legacyOrganiserBranches = [
    { "data.screen": { $in: ORGANISER_SCREENS } },
    { type: { $in: ORGANISER_ONLY_TYPES } },
    {
      type: "BOOKING_CREATED",
      $or: [
        { "data.eventCenterId": { $exists: true, $ne: null } },
        { title: { $regex: /^New (Ticket Sale|Venue Booking)/i } },
      ],
    },
    { type: "ANNOUNCEMENT", "data.targetGroup": "organisers" },
  ];

  if (organiserConvIds.length > 0) {
    legacyOrganiserBranches.push({
      type: "MESSAGE_RECEIVED",
      $or: [
        { referenceId: { $in: organiserConvIds } },
        { "data.conversationId": { $in: organiserConvIds.map(String) } },
      ],
    });
  }

  if (role === NOTIFICATION_ROLES.ORGANISER) {
    return {
      $or: [
        { targetRole: NOTIFICATION_ROLES.ORGANISER },
        { "data.targetRole": NOTIFICATION_ROLES.ORGANISER },
        {
          targetRole: { $nin: [NOTIFICATION_ROLES.USER, NOTIFICATION_ROLES.STAFF] },
          "data.targetRole": { $nin: [NOTIFICATION_ROLES.USER, NOTIFICATION_ROLES.STAFF] },
          $or: legacyOrganiserBranches,
        },
      ],
    };
  }

  return {
    $or: [
      { targetRole: NOTIFICATION_ROLES.USER },
      { "data.targetRole": NOTIFICATION_ROLES.USER },
      {
        targetRole: { $nin: [NOTIFICATION_ROLES.ORGANISER, NOTIFICATION_ROLES.STAFF] },
        "data.targetRole": { $nin: [NOTIFICATION_ROLES.ORGANISER, NOTIFICATION_ROLES.STAFF] },
        $nor: [
          ...legacyOrganiserBranches,
          { type: "ANNOUNCEMENT", "data.targetGroup": "staff" },
        ],
      },
    ],
  };
};

const combineFilters = (...parts) => {
  const active = parts.filter((part) => part && Object.keys(part).length > 0);
  if (active.length === 0) return {};
  if (active.length === 1) return active[0];
  return { $and: active };
};

/**
 * 📩 Get paginated notifications for the logged-in user with filtering
 */
const getMyNotifications = async (req, res) => {
  try {
    const userId = req.user.id;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));
    const skip = (page - 1) * limit;

    const { category, unreadOnly, role } = req.query;

    const baseFilter = { recipient: userId };

    if (category && category !== "ALL" && Object.values(NOTIFICATION_CATEGORIES).includes(category.toUpperCase())) {
      baseFilter.category = category.toUpperCase();
    }

    if (unreadOnly === "true" || unreadOnly === true) {
      baseFilter.isRead = false;
    }

    const roleFilter = await buildRoleFilter(userId, role);
    const filter = combineFilters(baseFilter, roleFilter);
    const unreadFilter = combineFilters({ recipient: userId, isRead: false }, roleFilter);

    const [notifications, total, unreadCount] = await Promise.all([
      Notification.find(filter)
        .populate("sender", "firstName surname profilePicture")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Notification.countDocuments(filter),
      Notification.countDocuments(unreadFilter),
    ]);

    res.json({
      success: true,
      data: notifications,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
        unreadCount,
      },
    });
  } catch (error) {
    console.error("[GET MY NOTIFICATIONS] ERROR:", error);
    res.status(500).json({ success: false, message: "Server error retrieving notifications" });
  }
};

/**
 * 🔢 Get unread notifications count (lightweight & fast)
 */
const getUnreadCount = async (req, res) => {
  try {
    const userId = req.user.id;
    const roleFilter = await buildRoleFilter(userId, req.query.role);
    const unreadCount = await Notification.countDocuments(
      combineFilters({ recipient: userId, isRead: false }, roleFilter)
    );

    res.json({
      success: true,
      data: { unreadCount },
    });
  } catch (error) {
    console.error("[GET UNREAD COUNT] ERROR:", error);
    res.status(500).json({ success: false, message: "Server error getting unread count" });
  }
};

/**
 * 📩 Mark single notification as read
 */
const markAsRead = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;

    const notification = await Notification.findOneAndUpdate(
      { _id: id, recipient: userId },
      { isRead: true, readAt: new Date() },
      { new: true }
    );

    if (!notification) {
      return res.status(404).json({ success: false, message: "Notification not found" });
    }

    res.json({
      success: true,
      data: notification,
    });
  } catch (error) {
    console.error("[MARK NOTIFICATION READ] ERROR:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * 📩 Mark all notifications as read
 */
const markAllAsRead = async (req, res) => {
  try {
    const userId = req.user.id;
    const roleFilter = await buildRoleFilter(userId, req.query.role || req.body?.role);

    const result = await Notification.updateMany(
      combineFilters({ recipient: userId, isRead: false }, roleFilter),
      { $set: { isRead: true, readAt: new Date() } }
    );

    res.json({
      success: true,
      message: "All notifications marked as read",
      data: { modifiedCount: result.modifiedCount },
    });
  } catch (error) {
    console.error("[MARK ALL NOTIFICATIONS READ] ERROR:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * 🗑️ Delete single notification
 */
const deleteNotification = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;

    const notification = await Notification.findOneAndDelete({ _id: id, recipient: userId });

    if (!notification) {
      return res.status(404).json({ success: false, message: "Notification not found" });
    }

    res.json({
      success: true,
      message: "Notification deleted successfully",
    });
  } catch (error) {
    console.error("[DELETE NOTIFICATION] ERROR:", error);
    res.status(500).json({ success: false, message: "Server error deleting notification" });
  }
};

/**
 * 🗑️ Clear notifications (read-only or all)
 */
const clearNotifications = async (req, res) => {
  try {
    const userId = req.user.id;
    const { mode = "read_only", role } = req.query;

    const baseQuery = { recipient: userId };
    if (mode === "read_only") {
      baseQuery.isRead = true;
    }

    const roleFilter = await buildRoleFilter(userId, role);
    const result = await Notification.deleteMany(combineFilters(baseQuery, roleFilter));

    res.json({
      success: true,
      message: mode === "read_only" ? "Read notifications cleared" : "All notifications cleared",
      data: { deletedCount: result.deletedCount },
    });
  } catch (error) {
    console.error("[CLEAR NOTIFICATIONS] ERROR:", error);
    res.status(500).json({ success: false, message: "Server error clearing notifications" });
  }
};

/**
 * 📲 Register or update Expo Push Token for device
 */
const registerPushToken = async (req, res) => {
  try {
    const userId = req.user.id;
    const { token, platform = "android", deviceId = null, deviceModel = null } = req.body;

    if (!token || !isExpoPushToken(token)) {
      return res.status(400).json({
        success: false,
        message: "A valid Expo push token is required",
      });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    await User.updateMany(
      { _id: { $ne: userId }, "pushTokens.token": token },
      { $pull: { pushTokens: { token } } }
    );

    // Check if token already exists on user profile
    const existingIndex = user.pushTokens.findIndex((t) => t.token === token);

    if (existingIndex > -1) {
      user.pushTokens[existingIndex].lastUsedAt = new Date();
      user.pushTokens[existingIndex].platform = platform;
      if (deviceId) user.pushTokens[existingIndex].deviceId = deviceId;
      if (deviceModel) user.pushTokens[existingIndex].deviceModel = deviceModel;
    } else {
      user.pushTokens.push({
        token,
        platform,
        deviceId,
        deviceModel,
        lastUsedAt: new Date(),
      });
    }

    await user.save();

    res.json({
      success: true,
      message: "Push token registered successfully",
    });
  } catch (error) {
    console.error("[REGISTER PUSH TOKEN] ERROR:", error);
    res.status(500).json({ success: false, message: "Server error registering push token" });
  }
};

/**
 * 📲 Remove Expo Push Token on logout or uninstall
 */
const removePushToken = async (req, res) => {
  try {
    const userId = req.user.id;
    const { token } = req.body;

    if (!token) {
      return res.status(400).json({ success: false, message: "Token is required" });
    }

    await User.updateOne(
      { _id: userId },
      { $pull: { pushTokens: { token } } }
    );

    res.json({
      success: true,
      message: "Push token removed successfully",
    });
  } catch (error) {
    console.error("[REMOVE PUSH TOKEN] ERROR:", error);
    res.status(500).json({ success: false, message: "Server error removing push token" });
  }
};

/**
 * ⚙️ Get User Notification Preferences
 */
const getPreferences = async (req, res) => {
  try {
    const userId = req.user.id;
    const user = await User.findById(userId).select("notificationPreferences").lean();

    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const preferences = {
      channels: {
        ...DEFAULT_PREFERENCES.channels,
        ...(user.notificationPreferences?.channels || {}),
      },
      categories: {
        ...DEFAULT_PREFERENCES.categories,
        ...(user.notificationPreferences?.categories || {}),
      },
    };

    res.json({
      success: true,
      data: preferences,
    });
  } catch (error) {
    console.error("[GET PREFERENCES] ERROR:", error);
    res.status(500).json({ success: false, message: "Server error retrieving preferences" });
  }
};

/**
 * ⚙️ Update User Notification Preferences
 */
const updatePreferences = async (req, res) => {
  try {
    const userId = req.user.id;
    const { channels, categories } = req.body;

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    if (!user.notificationPreferences) {
      user.notificationPreferences = {};
    }

    if (channels && typeof channels === "object" && !Array.isArray(channels)) {
      const currentChannels =
        user.notificationPreferences.channels?.toObject?.() ||
        user.notificationPreferences.channels ||
        {};
      const sanitizedChannels = { ...DEFAULT_PREFERENCES.channels, ...currentChannels };
      for (const key of ALLOWED_CHANNEL_KEYS) {
        if (typeof channels[key] === "boolean") {
          sanitizedChannels[key] = channels[key];
        }
      }
      user.notificationPreferences.channels = sanitizedChannels;
    }

    if (categories && typeof categories === "object" && !Array.isArray(categories)) {
      const currentCategories =
        user.notificationPreferences.categories?.toObject?.() ||
        user.notificationPreferences.categories ||
        {};
      const sanitizedCategories = { ...DEFAULT_PREFERENCES.categories, ...currentCategories };
      for (const key of ALLOWED_CATEGORY_KEYS) {
        if (typeof categories[key] === "boolean") {
          sanitizedCategories[key] = categories[key];
        }
      }
      user.notificationPreferences.categories = sanitizedCategories;
    }

    await user.save();

    const normalized = {
      channels: {
        ...DEFAULT_PREFERENCES.channels,
        ...(user.notificationPreferences.channels?.toObject?.() || user.notificationPreferences.channels || {}),
      },
      categories: {
        ...DEFAULT_PREFERENCES.categories,
        ...(user.notificationPreferences.categories?.toObject?.() || user.notificationPreferences.categories || {}),
      },
    };

    res.json({
      success: true,
      message: "Notification preferences updated successfully",
      data: normalized,
    });
  } catch (error) {
    console.error("[UPDATE PREFERENCES] ERROR:", error);
    res.status(500).json({ success: false, message: "Server error updating preferences" });
  }
};

module.exports = {
  getMyNotifications,
  getUnreadCount,
  markAsRead,
  markAllAsRead,
  deleteNotification,
  clearNotifications,
  registerPushToken,
  removePushToken,
  getPreferences,
  updatePreferences,
};
