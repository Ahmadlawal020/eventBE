const Conversation = require("../../models/client/conversation.schema");
const Message = require("../../models/client/message.schema");
const Event = require("../../models/client/event.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const {
  buildListingTeamRoleMap,
  attachSenderMeta,
} = require("../../services/messageAttribution.service");
const User = require("../../models/client/user.schema");
const UserEventTicket = require("../../models/client/userEventTicket.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const { recordAdminAction } = require("../../services/management/adminAudit.service");

const escapeRegex = (value = "") => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function resolveLinkedBookingReferences(messages = []) {
  const combined = messages.map((m) => m?.content || "").join("\n");
  const matches = Array.from(
    new Set(
      (combined.match(/\bMN[BS]-[A-Z0-9-]{4,28}\b/gi) || []).map((token) =>
        token.toUpperCase(),
      ),
    ),
  ).slice(0, 8);

  if (matches.length === 0) return [];

  const [eventTickets, venueBookings] = await Promise.all([
    UserEventTicket.find({ ticketNumber: { $in: matches } })
      .select("_id ticketNumber ticketName eventSnapshot.title status")
      .lean(),
    EventCenterBooking.find({ ticketNumber: { $in: matches } })
      .select("_id ticketNumber venueSnapshot.venueName status")
      .populate("eventCenter", "venueName")
      .lean(),
  ]);

  const linked = [];
  for (const t of eventTickets) {
    linked.push({
      kind: "event-ticket",
      id: String(t._id),
      ticketNumber: t.ticketNumber,
      title: t.eventSnapshot?.title || t.ticketName || "Event Ticket",
      status: t.status,
    });
  }
  for (const b of venueBookings) {
    linked.push({
      kind: "venue-booking",
      id: String(b._id),
      ticketNumber: b.ticketNumber,
      title:
        b.venueSnapshot?.venueName || b.eventCenter?.venueName || "Venue Booking",
      status: b.status,
    });
  }
  return linked;
}

const getConversations = async (req, res) => {
  try {
    const {
      search,
      scope = "support",
      contextType,
      page = 1,
      limit = 20,
    } = req.query;
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const skip = (pageNum - 1) * limitNum;

    const callerRoles = (req.managementStaff?.roles || req.user?.roles || []).map((r) =>
      String(r).toLowerCase(),
    );
    const hasFullSupportRead = callerRoles.some((r) =>
      ["admin", "super_admin", "superadmin", "compliance_auditor", "auditor", "support_admin", "support"].includes(r),
    );
    const matchStage = {};
    if (!hasFullSupportRead) {
      // Moderators can inspect customer-to-organiser inquiry threads for abuse review,
      // but cannot read private Support desk tickets.
      if (contextType === "Support" || scope === "support") {
        return res.status(403).json({
          success: false,
          message: "Customer support access required to view support tickets.",
        });
      }
      if (contextType && ["Event", "EventCenter"].includes(contextType)) {
        matchStage.contextType = contextType;
      } else {
        matchStage.contextType = { $in: ["Event", "EventCenter"] };
      }
    } else if (contextType && ["Support", "Event", "EventCenter"].includes(contextType)) {
      matchStage.contextType = contextType;
    } else if (scope === "inquiries") {
      matchStage.contextType = { $in: ["Event", "EventCenter"] };
    } else if (scope !== "all") {
      matchStage.contextType = "Support";
    }

    if (search) {
      const safe = escapeRegex(String(search).trim());
      const [users, matchingMessages] = await Promise.all([
        User.find({
          $or: [
            { firstName: { $regex: safe, $options: "i" } },
            { surname: { $regex: safe, $options: "i" } },
            { email: { $regex: safe, $options: "i" } },
          ],
        })
          .select("_id")
          .limit(200)
          .lean(),
        Message.find({ content: { $regex: safe, $options: "i" } })
          .select("conversationId")
          .limit(200)
          .lean(),
      ]);
      const convIds = matchingMessages
        .map((m) => m.conversationId)
        .filter(Boolean);
      matchStage.$or = [
        { participants: { $in: users.map((u) => u._id) } },
        ...(convIds.length ? [{ _id: { $in: convIds } }] : []),
      ];
    }

    const [conversations, total] = await Promise.all([
      Conversation.find(matchStage)
        .populate("participants", "firstName surname email profilePicture")
        .populate("contextId", "title venueName")
        .populate({
          path: "lastMessage",
          select: "content sender senderModel read createdAt",
        })
        .sort({ updatedAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      Conversation.countDocuments(matchStage),
    ]);

    const formatted = conversations.map((conv) => {
      const otherParticipants = (conv.participants || []).filter(
        (p) => p._id?.toString() !== req.user.id,
      );
      const unreadForAdmin = conv.unreadCount
        ? Array.from(
            conv.unreadCount instanceof Map
              ? conv.unreadCount.values()
              : Object.values(conv.unreadCount),
          ).reduce((sum, v) => sum + (Number(v) || 0), 0)
        : 0;

      const contextTitle =
        conv.contextId && typeof conv.contextId === "object"
          ? conv.contextId.title || conv.contextId.venueName || null
          : null;

      return {
        _id: conv._id,
        participants: conv.participants,
        user: otherParticipants[0] || conv.participants?.[0],
        lastMessage: conv.lastMessage,
        contextType: conv.contextType,
        contextId:
          conv.contextId && typeof conv.contextId === "object"
            ? conv.contextId._id
            : conv.contextId,
        contextTitle,
        isReplied: conv.isReplied,
        unreadCount: unreadForAdmin,
        updatedAt: conv.updatedAt,
        createdAt: conv.createdAt,
      };
    });

    res.status(200).json({
      success: true,
      data: {
        conversations: formatted,
        total,
        page: pageNum,
        pages: Math.ceil(total / limitNum),
      },
    });
  } catch (error) {
    console.error("[ADMIN SUPPORT - GET CONVERSATIONS]", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

const getConversationMessages = async (req, res) => {
  try {
    const { id } = req.params;
    if (!require("mongoose").isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid conversation ID" });
    }
    const pageNum = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const skip = (pageNum - 1) * limitNum;

    const conversation = await Conversation.findById(id)
      .populate("participants", "firstName surname email profilePicture")
      .lean();

    if (!conversation) {
      return res
        .status(404)
        .json({ success: false, message: "Conversation not found" });
    }

    const callerRoles = (req.managementStaff?.roles || req.user?.roles || []).map((r) =>
      String(r).toLowerCase(),
    );
    const hasFullSupportRead = callerRoles.some((r) =>
      ["admin", "super_admin", "superadmin", "compliance_auditor", "auditor", "support_admin", "support"].includes(r),
    );
    if (!hasFullSupportRead && conversation.contextType === "Support") {
      return res.status(403).json({
        success: false,
        message: "Customer support access required to view support ticket messages.",
      });
    }

    const [messages, total] = await Promise.all([
      Message.find({ conversationId: id })
        .populate("sender", "firstName surname email profilePicture")
        .populate("receiver", "firstName surname email")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      Message.countDocuments({ conversationId: id }),
    ]);

    let orderedMessages = messages.reverse();
    if (
      conversation.contextId &&
      ["Event", "EventCenter"].includes(conversation.contextType)
    ) {
      const TargetModel =
        conversation.contextType === "Event" ? Event : EventCenter;
      const listing = await TargetModel.findById(conversation.contextId)
        .select("createdBy")
        .lean();
      const teamRoleMap = await buildListingTeamRoleMap(
        conversation.contextId,
        conversation.contextType,
        listing?.createdBy,
      );
      const participantIds = new Set(
        (conversation.participants || []).map((p) => String(p?._id || p)),
      );
      orderedMessages = orderedMessages.map((m) =>
        attachSenderMeta(m, teamRoleMap, participantIds, {
          redactPersonalIdentity: false,
        }),
      );
    }
    const linkedRecords = await resolveLinkedBookingReferences(orderedMessages);

    res.status(200).json({
      success: true,
      data: {
        conversation,
        messages: orderedMessages,
        linkedRecords,
        total,
        page: pageNum,
        pages: Math.ceil(total / limitNum),
      },
    });
  } catch (error) {
    console.error("[ADMIN SUPPORT - GET MESSAGES]", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

const sendReply = async (req, res) => {
  try {
    const { id } = req.params;
    const { content } = req.body;
    if (!require("mongoose").isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid conversation ID" });
    }

    if (!content || !content.trim()) {
      return res
        .status(400)
        .json({ success: false, message: "Message content is required" });
    }

    const conversation = await Conversation.findById(id);
    if (!conversation) {
      return res
        .status(404)
        .json({ success: false, message: "Conversation not found" });
    }

    const callerRoles = (req.managementStaff?.roles || req.user?.roles || []).map((r) =>
      String(r).toLowerCase(),
    );
    const hasFullSupportRead = callerRoles.some((r) =>
      ["admin", "super_admin", "superadmin", "compliance_auditor", "auditor", "support_admin", "support"].includes(r),
    );
    if (!hasFullSupportRead && conversation.contextType === "Support") {
      return res.status(403).json({
        success: false,
        message: "Customer support access required to view support ticket messages.",
      });
    }

    // Strict separation of concerns: administrators reply only in Support
    // threads and never inject messages into private attendee<->organiser chats.
    if (conversation.contextType !== "Support") {
      return res.status(403).json({
        success: false,
        message:
          "Customer-to-organiser inquiry threads are read-only for administrators. Direct replies are restricted to Support Tickets.",
      });
    }

    const staffId = req.managementStaff?._id || req.user?.id;
    if (!staffId) {
      return res
        .status(404)
        .json({ success: false, message: "Admin actor not found" });
    }

    const recipient = conversation.participants[0];

    const message = await Message.create({
      conversationId: id,
      sender: staffId,
      senderModel: "Staff",
      receiver: recipient || null,
      content: content.trim(),
      read: false,
      contextType: "Support",
      contextId: null,
    });

    conversation.lastMessage = message._id;
    conversation.isReplied = true;

    if (recipient) {
      const unreadMap =
        conversation.unreadCount instanceof Map
          ? conversation.unreadCount
          : new Map(Object.entries(conversation.unreadCount || {}));
      const currentUnread = unreadMap.get(recipient.toString()) || 0;
      unreadMap.set(recipient.toString(), currentUnread + 1);
      conversation.unreadCount = unreadMap;
    }

    await conversation.save();

    await recordAdminAction({
      req,
      action: "SUPPORT_TICKET_REPLIED",
      targetType: "Conversation",
      targetId: conversation._id,
      metadata: { messageId: message._id },
    });

    if (recipient) {
      try {
        const {
          dispatchNotification,
          NOTIFICATION_TYPES,
        } = require("../../services/notification");
        const trimmed = content.trim();
        const snippet =
          trimmed.length > 90 ? `${trimmed.slice(0, 90)}...` : trimmed;
        const refCode = `SUP-${String(conversation._id).slice(-6).toUpperCase()}`;
        await dispatchNotification({
          recipient,
          type: NOTIFICATION_TYPES.MESSAGE_RECEIVED,
          targetRole: "user",
          title: `Munasaba Support replied (${refCode})`,
          message: snippet,
          referenceId: conversation._id,
          referenceType: "Conversation",
          data: {
            screen: "SupportTicket",
            conversationId: String(conversation._id),
            contextType: "Support",
            contextId: "",
            targetRole: "user",
          },
          priority: "high",
        });
      } catch (notifErr) {
        console.error("[ADMIN SUPPORT - REPLY NOTIFICATION ERROR]", notifErr);
      }
    }

    const populated = await Message.findById(message._id)
      .populate("sender", "firstName surname email profilePicture")
      .populate("receiver", "firstName surname email")
      .lean();

    res.status(201).json({ success: true, data: populated });
  } catch (error) {
    console.error("[ADMIN SUPPORT - SEND REPLY]", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

module.exports = {
  getConversations,
  getConversationMessages,
  sendReply,
};
