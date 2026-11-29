const mongoose = require("mongoose");
const TicketTransferRequest = require("../../models/client/ticketTransferRequest.schema");
const UserEventTicket = require("../../models/client/userEventTicket.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const User = require("../../models/client/user.schema");
const Event = require("../../models/client/event.schema");
const EventCenter = require("../../models/client/eventCenter.schema");

const STATUSES = ["PENDING", "ACCEPTED", "DECLINED", "CANCELLED"];
const CATEGORIES = ["USER_EVENT", "EVENT_CENTER"];
const positiveInteger = (value, fallback, max) => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, max) : fallback;
};
const personFields = "firstName surname email phoneNumber profilePicture";

// Both endpoints expose the same allowlisted ticket summary, never signed QR payloads.
const enrichTransfer = async (transfer) => {
  let ticketDetails = null;
  if (transfer.ticketCategory === "USER_EVENT") {
    ticketDetails = await UserEventTicket.findById(transfer.ticketId)
      .select(
        "ticketName ticketNumber status eventId eventSnapshot ticketSnapshot",
      )
      .populate("eventId", "title images eventType")
      .lean();
  } else if (transfer.ticketCategory === "EVENT_CENTER") {
    ticketDetails = await EventCenterBooking.findById(transfer.ticketId)
      .select("ticketNumber status eventCenter totalPrice selectedDates bookingUnit duration")
      .populate("eventCenter", "venueName location images venueType")
      .lean();
  }
  return { ...transfer, ticketDetails };
};

