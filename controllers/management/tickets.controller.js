const mongoose = require("mongoose");
const Event = require("../../models/client/event.schema");
const Ticket = require("../../models/client/eventTicketType.schema");
const UserEventTicket = require("../../models/client/userEventTicket.schema");

const escapeRegex = (value = "") =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const listSort = (sort, issued = false) => {
  const common = {
    newest: { createdAt: -1 },
    oldest: { createdAt: 1 },
    name: issued ? { ticketName: 1 } : { name: 1 },
  };

  if (!issued && sort === "sales_end") return { salesEndAt: 1 };
  if (!issued && sort === "most_sold") return { soldQuantity: -1 };
  return common[sort] || common.newest;
};

const addSalesStatusFilter = (query, salesStatus) => {
  const now = new Date();

  if (salesStatus === "upcoming") {
    query.salesStartAt = { $gt: now };
  } else if (salesStatus === "on_sale") {
    query.$and = [
      { salesStartAt: { $lte: now } },
      { salesEndAt: { $gte: now } },
      { $expr: { $lt: ["$soldQuantity", "$totalQuantity"] } },
    ];
  } else if (salesStatus === "ended") {
    query.salesEndAt = { $lt: now };
  } else if (salesStatus === "sold_out") {
    query.$expr = { $gte: ["$soldQuantity", "$totalQuantity"] };
  }
};

