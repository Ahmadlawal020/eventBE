const mongoose = require("mongoose");
const Venue = require("../../models/client/eventCenter.schema");
const Tickets = require("../../models/client/eventCenterBooking.schema");
const bookingTypes = [
  { _id: "hour", name: "Hourly bookings" },
  { _id: "day", name: "Daily bookings" },
];
const typeKey = value => {
  if (!bookingTypes.some(type => type._id === value)) throw invalid("Invalid booking type.");
  return value;
};
const Refund = require("../../models/client/eventCenterRefund.schema");
const User = require("../../models/client/user.schema");
const invalid = (message) => Object.assign(new Error(message), { status: 400 });
const oid = (value) => {
  if (!mongoose.isValidObjectId(value)) throw invalid("Invalid identifier.");
  return new mongoose.Types.ObjectId(value);
};
async function owner(req) {
  const { hasVenuePermission } = require("../../services/venueAccess.service");
  const event = await Venue.findById(oid(req.params.id))
    .select("_id createdBy")
    .lean();
  if (!event) throw Object.assign(new Error("Event center not found."), { status: 404 });
  const allowed =
    String(event.createdBy) === String(req.user.id) ||
    (await hasVenuePermission(req.user.id, event, ["VIEW_FINANCES", "MANAGE_BOOKINGS"]));
  if (!allowed)
    throw Object.assign(new Error("Event center not found."), { status: 404 });
  return event;
}
function paging(query) {
  const page = query.page === undefined ? 1 : Number(query.page);
  const limit = query.limit === undefined ? 25 : Number(query.limit);
  if (
    !Number.isInteger(page) ||
    page < 1 ||
    page > 10000 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    throw invalid("Invalid page or page size.");
  return { page, limit };
}
const count = (condition) => ({ $sum: { $cond: [condition, 1, 0] } });
const has = (field) => ({ $ne: [{ $ifNull: [field, ""] }, ""] });
function base(eventCenter, typeId) {
  return [
    { $match: { eventCenter, ...(typeId ? { bookingUnit: typeId } : {}) } },
    { $set: { providerRefundState: "$refund.state" } },
    {
      $lookup: {
        from: Refund.collection.name,
        localField: "_id",
        foreignField: "ticketId",
        as: "refund",
        pipeline: [
          {
            $project: {
              status: 1,
              amountMinor: 1,
              currency: 1,
              markedPaidAt: 1,
              bankDetailsSubmittedAt: 1,
              "bankDetails.accountName": 1,
              "bankDetails.accountNumber": 1,
              "bankDetails.bankCode": 1,
            },
          },
        ],
      },
    },
    {
      $set: {
        refund: { $arrayElemAt: ["$refund", 0] },
        holderId: { $ifNull: ["$buyer", "$_id"] },
      },
    },
    {
      $set: {
        free: {
          $or: [
            { $eq: ["$bookingKind", "FREE"] },
            { $eq: ["$subtotalPrice.amount", 0] },
          ],
        },
        details: {
          $and: [
            has("$refund.bankDetails.accountName"),
            has("$refund.bankDetails.accountNumber"),
            has("$refund.bankDetails.bankCode"),
          ],
        },
        paid: { $ne: [{ $ifNull: ["$refund.markedPaidAt", null] }, null] },
      },
    },
    {
      $set: {
        code: {
          $switch: {
            branches: [
              { case: has("$providerRefundState"), then: "provider" },
              {
                case: { $eq: ["$refund.status", "DISPUTED"] },
                then: "disputed",
              },
              {
                case: { $eq: ["$refund.status", "OVERDUE"] },
                then: { $cond: ["$paid", "confirmationOverdue", "overdue"] },
              },
              {
                case: { $eq: ["$refund.status", "CONFIRMED_BY_BUYER"] },
                then: "complete",
              },
              {
                case: { $eq: ["$refund.status", "MARKED_PAID"] },
                then: "sent",
              },
              {
                case: { $eq: ["$refund.status", "DUE_FROM_ORGANISER"] },
                then: "ready",
              },
              {
                case: { $ne: [{ $ifNull: ["$refund._id", null] }, null] },
                then: "waiting",
              },
            ],
            default: { $cond: [
              { $or: ["$free", { $in: ["$status", ["ACTIVE", "CONFIRMED", "PENDING_REVIEW", "COMPLETED"]] }] },
              "none", "review",
            ] },
          },
        },
      },
    },
    {
      $set: {
        priority: {
          $switch: {
            branches: [
              { case: { $in: ["$code", ["disputed", "review"]] }, then: 0 },
              {
                case: { $in: ["$code", ["overdue", "confirmationOverdue"]] },
                then: 1,
              },
              { case: { $eq: ["$code", "ready"] }, then: 2 },
              { case: { $eq: ["$code", "waiting"] }, then: 3 },
              { case: { $eq: ["$code", "sent"] }, then: 5 },
              { case: { $eq: ["$code", "complete"] }, then: 6 },
            ],
            default: 7,
          },
        },
      },
    },
  ];
}
const stats = () => ({
  total: { $sum: 1 },
  pending: count({
    $in: ["$code", ["disputed", "review", "overdue", "ready", "waiting", "provider"]],
  }),
  sent: count({ $in: ["$code", ["sent", "confirmationOverdue"]] }),
  complete: count({ $eq: ["$code", "complete"] }),
  attention: count({ $lte: ["$priority", 1] }),
});
const safe = (handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (error) {
    res
      .status(error.status || 500)
      .json({
        message: error.status
          ? error.message
          : "Could not load refund workspace.",
      });
  }
};
const summary = safe(async (req, res) => {
  const event = await owner(req);
  const [types, totals, legacy] = await Promise.all([
    Promise.resolve(bookingTypes),
    Tickets.aggregate([
      ...base(event._id),
      {
        $group: {
          _id: { type: "$bookingUnit", holder: "$holderId" },
          name: { $first: { $cond: [{ $eq: ["$bookingUnit", "hour"] }, "Hourly bookings", "Daily bookings"] } },
          ...stats(),
        },
      },
      {
        $group: {
          _id: "$_id.type",
          name: { $first: "$name" },
          holders: { $sum: 1 },
          ...Object.fromEntries(
            ["total", "pending", "sent", "complete", "attention"].map((key) => [
              key,
              { $sum: `$${key}` },
            ]),
          ),
        },
      },
    ]),
    Refund.countDocuments({ eventCenterId: event._id, ticketId: null }),
  ]);
  const tiers = new Map(
    types.map((type) => [
      String(type._id),
      {
        ...type,
        holders: 0,
        total: 0,
        pending: 0,
        sent: 0,
        complete: 0,
        attention: 0,
      },
    ]),
  );
  for (const total of totals)
    tiers.set(String(total._id), { ...tiers.get(String(total._id)), ...total });
  res.json({ data: { tiers: [...tiers.values()], reviewCount: legacy } });
});
const holders = safe(async (req, res) => {
  const event = await owner(req),
    typeId = typeKey(req.query.ticketTypeId);
  const { page, limit } = paging(req.query);
  const search = req.query.search || "",
    filter = req.query.filter || "all";
  if (
    typeof search !== "string" ||
    search.length > 100 ||
    ![
      "all",
      "cancelled",
      "attention",
      "ready",
      "details",
      "waiting",
      "sent",
      "complete",
      "none",
    ].includes(filter)
  )
    throw invalid("Invalid search or filter.");
  const expression = {
    cancelled: { $eq: ["$status", "CANCELLED"] },
    attention: { $lte: ["$priority", 1] },
    ready: {
      $and: [
        "$details",
        { $eq: ["$paid", false] },
        { $in: ["$code", ["ready", "overdue"]] },
      ],
    },
    details: "$details",
    waiting: {
      $and: [
        { $eq: ["$details", false] },
        { $eq: ["$paid", false] },
        { $ne: [{ $ifNull: ["$refund._id", null] }, null] },
        { $in: ["$code", ["waiting", "overdue", "ready", "disputed"]] },
      ],
    },
    sent: { $in: ["$code", ["sent", "confirmationOverdue"]] },
    complete: { $eq: ["$code", "complete"] },
    none: { $eq: ["$code", "none"] },
    all: true,
  }[filter];
  const regex = search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const [result] = await Tickets.aggregate([
    ...base(event._id, typeId),
    {
      $lookup: {
        from: User.collection.name,
        localField: "buyer",
        foreignField: "_id",
        pipeline: [{ $project: { firstName: 1, surname: 1, email: 1 } }],
        as: "person",
      },
    },
    { $set: { person: { $arrayElemAt: ["$person", 0] } } },
    {
      $set: {
        matches: { $cond: [expression, 1, 0] },
        searchMatch: {
          $cond: [
            {
              $regexMatch: {
                input: {
                  $concat: [
                    { $ifNull: ["$person.firstName", ""] },
                    " ",
                    { $ifNull: ["$person.surname", ""] },
                    " ",
                    { $ifNull: ["$person.email", ""] },
                    " ",
                    { $ifNull: ["$ticketNumber", ""] },
                  ],
                },
                regex,
                options: "i",
              },
            },
            1,
            0,
          ],
        },
      },
    },
    { $sort: { priority: 1, _id: 1 } },
    {
      $group: {
        _id: {
          holder: "$holderId",
          currency: { $ifNull: ["$refund.currency", ""] },
        },
        person: { $first: "$person" },
        priority: { $first: "$priority" },
        code: { $first: "$code" },
        count: { $sum: 1 },
        amount: { $sum: "$refund.amountMinor" },
        matches: { $max: "$matches" },
        searchMatch: { $max: "$searchMatch" },
        transferred: {
          $max: {
            $cond: [
              { $gt: [{ $size: { $ifNull: ["$transferHistory", []] } }, 0] },
              1,
              0,
            ],
          },
        },
      },
    },
    { $sort: { priority: 1 } },
    {
      $group: {
        _id: "$_id.holder",
        person: { $first: "$person" },
        code: { $first: "$code" },
        priority: { $first: "$priority" },
        count: { $sum: "$count" },
        amounts: {
          $push: { currency: "$_id.currency", amountMinor: "$amount" },
        },
        matches: { $max: "$matches" },
        searchMatch: { $max: "$searchMatch" },
        transferred: { $max: "$transferred" },
      },
    },
    { $match: { matches: 1, searchMatch: 1 } },
    {
      $facet: {
        total: [{ $count: "count" }],
        items: [
          { $sort: { priority: 1, _id: 1 } },
          { $skip: (page - 1) * limit },
          { $limit: limit },
        ],
      },
    },
  ]);
  res.json({
    data: {
      items: result.items,
      total: result.total[0]?.count || 0,
      page,
      limit,
    },
  });
});
const holderTickets = safe(async (req, res) => {
  const event = await owner(req),
    typeId = typeKey(req.query.ticketTypeId),
    holderId = oid(req.query.holderId);
  const { page, limit } = paging(req.query);
  const query = {
    eventCenter: event._id,
    bookingUnit: typeId,
    $or: [{ buyer: holderId }, { buyer: null, _id: holderId }],
  };
  const [tickets, total, type] = await Promise.all([
    Tickets.find(query)
      .select(
        "buyer ticketNumber status subtotalPrice transferHistory bookingUnit selectedDates refund",
      )
      .populate("buyer", "firstName surname email")
      .sort({ _id: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Tickets.countDocuments(query),
    Promise.resolve(bookingTypes.find(type => type._id === typeId)),
  ]);
  const refunds = await Refund.find({
    eventCenterId: event._id,
    ticketId: { $in: tickets.map((t) => t._id) },
  })
    .select("+bankDetails.accountNumber +bankDetails.bankCode")
    .populate("ticketId", "ticketName ticketNumber")
    .populate("buyer", "firstName surname email")
    .lean();
  res.json({
    data: {
      type,
      total,
      page,
      limit,
      refunds,
      tickets: tickets.map((t) => ({
        _id: t._id,
        buyer: t.buyer || { _id: holderId },
        ticketNumber: t.ticketNumber,
        status: t.status,
        ticketKind: t.subtotalPrice?.amount === 0 ? "FREE" : "PAID",
        selectedDates: t.selectedDates,
        providerRefundState: t.refund?.state,
        priceAmount: t.subtotalPrice?.amount,
        transferred: Boolean(t.transferHistory?.length),
        items: [{ ticketId: t.bookingUnit, name: type.name, quantity: 1 }],
      })),
    },
  });
});
module.exports = { summary, holders, holderTickets };