const getTransfers = async (req, res) => {
  try {
    const { status, search, ticketCategory } = req.query;
    if (status && status !== "all" && !STATUSES.includes(status)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid transfer status" });
    }
    if (ticketCategory && !CATEGORIES.includes(ticketCategory)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid ticket category" });
    }
    if (search !== undefined && typeof search !== "string") {
      return res
        .status(400)
        .json({ success: false, message: "Search must be text" });
    }
    const page = positiveInteger(req.query.page, 1, 1000000);
    const limit = positiveInteger(req.query.limit, 20, 100);
    const query = {};
    if (status && status !== "all") query.status = status;
    if (ticketCategory) query.ticketCategory = ticketCategory;
    if (search?.trim()) {
      const text = search.trim().slice(0, 200);
      const expression = new RegExp(
        text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
        "i",
      );
      const [people, events, venues] = await Promise.all([
        User.find({
          $or: [
            { firstName: expression },
            { surname: expression },
            { email: expression },
          ],
        })
          .select("_id")
          .limit(500)
          .lean(),
        Event.find({ title: expression }).select("_id").limit(500).lean(),
        EventCenter.find({ venueName: expression }).select("_id").limit(500).lean(),
      ]);
      const [eventTickets, venueTickets] = await Promise.all([
        UserEventTicket.find({
          $or: [
            { ticketNumber: expression },
            { ticketName: expression },
            { "eventSnapshot.title": expression },
            { eventId: { $in: events.map((item) => item._id) } },
          ],
        })
          .select("_id")
          .limit(500)
          .lean(),
        EventCenterBooking.find({
          $or: [
            { ticketNumber: expression },
            { eventCenter: { $in: venues.map((item) => item._id) } },
          ],
        })
          .select("_id")
          .limit(500)
          .lean(),
      ]);
      const peopleIds = people.map((person) => person._id);
      query.$or = [
        { sender: { $in: peopleIds } },
        { recipient: { $in: peopleIds } },
        {
          ticketCategory: "USER_EVENT",
          ticketId: { $in: eventTickets.map((item) => item._id) },
        },
        {
          ticketCategory: "EVENT_CENTER",
          ticketId: { $in: venueTickets.map((item) => item._id) },
        },
      ];
      if (mongoose.isValidObjectId(text))
        query.$or.push({ _id: new mongoose.Types.ObjectId(text) });
    }
    // Apply search before pagination; compute KPI counts across all statuses for the active category/search.
    const metricsQuery = { ...query };
    delete metricsQuery.status;
    const [records, total, groups] = await Promise.all([
      TicketTransferRequest.find(query)
        .populate("sender", personFields)
        .populate("recipient", personFields)
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      TicketTransferRequest.countDocuments(query),
      TicketTransferRequest.aggregate([
        { $match: metricsQuery },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),
    ]);
    const counts = Object.fromEntries(
      groups.map((group) => [group._id, group.count]),
    );
    const totalAllStatuses = groups.reduce((sum, group) => sum + group.count, 0);
    const transfers = await Promise.all(records.map(enrichTransfer));
    return res.status(200).json({
      success: true,
      data: {
        transfers,
        metrics: {
          totalTransfers: totalAllStatuses,
          pendingAcceptance: counts.PENDING || 0,
          completedTransfers: counts.ACCEPTED || 0,
          declinedOrCancelled: (counts.DECLINED || 0) + (counts.CANCELLED || 0),
        },
        pagination: { total, page, limit, pages: Math.ceil(total / limit) },
      },
    });
  } catch (error) {
    console.error("[ADMIN GET TRANSFERS ERROR]", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error fetching transfers" });
  }
};

const getTransferDetail = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id))
      return res
        .status(400)
        .json({ success: false, message: "Invalid transfer ID" });
    const transfer = await TicketTransferRequest.findById(req.params.id)
      .populate("sender", personFields)
      .populate("recipient", personFields)
      .lean();
    if (!transfer)
      return res
        .status(404)
        .json({ success: false, message: "Transfer not found" });
    return res
      .status(200)
      .json({
        success: true,
        data: { transfer: await enrichTransfer(transfer) },
      });
  } catch (error) {
    console.error("[ADMIN GET TRANSFER DETAIL ERROR]", error);
    return res
      .status(500)
      .json({
        success: false,
        message: "Server error fetching transfer detail",
      });
  }
};
const cancelTransfer = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid transfer ID" });
    }
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 1000) : "";
    const transfer = await TicketTransferRequest.findById(req.params.id);
    if (!transfer) {
      return res.status(404).json({ success: false, message: "Transfer not found" });
    }
    if (transfer.status !== "PENDING") {
      return res.status(409).json({
        success: false,
        message: `Only PENDING transfers can be cancelled (current status: ${transfer.status}).`,
      });
    }
    const previousValue = { status: transfer.status };
    transfer.status = "CANCELLED";
    transfer.respondedAt = new Date();
    await transfer.save();
    await require("../../services/management/adminAudit.service").recordAdminAction({
      req,
      action: "TRANSFER_CANCELLED_BY_ADMIN",
      targetType: "TicketTransferRequest",
      targetId: transfer._id,
      previousValue,
      newValue: { status: "CANCELLED" },
      metadata: { reason, ticketCategory: transfer.ticketCategory, ticketId: transfer.ticketId },
    });
    try {
      const { dispatchNotification, NOTIFICATION_TYPES } = require("../../services/notification");
      const reasonText = reason ? `: ${reason}` : ".";
      const recipients = [...new Set([transfer.sender, transfer.recipient].filter(Boolean).map(String))];
      await Promise.allSettled(
        recipients.map((recipientId) =>
          dispatchNotification({
            recipient: recipientId,
            type: NOTIFICATION_TYPES.TICKET_TRANSFER_CANCELLED,
            title: "Ticket transfer cancelled",
            message: `A pending ticket transfer was cancelled by platform support${reasonText}`,
            referenceId: transfer._id,
            referenceType: "TicketTransferRequest",
            data: { screen: "TransferDetails", requestId: String(transfer._id) },
          }),
        ),
      );
    } catch (notifyErr) {
      console.error("[ADMIN CANCEL TRANSFER NOTIFY ERROR]", notifyErr?.message || notifyErr);
    }
    return res.status(200).json({
      success: true,
      message: "Pending transfer cancelled.",
      data: { transfer: await enrichTransfer(transfer.toObject()) },
    });
  } catch (error) {
    console.error("[ADMIN CANCEL TRANSFER ERROR]", error);
    return res.status(500).json({ success: false, message: "Could not cancel transfer" });
  }
};

module.exports = { getTransfers, getTransferDetail, cancelTransfer };