const getTickets = async (req, res) => {
  try {
    const {
      search = "",
      ticketType,
      status,
      salesStatus,
      checkInStatus,
      sort = "newest",
      view = "ticket-types",
    } = req.query;
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(
      50,
      Math.max(1, Number.parseInt(req.query.limit, 10) || 20),
    );
    const skip = (page - 1) * limit;
    const normalizedSearch = String(search).trim();
    const ticketTypeQuery = {};
    const issuedTicketQuery = {};

    if (ticketType && ["PAID", "FREE", "DONATION"].includes(ticketType)) {
      ticketTypeQuery.ticketType = ticketType;
    }
    if (status && ["UNREDEEMED", "REDEEMED", "CANCELLED", "EXPIRED"].includes(status)) {
      issuedTicketQuery.status = status;
    }
    if (checkInStatus === "checked_in") {
      issuedTicketQuery["checkIn.isCheckedIn"] = true;
    } else if (checkInStatus === "not_checked_in") {
      issuedTicketQuery["checkIn.isCheckedIn"] = { $ne: true };
    }

    addSalesStatusFilter(ticketTypeQuery, salesStatus);

    if (normalizedSearch) {
      const safeSearch = escapeRegex(normalizedSearch);
      const searchExpression = new RegExp(safeSearch, "i");
      const matchingEvents = await Event.find({ title: searchExpression })
        .select("_id")
        .lean();
      const matchingEventIds = matchingEvents.map((event) => event._id);

      ticketTypeQuery.$or = [
        { name: searchExpression },
        { groupName: searchExpression },
        { eventId: { $in: matchingEventIds } },
      ];
      issuedTicketQuery.$or = [
        { ticketName: searchExpression },
        { ticketNumber: searchExpression },
        { "eventSnapshot.title": searchExpression },
        { "eventSnapshot.organiser.name": searchExpression },
        { "eventSnapshot.organiser.email": searchExpression },
      ];
    }

    const [
      ticketTypes,
      issuedTickets,
      totalTicketTypes,
      totalIssuedTickets,
      ticketAnalyticsRows,
      issuedAnalyticsRows,
    ] = await Promise.all([
      Ticket.find(ticketTypeQuery)
        .populate("eventId", "title status createdBy images schedule")
        .sort(listSort(sort))
        .skip(skip)
        .limit(limit)
        .lean(),
      UserEventTicket.find(issuedTicketQuery)
        .select(
          "ticketName ticketNumber status owner eventSnapshot ticketSnapshot checkIn redeemedAt transferHistory createdAt updatedAt",
        )
        .populate("owner", "firstName surname email")
        .sort(listSort(sort, true))
        .skip(skip)
        .limit(limit)
        .lean(),
      Ticket.countDocuments(ticketTypeQuery),
      UserEventTicket.countDocuments(issuedTicketQuery),
      Ticket.aggregate([
        {
          $facet: {
            summary: [
              {
                $group: {
                  _id: null,
                  ticketTypes: { $sum: 1 },
                  capacity: { $sum: "$totalQuantity" },
                  sold: { $sum: "$soldQuantity" },
                },
              },
            ],
            byKind: [
              {
                $group: {
                  _id: "$ticketType",
                  count: { $sum: 1 },
                  capacity: { $sum: "$totalQuantity" },
                  sold: { $sum: "$soldQuantity" },
                },
              },
              { $sort: { count: -1 } },
            ],
          },
        },
      ]),
      UserEventTicket.aggregate([
        {
          $facet: {
            summary: [
              {
                $group: {
                  _id: null,
                  issuedTickets: { $sum: 1 },
                  checkedInTickets: {
                    $sum: { $cond: ["$checkIn.isCheckedIn", 1, 0] },
                  },
                  redeemedTickets: {
                    $sum: { $cond: [{ $eq: ["$status", "REDEEMED"] }, 1, 0] },
                  },
                  cancelledTickets: {
                    $sum: {
                      $cond: [{ $eq: ["$status", "CANCELLED"] }, 1, 0],
                    },
                  },
                  transferredTickets: {
                    $sum: {
                      $cond: [
                        {
                          $gt: [
                            { $size: { $ifNull: ["$transferHistory", []] } },
                            0,
                          ],
                        },
                        1,
                        0,
                      ],
                    },
                  },
                },
              },
            ],
            byStatus: [
              { $group: { _id: "$status", count: { $sum: 1 } } },
              { $sort: { count: -1 } },
            ],
          },
        },
      ]),
    ]);

    const ticketAnalytics = ticketAnalyticsRows[0] || {
      summary: [],
      byKind: [],
    };
    const issuedAnalytics = issuedAnalyticsRows[0] || {
      summary: [],
      byStatus: [],
    };
    const inventory = ticketAnalytics.summary[0] || {
      ticketTypes: 0,
      capacity: 0,
      sold: 0,
    };
    const issuedSummary = issuedAnalytics.summary[0] || {
      issuedTickets: 0,
      checkedInTickets: 0,
      redeemedTickets: 0,
      cancelledTickets: 0,
      transferredTickets: 0,
    };
    const {
      issuedTickets: allIssuedTickets,
      checkedInTickets,
      redeemedTickets,
      cancelledTickets,
      transferredTickets,
    } = issuedSummary;
    const activeTotal =
      view === "issued-tickets" ? totalIssuedTickets : totalTicketTypes;

    return res.status(200).json({
      success: true,
      data: {
        metrics: {
          ticketTypes: inventory.ticketTypes,
          issuedTickets: allIssuedTickets,
          checkedInTickets,
          redeemedTickets,
          cancelledTickets,
          transferredTickets,
          totalCapacity: inventory.capacity,
          soldTickets: inventory.sold,
          availableInventory: Math.max(0, inventory.capacity - inventory.sold),
          sellThroughRate: inventory.capacity
            ? Math.round((inventory.sold / inventory.capacity) * 1000) / 10
            : 0,
          checkInRate: allIssuedTickets
            ? Math.round((checkedInTickets / allIssuedTickets) * 1000) / 10
            : 0,
        },
        ticketTypes,
        issuedTickets,
        issuedByStatus: issuedAnalytics.byStatus,
        typesByKind: ticketAnalytics.byKind,
        pagination: {
          total: activeTotal,
          totalTicketTypes,
          totalIssuedTickets,
          page,
          limit,
          pages: Math.ceil(activeTotal / limit),
          ticketTypePages: Math.ceil(totalTicketTypes / limit),
          issuedTicketPages: Math.ceil(totalIssuedTickets / limit),
        },
      },
    });
  } catch (error) {
    console.error("[ADMIN TICKETS ERROR]", error);
    return res.status(500).json({
      success: false,
      message: "Server error fetching tickets",
    });
  }
};

