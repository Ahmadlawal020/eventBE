const Message = require("../../models/client/message.schema");
const Conversation = require("../../models/client/conversation.schema");
const Event = require("../../models/client/event.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const StaffInvitation = require("../../models/client/staffInvitation.schema");
const CoOrganiserInvitation = require("../../models/client/coOrganiserInvitation.schema");
const User = require("../../models/client/user.schema");
const { dispatchNotification, NOTIFICATION_TYPES } = require("../../services/notification");
const mongoose = require("mongoose");
const {
  buildListingTeamRoleMap,
  buildBatchListingTeamRoleMaps,
  scrubUserRef,
  attachSenderMeta,
} = require("../../services/messageAttribution.service");

// Helper function to check if a user is an authorized representative (Owner, Co-Organiser, or Staff with CUSTOMER_CARE permission)
const checkCustomerCareAccess = async (userId, listingId, listingType) => {
  try {
    if (!userId || !listingId) return false;

    let listing;
    if (listingType === "Event") {
      listing = await Event.findById(listingId);
    } else {
      listing = await EventCenter.findById(listingId);
    }

    if (!listing) return false;

    // 1. Is the original owner?
    if (listing.createdBy && listing.createdBy.toString() === userId.toString()) {
      return true;
    }

    // 2. Is an active Staff with customer care permission?
    const staffInvite = await StaffInvitation.findOne({
      staff: userId,
      "listings.listingId": listingId,
      status: "ACCEPTED",
      permissions: { $in: ["CUSTOMER_CARE", "MANAGE_CUSTOMER_CARE", "ALL_ACCESS"] },
    });
    if (staffInvite) return true;

    // 3. Is an active Co-Organiser with customer care permission?
    const coOrganiserInvite = await CoOrganiserInvitation.findOne({
      coOrganiser: userId,
      "listings.listingId": listingId,
      status: "ACCEPTED",
      permissions: { $in: ["CUSTOMER_CARE", "MANAGE_CUSTOMER_CARE", "ALL_ACCESS"] },
    });
    if (coOrganiserInvite) return true;

    return false;
  } catch (err) {
    console.error("[checkCustomerCareAccess ERROR]", err);
    return false;
  }
};

// 📤 Send Message
const sendMessage = async (req, res) => {
  const { content, contextType, contextId, conversationId, recipientId } = req.body || {};
  const senderId = req.user.id;

  if (typeof content !== "string" || !content.trim()) {
    return res.status(400).json({
      success: false,
      message: "Message content is required.",
    });
  }

  try {
    let conversation;
    let receiverId;
    let finalContextType = contextType;
    let finalContextId = contextId;
    let context;

    // 1. Get Context and Identify Organiser
    if (conversationId) {
      if (!mongoose.isValidObjectId(conversationId)) {
        return res.status(400).json({ success: false, message: "Invalid conversation ID" });
      }
      conversation = await Conversation.findById(conversationId);
      if (!conversation) {
        return res.status(404).json({ success: false, message: "Conversation not found" });
      }
      if (conversation.contextType === "Support") {
        return res.status(400).json({
          success: false,
          message: "Use the support ticket reply endpoint for support conversations.",
        });
      }
      finalContextType = conversation.contextType;
      finalContextId = conversation.contextId;
    }

    if (finalContextType === "Event") {
      context = await Event.findById(finalContextId);
    } else if (finalContextType === "EventCenter") {
      context = await EventCenter.findById(finalContextId);
    }

    if (!context) {
      return res.status(404).json({ success: false, message: "Context listing not found" });
    }
    if (!conversationId && finalContextType === "EventCenter" && context.archivedAt) {
      return res.status(409).json({
        success: false,
        message: "This event center is no longer accepting new inquiries.",
      });
    }

    const organiserId = context.createdBy.toString();

    // Verify if sender has representative support/customer care access
    const isSenderRepresentative = await checkCustomerCareAccess(senderId, finalContextId, finalContextType);

    if (conversationId) {
      const isParticipant = (conversation.participants || []).some(
        (p) => String(p) === String(senderId),
      );
      if (!isParticipant && !isSenderRepresentative) {
        return res.status(403).json({
          success: false,
          message: "Not authorized to send messages in this conversation",
        });
      }
      if (isSenderRepresentative) {
        // If host representative replies, recipient is the guest participant
        receiverId = conversation.participants.find(
          (p) => p && p.toString() !== organiserId && p.toString() !== senderId.toString()
        );
        if (!receiverId) {
          receiverId = conversation.participants.find((p) => p && p.toString() !== senderId.toString());
        }
      } else {
        // If guest sends message, recipient is the organiser
        receiverId = organiserId;
      }

      if (!receiverId && conversation.participants.length >= 2) {
        receiverId = conversation.participants[0].toString() === senderId.toString()
          ? conversation.participants[1]
          : conversation.participants[0];
      }
    } else {
      let guestParticipantId;
      if (isSenderRepresentative) {
        if (!recipientId) {
          return res.status(400).json({
            success: false,
            message: "Organisers, Co-Organisers, and Staff cannot start conversations with their own listings",
          });
        }
        if (
          String(recipientId) === String(senderId) ||
          String(recipientId) === String(organiserId)
        ) {
          return res.status(400).json({
            success: false,
            message: "You cannot start a conversation with yourself.",
          });
        }
        if (finalContextType !== "EventCenter") {
          return res.status(403).json({
            success: false,
            message: "Organisers can only start conversations with guests who have a pending venue booking request.",
          });
        }
        const hasPendingRequest = await EventCenterBooking.exists({
          eventCenter: finalContextId,
          buyer: recipientId,
          status: "PENDING_REVIEW",
        });
        if (!hasPendingRequest) {
          return res.status(403).json({
            success: false,
            message: "Organisers can only start a conversation with guests who have a pending booking request.",
          });
        }
        receiverId = String(recipientId);
        guestParticipantId = String(recipientId);
      } else {
        receiverId = organiserId;
        guestParticipantId = String(senderId);
      }

      const participantPair = [guestParticipantId, organiserId];

      conversation = await Conversation.findOne({
        participants: { $all: participantPair },
        contextType: finalContextType,
        contextId: finalContextId,
      });

      if (!conversation) {
        try {
          conversation = new Conversation({
            participants: participantPair,
            contextType: finalContextType,
            contextId: finalContextId,
            isReplied: true,
          });
          await conversation.save();
          if (!context.performance) context.performance = {};
          context.performance.messages = (context.performance.messages || 0) + 1;
        } catch (err) {
          if (err.code === 11000) {
            conversation = await Conversation.findOne({
              participants: { $all: participantPair },
              contextType: finalContextType,
              contextId: finalContextId,
            });
          } else {
            throw err;
          }
        }
      }
    }

    if (!receiverId) {
      return res.status(400).json({ success: false, message: "Recipient could not be determined" });
    }

    // 2. Update Performance Tracking (Pending Inquiries & Response Rate)
    if (!context.performance) {
      context.performance = { messages: 0, pendingInquiries: 0, responseRate: 100 };
    }

    if (!isSenderRepresentative) {
      // Guest is sending a message
      if (conversation.isReplied) {
        conversation.isReplied = false;
        context.performance.pendingInquiries = (context.performance.pendingInquiries || 0) + 1;
      }
    } else {
      // Host representative (Owner, Co-Organiser, or Staff) is replying
      if (!conversation.isReplied) {
        conversation.isReplied = true;
        context.performance.pendingInquiries = Math.max(0, (context.performance.pendingInquiries || 0) - 1);
        context.performance.responseRate = 100;
      }
    }

    await context.save();

    // 3. Create Message
    const trimmedContent = content.trim().slice(0, 3000);
    const newMessage = new Message({
      conversationId: conversation._id,
      sender: senderId,
      receiver: receiverId,
      content: trimmedContent,
      contextType: finalContextType,
      contextId: finalContextId,
    });

    const savedMessage = await newMessage.save();

    // 4. Update Conversation
    conversation.lastMessage = savedMessage._id;

    const unreadMap = conversation.unreadCount instanceof Map
      ? conversation.unreadCount
      : new Map(Object.entries(conversation.unreadCount || {}));
    const currentUnread = unreadMap.get(receiverId.toString()) || 0;
    unreadMap.set(receiverId.toString(), currentUnread + 1);
    conversation.unreadCount = unreadMap;

    await conversation.save();

    // 5. Dispatch Message Notification (Push & In-App)
    try {
      const senderUser = await User.findById(senderId).select("firstName surname preferredFirstName profilePicture").lean();
      const senderName = `${senderUser?.preferredFirstName || senderUser?.firstName || ""} ${senderUser?.surname || ""}`.trim() || "Someone";
      const snippet = content.length > 80 ? `${content.substring(0, 80)}...` : content;

      const targetRole = isSenderRepresentative ? "user" : "organiser";
      const listingName =
        context?.title ||
        context?.venueName ||
        (finalContextType === "EventCenter" ? "Event center" : "Event");

      await dispatchNotification({
        recipient: receiverId,
        sender: senderId,
        type: NOTIFICATION_TYPES.MESSAGE_RECEIVED,
        targetRole,
        title: isSenderRepresentative
          ? `Message from ${listingName}`
          : `Message from ${senderName}`,
        message: snippet,
        referenceId: conversation._id,
        referenceType: "Conversation",
        data: {
          screen: "ChatScreen",
          conversationId: String(conversation._id),
          senderId: String(senderId),
          contextType: finalContextType,
          contextId: String(finalContextId),
          targetRole,
        },
        priority: "high",
      });
    } catch (notifErr) {
      console.error("[MESSAGE NOTIFICATION ERROR]", notifErr);
    }

    const populatedMessage = await Message.findById(savedMessage._id)
      .populate("sender", "firstName surname preferredFirstName profilePicture")
      .populate("receiver", "firstName surname preferredFirstName profilePicture")
      .lean();

    const teamRoleMap = await buildListingTeamRoleMap(
      finalContextId,
      finalContextType,
      organiserId,
    );
    const participantIds = new Set(
      (conversation.participants || []).map((p) => String(p)),
    );
    const enrichedMessage = attachSenderMeta(
      populatedMessage || savedMessage.toObject(),
      teamRoleMap,
      participantIds,
      {
        isSupport: false,
        redactPersonalIdentity: !isSenderRepresentative,
        viewerId: senderId,
      },
    );

    res.status(201).json({
      success: true,
      message: "Message sent successfully",
      data: enrichedMessage,
    });
  } catch (err) {
    console.error("[SEND MESSAGE ERROR]", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// 📋 Get All Conversations for User
const getConversations = async (req, res) => {
  const userId = req.user.id;
  const { role } = req.query;
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));

  try {
    const staffInvites = await StaffInvitation.find({
      staff: userId,
      status: "ACCEPTED",
      permissions: { $in: ["CUSTOMER_CARE", "MANAGE_CUSTOMER_CARE", "ALL_ACCESS"] },
    }).select("listings.listingId");

    const coOrganiserInvites = await CoOrganiserInvitation.find({
      coOrganiser: userId,
      status: "ACCEPTED",
      permissions: { $in: ["CUSTOMER_CARE", "MANAGE_CUSTOMER_CARE", "ALL_ACCESS"] },
    }).select("listings.listingId");

    const myOwnedEventCenters = await EventCenter.find({ createdBy: userId }).select("_id");
    const myOwnedEvents = await Event.find({ createdBy: userId }).select("_id");

    const agentListingIds = [];
    staffInvites.forEach((inv) => inv.listings.forEach((l) => agentListingIds.push(l.listingId.toString())));
    coOrganiserInvites.forEach((inv) => inv.listings.forEach((l) => agentListingIds.push(l.listingId.toString())));

    const ownedListingIds = [
      ...myOwnedEventCenters.map((c) => c._id.toString()),
      ...myOwnedEvents.map((e) => e._id.toString()),
    ];

    const allOrganiserListingIds = [...new Set([...agentListingIds, ...ownedListingIds])];

    const conversations = await Conversation.find({
      contextType: { $in: ["Event", "EventCenter"] },
      $or: [
        { participants: userId },
        { contextId: { $in: allOrganiserListingIds } },
      ],
    })
      .populate("participants", "firstName surname preferredFirstName profilePicture")
      .populate({
        path: "lastMessage",
        select: "content createdAt sender read",
        populate: {
          path: "sender",
          select: "firstName surname preferredFirstName profilePicture",
        },
      })
      .populate({
        path: "contextId",
        select: "title venueName images createdBy",
      })
      .sort({ updatedAt: -1 })
      .lean();

    let filteredConversations = conversations;

    if (role === "organiser") {
      filteredConversations = conversations.filter((conv) => {
        if (!conv.contextId) return false;
        const convListingId = conv.contextId._id ? conv.contextId._id.toString() : conv.contextId.toString();
        const isOwner = conv.contextId.createdBy && conv.contextId.createdBy.toString() === userId.toString();
        if (isOwner) return true;
        return allOrganiserListingIds.includes(convListingId);
      });
    } else if (role === "user") {
      filteredConversations = conversations.filter((conv) => {
        if (!conv.contextId) return false;
        const convListingId = conv.contextId._id ? conv.contextId._id.toString() : conv.contextId.toString();
        const isOwner = conv.contextId.createdBy && conv.contextId.createdBy.toString() === userId.toString();
        const isAgent = allOrganiserListingIds.includes(convListingId);
        return !isOwner && !isAgent;
      });
    }

    // Apply pagination after filtering
    const total = filteredConversations.length;
    const skip = (page - 1) * limit;
    const pageSlice = filteredConversations.slice(skip, skip + limit);

    const roleMaps = await buildBatchListingTeamRoleMaps(
      pageSlice.map((conv) => ({
        listingId: conv.contextId?._id || conv.contextId,
        ownerId: conv.contextId?.createdBy,
      })),
    );

    const redactForGuest = role === "user";
    const paginatedConversations = pageSlice.map((conv) => {
      const lid = String(conv.contextId?._id || conv.contextId || "");
      const roleMap = roleMaps.get(lid) || new Map();
      const participantIds = new Set(
        (conv.participants || []).map((p) => String(p?._id || p)),
      );
      const isViewerTeam =
        !redactForGuest &&
        (roleMap.has(String(userId)) || allOrganiserListingIds.includes(lid));
      const redact = !isViewerTeam;

      return {
        ...conv,
        participants: redact
          ? (conv.participants || []).map((p) => scrubUserRef(p, userId))
          : conv.participants,
        lastMessage: conv.lastMessage
          ? attachSenderMeta(conv.lastMessage, roleMap, participantIds, {
              isSupport: false,
              redactPersonalIdentity: redact,
              viewerId: userId,
            })
          : conv.lastMessage,
      };
    });

    res.json({
      success: true,
      message: "Conversations fetched successfully",
      data: paginatedConversations,
      pagination: { total, page, limit, pages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error("[GET CONVERSATIONS ERROR]", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// 💬 Get Messages for a Conversation
const getMessages = async (req, res) => {
  const { conversationId } = req.params;
  const userId = req.user.id;
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
  const skip = (page - 1) * limit;

  try {
    const conversation = await Conversation.findById(conversationId);
    if (!conversation) {
      return res.status(404).json({ success: false, message: "Conversation not found" });
    }

    const isParticipant = (conversation.participants || []).some(
      (p) => p.toString() === userId.toString()
    );
    const isSupportConversation = conversation.contextType === "Support";
    const isReaderRepresentative = isSupportConversation
      ? false
      : await checkCustomerCareAccess(
          userId,
          conversation.contextId,
          conversation.contextType
        );

    if (!isParticipant && !isReaderRepresentative) {
      return res.status(403).json({
        success: false,
        message: "Not authorized to view this conversation",
      });
    }

    const [messages, total] = await Promise.all([
      Message.find({ conversationId })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate("sender", "firstName surname preferredFirstName profilePicture")
        .populate("receiver", "firstName surname preferredFirstName profilePicture")
        .lean(),
      Message.countDocuments({ conversationId }),
    ]);

    // Mark messages as read (honoring readReceipts preference for 1:1 non-representative chats)
    let sendReadReceipts = true;
    if (!isReaderRepresentative && !isSupportConversation) {
      const readerDoc = await User.findById(userId).select("privacyPreferences").lean();
      if (readerDoc?.privacyPreferences?.readReceipts === false) {
        sendReadReceipts = false;
      }
    }

    if (isReaderRepresentative || isSupportConversation) {
      // Mark all incoming messages not sent by this user as read
      await Message.updateMany(
        { conversationId, sender: { $ne: userId }, read: false },
        { $set: { read: true } }
      );
    } else if (sendReadReceipts) {
      // Mark messages received by this user as read
      await Message.updateMany(
        { conversationId, receiver: userId, read: false },
        { $set: { read: true } }
      );
    }

    // Reset unread count for reader and owner
    const unreadMap = conversation.unreadCount instanceof Map
      ? conversation.unreadCount
      : new Map(Object.entries(conversation.unreadCount || {}));

    unreadMap.set(userId.toString(), 0);

    // If representative is reading, also clear listing owner unread count
    let contextListing;
    if (conversation.contextType === "Event") {
      contextListing = await Event.findById(conversation.contextId).select("createdBy");
    } else if (conversation.contextType === "EventCenter") {
      contextListing = await EventCenter.findById(conversation.contextId).select("createdBy");
    }

    if (isReaderRepresentative && contextListing?.createdBy) {
      unreadMap.set(contextListing.createdBy.toString(), 0);
    }

    conversation.unreadCount = unreadMap;
    await conversation.save();

    const teamRoleMap = isSupportConversation
      ? new Map()
      : await buildListingTeamRoleMap(
          conversation.contextId,
          conversation.contextType,
          contextListing?.createdBy,
        );
    const participantIds = new Set(
      (conversation.participants || []).map((p) => String(p)),
    );
    const redactPersonalIdentity =
      !isReaderRepresentative && !isSupportConversation;
    const enrichedMessages = messages
      .reverse()
      .map((m) =>
        attachSenderMeta(m, teamRoleMap, participantIds, {
          isSupport: isSupportConversation,
          redactPersonalIdentity,
          viewerId: userId,
        }),
      );

    res.json({
      success: true,
      message: "Messages fetched successfully",
      data: enrichedMessages, // Return in chronological order
      pagination: { total, page, limit, pages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error("[GET MESSAGES ERROR]", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

const createSupportTicket = async (req, res) => {
  const senderId = req.user.id;
  const { subject, message, topic, bookingRef } = req.body || {};

  if (
    typeof subject !== "string" ||
    !subject.trim() ||
    typeof message !== "string" ||
    !message.trim()
  ) {
    return res.status(400).json({
      success: false,
      message: "Subject and message are required.",
    });
  }

  try {
    const cleanTopic = typeof topic === "string" && topic.trim() ? topic.trim().slice(0, 60) : "booking";
    const cleanSubject = subject.trim().slice(0, 200);
    const cleanRef = typeof bookingRef === "string" ? bookingRef.trim().slice(0, 120) : "";
    const cleanBody = message.trim().slice(0, 3000);

    const formattedContent = [
      `[${cleanTopic.toUpperCase()}] ${cleanSubject}`,
      cleanRef ? `Reference: ${cleanRef}` : "",
      "",
      cleanBody,
    ]
      .filter((line, idx) => idx === 2 || Boolean(line))
      .join("\n");

    const conversation = await Conversation.create({
      participants: [senderId],
      contextType: "Support",
      contextId: null,
      isReplied: false,
    });

    const savedMessage = await Message.create({
      conversationId: conversation._id,
      sender: senderId,
      receiver: null,
      content: formattedContent,
      contextType: "Support",
      contextId: null,
    });

    conversation.lastMessage = savedMessage._id;
    await conversation.save();

    const reference = `SUP-${String(conversation._id).slice(-6).toUpperCase()}`;
    return res.status(201).json({
      success: true,
      message: "Support ticket submitted successfully.",
      data: {
        reference,
        conversationId: conversation._id,
      },
    });
  } catch (err) {
    console.error("[CREATE SUPPORT TICKET ERROR]", err);
    return res.status(500).json({
      success: false,
      message: "Could not submit support ticket.",
    });
  }
};

function parseSupportOpeningTitle(content = "") {
  const firstLine = String(content || "").split("\n")[0]?.trim() || "";
  const match = firstLine.match(/^\[([^\]]+)\]\s*(.+)$/);
  if (match) {
    return {
      topic: match[1].trim(),
      subject: match[2].trim(),
    };
  }
  return {
    topic: "SUPPORT",
    subject: firstLine.slice(0, 120) || "Support Inquiry",
  };
}

const getSupportTickets = async (req, res) => {
  const userId = req.user.id;
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const skip = (page - 1) * limit;

  try {
    const [conversations, total] = await Promise.all([
      Conversation.find({
        participants: userId,
        contextType: "Support",
      })
        .populate({
          path: "lastMessage",
          select: "content createdAt sender read",
        })
        .sort({ updatedAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Conversation.countDocuments({
        participants: userId,
        contextType: "Support",
      }),
    ]);

    const convIds = conversations.map((c) => c._id);
    const openingMessages = convIds.length
      ? await Message.aggregate([
          { $match: { conversationId: { $in: convIds } } },
          { $sort: { createdAt: 1 } },
          {
            $group: {
              _id: "$conversationId",
              firstContent: { $first: "$content" },
            },
          },
        ])
      : [];
    const openingByConvId = new Map(
      openingMessages.map((item) => [String(item._id), item.firstContent || ""])
    );

    const formatted = conversations.map((conv) => {
      const openingContent =
        openingByConvId.get(String(conv._id)) || conv.lastMessage?.content || "";
      const { topic, subject } = parseSupportOpeningTitle(openingContent);
      const unreadCount = Number(
        conv.unreadCount instanceof Map
          ? conv.unreadCount.get(String(userId)) || 0
          : conv.unreadCount?.[String(userId)] || 0
      );
      return {
        _id: conv._id,
        reference: `SUP-${String(conv._id).slice(-6).toUpperCase()}`,
        topic,
        subject,
        isReplied: Boolean(conv.isReplied),
        unreadCount,
        lastMessage: conv.lastMessage || null,
        createdAt: conv.createdAt,
        updatedAt: conv.updatedAt,
      };
    });

    return res.status(200).json({
      success: true,
      data: formatted,
      pagination: {
        total,
        page,
        limit,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    console.error("[GET SUPPORT TICKETS ERROR]", err);
    return res.status(500).json({
      success: false,
      message: "Could not load support tickets.",
    });
  }
};

const replySupportTicket = async (req, res) => {
  const senderId = req.user.id;
  const { conversationId } = req.params;
  const { content } = req.body || {};

  if (!mongoose.isValidObjectId(conversationId)) {
    return res.status(400).json({
      success: false,
      message: "Invalid support conversation ID.",
    });
  }
  if (typeof content !== "string" || !content.trim()) {
    return res.status(400).json({
      success: false,
      message: "Reply message cannot be empty.",
    });
  }

  try {
    const conversation = await Conversation.findById(conversationId);
    if (!conversation || conversation.contextType !== "Support") {
      return res.status(404).json({
        success: false,
        message: "Support ticket not found.",
      });
    }

    const isParticipant = (conversation.participants || []).some(
      (p) => String(p) === String(senderId)
    );
    if (!isParticipant) {
      return res.status(403).json({
        success: false,
        message: "Not authorized to reply to this support ticket.",
      });
    }

    const savedMessage = await Message.create({
      conversationId: conversation._id,
      sender: senderId,
      receiver: null,
      content: content.trim().slice(0, 3000),
      contextType: "Support",
      contextId: null,
    });

    conversation.lastMessage = savedMessage._id;
    conversation.isReplied = false;

    const unreadMap =
      conversation.unreadCount instanceof Map
        ? conversation.unreadCount
        : new Map(Object.entries(conversation.unreadCount || {}));
    unreadMap.set(String(senderId), 0);
    conversation.unreadCount = unreadMap;
    await conversation.save();

    const populated = await Message.findById(savedMessage._id)
      .populate("sender", "firstName surname preferredFirstName profilePicture")
      .lean();

    return res.status(201).json({
      success: true,
      message: "Reply sent to support.",
      data: populated || savedMessage,
    });
  } catch (err) {
    console.error("[REPLY SUPPORT TICKET ERROR]", err);
    return res.status(500).json({
      success: false,
      message: "Could not send support reply.",
    });
  }
};

module.exports = {
  sendMessage,
  createSupportTicket,
  getSupportTickets,
  replySupportTicket,
  parseSupportOpeningTitle,
  getConversations,
  getMessages,
};