// @desc Get a ticket tier or an issued ticket with its operational context
// @route GET /api/admin/tickets/:id
const getTicketDetail = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid ticket ID",
      });
    }

    let ticket = await Ticket.findById(id)
      .populate({
        path: "eventId",
        select: "title status images location schedule createdBy",
        populate: {
          path: "createdBy",
          select: "firstName surname email phoneNumber profilePicture",
        },
      })
      .lean();

    if (ticket) {
      return res.status(200).json({
        success: true,
        data: { ticket, ticketType: "ticket-type" },
      });
    }

    ticket = await UserEventTicket.findById(id)
      .select(
        "bookingId eventId ticketTypeId ticketName ticketNumber status owner qrPayload validSchedule eventSnapshot ticketSnapshot checkIn checkInHistory redeemedAt redeemedBy invalidatedReason invalidatedAt refundHold saleChannel walkInBuyer guestDetails occurrence transferHistory createdAt updatedAt",
      )
      .populate("owner", "firstName surname email phoneNumber profilePicture")
      .populate(
        "eventId",
        "title status eventType images location schedule arrivalGuide performers",
      )
      .populate(
        "bookingId",
        "paymentStatus paymentMethod totalAmount currency status createdAt",
      )
      .populate("ticketTypeId", "name ticketType")
      .populate("redeemedBy", "firstName surname email")
      .populate("checkIn.checkedInBy", "firstName surname email")
      .populate("transferHistory.fromUser", "firstName surname email")
      .populate("transferHistory.toUser", "firstName surname email")
      .lean();

    if (ticket) {
      const hasQrPayload = Boolean(ticket.qrPayload);
      delete ticket.qrPayload;
      return res.status(200).json({
        success: true,
        data: {
          ticket: { ...ticket, hasQrPayload },
          ticketType: "issued-ticket",
        },
      });
    }

    return res
      .status(404)
      .json({ success: false, message: "Ticket not found" });
  } catch (error) {
    console.error("[ADMIN GET TICKET DETAIL ERROR]", error);
    return res.status(500).json({
      success: false,
      message: "Server error fetching ticket detail",
    });
  }
};

const getGateOverview = async (req, res) => {
  try {
    const requestedEventId =
      typeof req.query.eventId === "string" &&
      mongoose.isValidObjectId(req.query.eventId)
        ? req.query.eventId
        : null;

    const events = await Event.find({
      status: { $in: ["LISTED", "UNLISTED", "COMPLETED"] },
    })
      .select("_id title status location schedule capacity occurrence")
      .sort({ "schedule.from": -1, createdAt: -1 })
      .limit(50)
      .lean();

    let selectedEvent = requestedEventId
      ? events.find((e) => String(e._id) === requestedEventId)
      : events.find((e) => e.status === "LISTED") || events[0];

    if (!selectedEvent && requestedEventId) {
      selectedEvent = await Event.findById(requestedEventId)
        .select("_id title status location schedule capacity occurrence")
        .lean();
    }

    const eventOptions = events.map((e) => ({
      _id: String(e._id),
      title: e.title || "Untitled event",
      status: e.status,
      schedule: e.schedule,
    }));

    if (!selectedEvent) {
      return res.status(200).json({
        success: true,
        data: {
          events: eventOptions,
          eventId: null,
          eventTitle: "No events available",
          venueName: "—",
          totalCapacity: 0,
          totalIssued: 0,
          totalCheckedIn: 0,
          checkInPercentage: 0,
          peakScanVelocity: 0,
          currentVelocity: 0,
          stations: [],
          recentScans: [],
          duplicateAlerts: [],
        },
      });
    }

    const [tierAgg, issuedTickets] = await Promise.all([
      Ticket.aggregate([
        { $match: { eventId: selectedEvent._id } },
        {
          $group: {
            _id: null,
            capacity: { $sum: "$totalQuantity" },
            sold: { $sum: "$soldQuantity" },
          },
        },
      ]),
      UserEventTicket.find({
        eventId: selectedEvent._id,
        status: { $ne: "CANCELLED" },
      })
        .select(
          "_id ticketNumber ticketName status checkIn checkInHistory guestDetails owner updatedAt",
        )
        .populate("owner", "firstName surname email")
        .lean(),
    ]);

    const totalIssued = issuedTickets.length;
    const totalCapacity = Math.max(
      selectedEvent.capacity || 0,
      tierAgg[0]?.capacity || 0,
      totalIssued,
    );
    const totalCheckedIn = issuedTickets.filter(
      (t) => t.checkIn?.isCheckedIn || t.status === "REDEEMED",
    ).length;
    const checkInPercentage = totalIssued
      ? Math.round((totalCheckedIn / totalIssued) * 100)
      : 0;

    const now = Date.now();
    const fiveMinAgo = now - 5 * 60 * 1000;
    const allScans = [];
    const stationMap = new Map();
    const minuteBuckets = new Map();

    for (const ticket of issuedTickets) {
      const guestName =
        ticket.guestDetails?.fullName ||
        (ticket.owner && typeof ticket.owner === "object"
          ? `${ticket.owner.firstName || ""} ${ticket.owner.surname || ""}`.trim() ||
            ticket.owner.email
          : null) ||
        "Guest";

      const history = Array.isArray(ticket.checkInHistory)
        ? ticket.checkInHistory
        : [];
      for (const entry of history) {
        const atMs = entry.at ? new Date(entry.at).getTime() : 0;
        const attendantName =
          entry.actorSnapshot?.name || entry.actorRole || "Gate Staff";
        const gateName = entry.method === "MANUAL" ? "Manual Desk" : "QR Gate";
        const scanStatus =
          entry.action === "CHECKED_IN"
            ? "SUCCESS"
            : entry.action === "SCAN_REJECTED"
              ? "DUPLICATE_ALERT"
              : "INVALID_REVOKED";

        allScans.push({
          id: `${ticket._id}-${entry._id || atMs}`,
          ticketId: String(ticket._id),
          ticketNumber: ticket.ticketNumber,
          guestName,
          tierName: ticket.ticketName || "General",
          gateName,
          attendantName,
          scannedAt: entry.at || ticket.updatedAt,
          reason: entry.reason || undefined,
          status: scanStatus,
          _atMs: atMs,
        });

        if (entry.action === "CHECKED_IN") {
          const minuteKey = Math.floor(atMs / 60000);
          minuteBuckets.set(minuteKey, (minuteBuckets.get(minuteKey) || 0) + 1);
          const stationKey = `${attendantName}::${gateName}`;
          const existing = stationMap.get(stationKey) || {
            gateId: stationKey,
            name: gateName,
            scansCount: 0,
            activeAttendant: attendantName,
            lastAt: 0,
          };
          existing.scansCount += 1;
          if (atMs > existing.lastAt) existing.lastAt = atMs;
          stationMap.set(stationKey, existing);
        }
      }
    }

    allScans.sort((a, b) => b._atMs - a._atMs);
    const recentScans = allScans.slice(0, 30).map(({ _atMs, ...scan }) => scan);
    const duplicateAlerts = allScans
      .filter((s) => s.status === "DUPLICATE_ALERT")
      .slice(0, 20)
      .map(({ _atMs, ...scan }) => scan);

    const recentFiveMin = allScans.filter(
      (s) => s.status === "SUCCESS" && s._atMs >= fiveMinAgo,
    ).length;
    const currentVelocity = Math.round((recentFiveMin / 5) * 10) / 10;
    const peakScanVelocity = minuteBuckets.size
      ? Math.max(...minuteBuckets.values())
      : 0;

    const stations = [...stationMap.values()]
      .sort((a, b) => b.scansCount - a.scansCount)
      .slice(0, 8)
      .map(({ lastAt, ...station }) => ({
        ...station,
        status:
          now - lastAt <= 5 * 60 * 1000
            ? "BUSY"
            : now - lastAt <= 30 * 60 * 1000
              ? "ONLINE"
              : "STANDBY",
      }));

    const venueName =
      selectedEvent.location?.addressString ||
      [selectedEvent.location?.city, selectedEvent.location?.country]
        .filter(Boolean)
        .join(", ") ||
      "Location not provided";

    return res.status(200).json({
      success: true,
      data: {
        events: eventOptions,
        eventId: String(selectedEvent._id),
        eventTitle: selectedEvent.title || "Untitled event",
        eventStatus: selectedEvent.status,
        venueName,
        totalCapacity,
        totalIssued,
        totalCheckedIn,
        checkInPercentage,
        peakScanVelocity,
        currentVelocity,
        stations,
        recentScans,
        duplicateAlerts,
      },
    });
  } catch (error) {
    console.error("[ADMIN GATE OVERVIEW ERROR]", error);
    return res.status(500).json({
      success: false,
      message: "Server error loading gate operations overview",
    });
  }
};

const adminManualCheckIn = async (req, res) => {
  try {
    const ticketNumber =
      typeof req.body?.ticketNumber === "string"
        ? req.body.ticketNumber.trim()
        : "";
    const notes =
      typeof req.body?.notes === "string" ? req.body.notes.trim().slice(0, 500) : "";

    if (!ticketNumber) {
      return res.status(400).json({
        success: false,
        message: "Enter a ticket number to authorize entry.",
      });
    }

    const existing = await UserEventTicket.findOne({ ticketNumber })
      .select("_id eventId ticketNumber status checkIn refundHold")
      .lean();

    if (!existing) {
      const {
        TRANSFERRED_QR_CODE,
        TRANSFERRED_QR_MESSAGE,
        findTransferredEventTicketByOldNumber,
      } = require("../../services/ticketQrSecurity.service");
      const transferred = await findTransferredEventTicketByOldNumber(ticketNumber);
      if (transferred) {
        return res.status(409).json({
          success: false,
          code: TRANSFERRED_QR_CODE,
          message: TRANSFERRED_QR_MESSAGE,
        });
      }
      return res.status(404).json({
        success: false,
        message: `Ticket ${ticketNumber} was not found.`,
      });
    }
    if (existing.refundHold) {
      return res.status(409).json({
        success: false,
        message: "Entry is blocked because this ticket has an active refund hold.",
      });
    }
    if (existing.status === "REDEEMED" || existing.checkIn?.isCheckedIn) {
      return res.status(409).json({
        success: false,
        message: "This ticket has already been checked in.",
      });
    }
    if (existing.status !== "UNREDEEMED") {
      return res.status(409).json({
        success: false,
        message: `Ticket cannot be checked in from status ${existing.status}.`,
      });
    }

    const { checkInEventTicket } = require("../../services/eventEntry.service");
    const checkedIn = await checkInEventTicket({
      eventId: existing.eventId,
      ticketId: existing._id,
      ticketNumber: existing.ticketNumber,
      actor: req.user.id,
      method: "MANUAL",
    });

    if (!checkedIn) {
      return res.status(409).json({
        success: false,
        message:
          "Ticket could not be checked in. It may be expired, from a prior occurrence, or already redeemed.",
      });
    }

    const { recordAdminAction } = require("../../services/management/adminAudit.service");
    await recordAdminAction({
      req,
      action: "ADMIN_MANUAL_TICKET_CHECKIN",
      targetType: "UserEventTicket",
      targetId: checkedIn._id,
      previousValue: { status: existing.status, isCheckedIn: false },
      newValue: { status: checkedIn.status, isCheckedIn: true, method: "MANUAL" },
      metadata: {
        ticketNumber: checkedIn.ticketNumber,
        eventId: checkedIn.eventId,
        notes: notes || undefined,
      },
    });

    return res.status(200).json({
      success: true,
      message: `Checked in ${checkedIn.ticketNumber}`,
      data: {
        ticketId: checkedIn._id,
        ticketNumber: checkedIn.ticketNumber,
        status: checkedIn.status,
      },
    });
  } catch (error) {
    console.error("[ADMIN MANUAL CHECKIN ERROR]", error);
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      message:
        statusCode !== 500
          ? error.message
          : "Server error processing manual check-in",
    });
  }
};

module.exports = {
  getTickets,
  getTicketDetail,
  getGateOverview,
  adminManualCheckIn,
};
