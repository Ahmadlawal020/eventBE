const mongoose = require("mongoose");
const User = require("../../models/client/user.schema");
const Event = require("../../models/client/event.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const EventBooking = require("../../models/client/eventBooking.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const { recordAdminAction } = require("../../services/management/adminAudit.service");

const escapeRegex = (value = "") =>
  String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const ALLOWED_PAYMENT_STATUSES = [
  "PENDING",
  "COMPLETED",
  "FAILED",
  "REFUNDED",
  "FAILED_REFUND",
];
const ALLOWED_CUSTOMER_METHODS = ["CASH", "POS", "TRANSFER", "OTHER"];
const ALLOWED_MERCHANT_STATUSES = ["ACTIVE", "SUSPENDED"];
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const CSV_EXPORT_LIMIT = 5000;

function serializeMerchantAccount(user) {
  if (!user) return null;
  const fullName = `${user.firstName || ""} ${user.surname || ""}`.trim();
  return {
    id: String(user._id),
    firstName: user.firstName || "",
    surname: user.surname || "",
    fullName: fullName || user.email || "Merchant",
    email: user.email || "",
    phoneNumber: user.phoneNumber || "",
    profilePicture: user.profilePicture || null,
    isActive: user.isActive !== false,
    isIdentityVerified: Boolean(user.isIdentityVerified),
    isEmailVerified: Boolean(user.isEmailVerified),
    merchantProfile: {
      businessName: user.merchantProfile?.businessName || "",
      outletAddress: user.merchantProfile?.outletAddress || "",
      merchantCode: user.merchantProfile?.merchantCode || "",
      status: user.merchantProfile?.status || "ACTIVE",
      activatedAt: user.merchantProfile?.activatedAt || user.createdAt || null,
    },
    createdAt: user.createdAt || null,
  };
}

function mapAdminMerchantRef(issuedBy) {
  if (issuedBy && typeof issuedBy === "object") {
    return {
      id: String(issuedBy._id),
      name:
        issuedBy.merchantProfile?.businessName ||
        `${issuedBy.firstName || ""} ${issuedBy.surname || ""}`.trim() ||
        issuedBy.email ||
        "Merchant",
      merchantCode: issuedBy.merchantProfile?.merchantCode || "",
      email: issuedBy.email || "",
      status: issuedBy.merchantProfile?.status || "ACTIVE",
    };
  }
  if (issuedBy) {
    return {
      id: String(issuedBy),
      name: "Merchant",
      merchantCode: "",
      email: "",
      status: "ACTIVE",
    };
  }
  return null;
}

function mapAdminEventSale(b) {
  const ticketCount = (b.items || []).reduce(
    (sum, item) => sum + Number(item.quantity || 0),
    0,
  );
  return {
    id: String(b._id),
    kind: "event",
    title: b.eventId?.title || "Event Ticket Sale",
    listingId: b.eventId?._id ? String(b.eventId._id) : b.eventId ? String(b.eventId) : null,
    location: b.eventId?.location?.city || b.eventId?.location?.addressString || "",
    merchant: mapAdminMerchantRef(b.issuedBy),
    guestDetails: {
      fullName: b.guestDetails?.fullName || "",
      email: b.guestDetails?.email || "",
      phoneNumber: b.guestDetails?.phoneNumber || "",
    },
    walkInBuyer: Boolean(b.walkInBuyer),
    recipientLinked: Boolean(b.recipientUser),
    ticketCount,
    items: (b.items || []).map((i) => ({ name: i.name, quantity: i.quantity })),
    selectedDates: [],
    bookingUnit: null,
    duration: null,
    bookingMode: null,
    totalAmountMinor: Math.round(Number(b.totalAmount || 0)),
    platformFeeMinor: Math.round(Number(b.platformFeeAmount || 0)),
    currency: String(b.currency || "NGN").toUpperCase(),
    paymentStatus: b.paymentStatus || "PENDING",
    paymentMethod: b.paymentMethod || "",
    customerPaymentMethod: b.customerPaymentMethod || null,
    settlementModel: b.settlementModel || null,
    paymentReference: b.paymentReference || "",
    ticketNumber: null,
    status: b.status || "ACTIVE",
    createdAt: b.createdAt,
  };
}

function mapAdminVenueSale(b) {
  return {
    id: String(b._id),
    kind: "venue",
    title:
      b.venueSnapshot?.venueName ||
      b.eventCenter?.venueName ||
      "Venue Booking",
    listingId: b.eventCenter?._id
      ? String(b.eventCenter._id)
      : b.eventCenter
        ? String(b.eventCenter)
        : null,
    location:
      b.venueSnapshot?.location?.city ||
      b.venueSnapshot?.location?.addressString ||
      b.eventCenter?.location?.city ||
      "",
    merchant: mapAdminMerchantRef(b.issuedBy),
    guestDetails: {
      fullName: b.guestDetails?.fullName || "",
      email: b.guestDetails?.email || "",
      phoneNumber: b.guestDetails?.phoneNumber || "",
    },
    walkInBuyer: !b.recipientUser,
    recipientLinked: Boolean(b.recipientUser),
    ticketCount: null,
    items: [],
    selectedDates: b.selectedDates || [],
    bookingUnit: b.bookingUnit || null,
    duration: b.duration || null,
    bookingMode: b.bookingMode || null,
    totalAmountMinor: Math.round(Number(b.totalPrice?.amount || 0) * 100),
    platformFeeMinor: Math.round(Number(b.platformFeeAmount || 0) * 100),
    currency: String(b.totalPrice?.currency || "NGN").toUpperCase(),
    paymentStatus: b.paymentStatus || "PENDING",
    paymentMethod: b.paymentMethod || "",
    customerPaymentMethod: b.customerPaymentMethod || null,
    settlementModel: b.settlementModel || null,
    paymentReference: b.paymentReference || "",
    ticketNumber: b.ticketNumber || null,
    status: b.status || "PENDING",
    createdAt: b.createdAt,
  };
}

function buildDateFilter(from, to) {
  const range = {};
  if (typeof from === "string" && from.trim()) {
    const raw = from.trim();
    const d = DATE_ONLY_RE.test(raw) ? new Date(`${raw}T00:00:00.000Z`) : new Date(raw);
    if (!Number.isNaN(d.getTime())) range.$gte = d;
  } else if (from instanceof Date && !Number.isNaN(from.getTime())) {
    range.$gte = from;
  }
  if (typeof to === "string" && to.trim()) {
    const raw = to.trim();
    const d = DATE_ONLY_RE.test(raw) ? new Date(`${raw}T23:59:59.999Z`) : new Date(raw);
    if (!Number.isNaN(d.getTime())) range.$lte = d;
  } else if (to instanceof Date && !Number.isNaN(to.getTime())) {
    range.$lte = to;
  }
  return Object.keys(range).length ? range : null;
}

function buildVolumeByCurrency(eventAgg = [], venueAgg = []) {
  const map = new Map();
  const add = (currency, volumeMinor) => {
    const key = String(currency || "NGN").toUpperCase();
    map.set(key, (map.get(key) || 0) + volumeMinor);
  };
  for (const row of eventAgg) {
    if (row._id?.status && row._id.status !== "COMPLETED") continue;
    const currency = typeof row._id === "object" ? row._id?.currency : row.currency;
    add(currency || "NGN", Math.round(Number(row.volumeMinor || 0)));
  }
  for (const row of venueAgg) {
    if (row._id?.status && row._id.status !== "COMPLETED") continue;
    const currency = typeof row._id === "object" ? row._id?.currency : row.currency;
    add(currency || "NGN", Math.round(Number(row.volumeMajor || 0) * 100));
  }
  return [...map.entries()]
    .map(([currency, volumeMinor]) => ({ currency, volumeMinor }))
    .sort((a, b) => b.volumeMinor - a.volumeMinor);
}

function neutralizeCsvCell(value) {
  let str = String(value ?? "");
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

async function buildMerchantSalesFilters(query = {}) {
  const {
    type = "all",
    status = "all",
    paymentMethod = "all",
    merchantId,
    from,
    to,
    search,
  } = query;

  if (!["all", "event", "venue"].includes(type)) {
    return { error: { status: 400, message: "Invalid type filter. Use 'all', 'event', or 'venue'." } };
  }

  const baseFilter = { saleChannel: "MERCHANT" };

  if (merchantId) {
    if (!mongoose.isValidObjectId(merchantId)) {
      return { error: { status: 400, message: "Invalid merchant ID." } };
    }
    baseFilter.issuedBy = new mongoose.Types.ObjectId(merchantId);
  }

  if (status && status !== "all") {
    const upperStatus = String(status).toUpperCase();
    if (!ALLOWED_PAYMENT_STATUSES.includes(upperStatus)) {
      return { error: { status: 400, message: "Invalid payment status filter." } };
    }
    baseFilter.paymentStatus = upperStatus;
  }

  if (paymentMethod && paymentMethod !== "all") {
    const upperMethod = String(paymentMethod).toUpperCase();
    if (!ALLOWED_CUSTOMER_METHODS.includes(upperMethod)) {
      return { error: { status: 400, message: "Invalid payment method filter." } };
    }
    baseFilter.customerPaymentMethod = upperMethod;
  }

  const dateRange = buildDateFilter(from, to);
  if (dateRange) {
    baseFilter.createdAt = dateRange;
  }

  const includeEvents = type === "all" || type === "event";
  const includeVenues = type === "all" || type === "venue";

  let searchRegex = null;
  let matchingMerchantIds = [];
  let matchingEventIds = [];
  let matchingVenueIds = [];

  if (typeof search === "string" && search.trim()) {
    searchRegex = new RegExp(escapeRegex(search.trim()), "i");
    const [matchedMerchants, matchedEvents, matchedVenues] = await Promise.all([
      !merchantId
        ? User.find({
            roles: "merchant",
            $or: [
              { firstName: searchRegex },
              { surname: searchRegex },
              { email: searchRegex },
              { "merchantProfile.businessName": searchRegex },
              { "merchantProfile.merchantCode": searchRegex },
            ],
          })
            .select("_id")
            .limit(200)
            .lean()
        : Promise.resolve([]),
      includeEvents
        ? Event.find({ title: searchRegex }).select("_id").limit(200).lean()
        : Promise.resolve([]),
      includeVenues
        ? EventCenter.find({ venueName: searchRegex }).select("_id").limit(200).lean()
        : Promise.resolve([]),
    ]);
    matchingMerchantIds = (matchedMerchants || []).map((m) => m._id);
    matchingEventIds = (matchedEvents || []).map((e) => e._id);
    matchingVenueIds = (matchedVenues || []).map((v) => v._id);
  }

  const eventFilter = searchRegex
    ? {
        ...baseFilter,
        $or: [
          { paymentReference: searchRegex },
          { "guestDetails.fullName": searchRegex },
          { "guestDetails.email": searchRegex },
          { "guestDetails.phoneNumber": searchRegex },
          ...(matchingMerchantIds.length
            ? [{ issuedBy: { $in: matchingMerchantIds } }]
            : []),
          ...(matchingEventIds.length
            ? [{ eventId: { $in: matchingEventIds } }]
            : []),
        ],
      }
    : baseFilter;

  const venueFilter = searchRegex
    ? {
        ...baseFilter,
        $or: [
          { paymentReference: searchRegex },
          { ticketNumber: searchRegex },
          { "guestDetails.fullName": searchRegex },
          { "guestDetails.email": searchRegex },
          { "guestDetails.phoneNumber": searchRegex },
          ...(matchingMerchantIds.length
            ? [{ issuedBy: { $in: matchingMerchantIds } }]
            : []),
          ...(matchingVenueIds.length
            ? [{ eventCenter: { $in: matchingVenueIds } }]
            : []),
        ],
      }
    : baseFilter;

  return { includeEvents, includeVenues, eventFilter, venueFilter };
}

/**
 * GET /api/admin/merchants/overview
 */
const getMerchantOverview = async (req, res) => {
  try {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const [
      totalMerchants,
      activeMerchants,
      suspendedMerchants,
      kycVerifiedMerchants,
      newMerchants30d,
      eventAgg,
      venueAgg,
      eventMethodAgg,
      venueMethodAgg,
      eventTopMerchants,
      venueTopMerchants,
      recentEvents,
      recentVenues,
    ] = await Promise.all([
      User.countDocuments({ roles: "merchant" }),
      User.countDocuments({
        roles: "merchant",
        "merchantProfile.status": { $ne: "SUSPENDED" },
      }),
      User.countDocuments({
        roles: "merchant",
        "merchantProfile.status": "SUSPENDED",
      }),
      User.countDocuments({ roles: "merchant", isIdentityVerified: true }),
      User.countDocuments({
        roles: "merchant",
        $or: [
          { "merchantProfile.activatedAt": { $gte: thirtyDaysAgo } },
          { createdAt: { $gte: thirtyDaysAgo } },
        ],
      }),
      EventBooking.aggregate([
        { $match: { saleChannel: "MERCHANT" } },
        {
          $group: {
            _id: "$paymentStatus",
            count: { $sum: 1 },
            volumeMinor: { $sum: { $ifNull: ["$totalAmount", 0] } },
            tickets: {
              $sum: {
                $reduce: {
                  input: { $ifNull: ["$items", []] },
                  initialValue: 0,
                  in: { $add: ["$$value", { $ifNull: ["$$this.quantity", 0] }] },
                },
              },
            },
          },
        },
      ]),
      EventCenterBooking.aggregate([
        { $match: { saleChannel: "MERCHANT" } },
        {
          $group: {
            _id: "$paymentStatus",
            count: { $sum: 1 },
            volumeMajor: { $sum: { $ifNull: ["$totalPrice.amount", 0] } },
          },
        },
      ]),
      EventBooking.aggregate([
        { $match: { saleChannel: "MERCHANT", paymentStatus: "COMPLETED" } },
        {
          $group: {
            _id: { $ifNull: ["$customerPaymentMethod", "UNSPECIFIED"] },
            count: { $sum: 1 },
            volumeMinor: { $sum: { $ifNull: ["$totalAmount", 0] } },
          },
        },
      ]),
      EventCenterBooking.aggregate([
        { $match: { saleChannel: "MERCHANT", paymentStatus: "COMPLETED" } },
        {
          $group: {
            _id: { $ifNull: ["$customerPaymentMethod", "UNSPECIFIED"] },
            count: { $sum: 1 },
            volumeMajor: { $sum: { $ifNull: ["$totalPrice.amount", 0] } },
          },
        },
      ]),
      EventBooking.aggregate([
        {
          $match: {
            saleChannel: "MERCHANT",
            paymentStatus: "COMPLETED",
            issuedBy: { $ne: null },
          },
        },
        {
          $group: {
            _id: "$issuedBy",
            eventCount: { $sum: 1 },
            eventVolumeMinor: { $sum: { $ifNull: ["$totalAmount", 0] } },
            lastSaleAt: { $max: "$createdAt" },
          },
        },
      ]),
      EventCenterBooking.aggregate([
        {
          $match: {
            saleChannel: "MERCHANT",
            paymentStatus: "COMPLETED",
            issuedBy: { $ne: null },
          },
        },
        {
          $group: {
            _id: "$issuedBy",
            venueCount: { $sum: 1 },
            venueVolumeMajor: { $sum: { $ifNull: ["$totalPrice.amount", 0] } },
            lastSaleAt: { $max: "$createdAt" },
          },
        },
      ]),
      EventBooking.find({ saleChannel: "MERCHANT" })
        .populate("eventId", "title location")
        .populate(
          "issuedBy",
          "firstName surname email merchantProfile.businessName merchantProfile.merchantCode merchantProfile.status",
        )
        .sort({ createdAt: -1 })
        .limit(15)
        .lean(),
      EventCenterBooking.find({ saleChannel: "MERCHANT" })
        .populate("eventCenter", "venueName location")
        .populate(
          "issuedBy",
          "firstName surname email merchantProfile.businessName merchantProfile.merchantCode merchantProfile.status",
        )
        .sort({ createdAt: -1 })
        .limit(15)
        .lean(),
    ]);

    const [eventCurrencyAgg, venueCurrencyAgg] = await Promise.all([
      EventBooking.aggregate([
        { $match: { saleChannel: "MERCHANT", paymentStatus: "COMPLETED" } },
        {
          $group: {
            _id: { currency: { $ifNull: ["$currency", "NGN"] }, status: "COMPLETED" },
            volumeMinor: { $sum: { $ifNull: ["$totalAmount", 0] } },
          },
        },
      ]).catch(() => []),
      EventCenterBooking.aggregate([
        { $match: { saleChannel: "MERCHANT", paymentStatus: "COMPLETED" } },
        {
          $group: {
            _id: { currency: { $ifNull: ["$totalPrice.currency", "NGN"] }, status: "COMPLETED" },
            volumeMajor: { $sum: { $ifNull: ["$totalPrice.amount", 0] } },
          },
        },
      ]).catch(() => []),
    ]);

    const statusTotals = {
      totalSales: 0,
      completedSales: 0,
      pendingSales: 0,
      failedSales: 0,
      refundedSales: 0,
      completedVolumeMinor: 0,
      eventSalesCount: 0,
      venueSalesCount: 0,
      ticketsSold: 0,
      volumeByCurrency: [],
    };

    for (const row of eventAgg) {
      const c = Number(row.count || 0);
      statusTotals.totalSales += c;
      if (row._id === "COMPLETED") {
        statusTotals.completedSales += c;
        statusTotals.eventSalesCount += c;
        statusTotals.completedVolumeMinor += Math.round(Number(row.volumeMinor || 0));
        statusTotals.ticketsSold += Number(row.tickets || 0);
      } else if (row._id === "PENDING") {
        statusTotals.pendingSales += c;
      } else if (row._id === "FAILED" || row._id === "FAILED_REFUND") {
        statusTotals.failedSales += c;
      } else if (row._id === "REFUNDED") {
        statusTotals.refundedSales += c;
      }
    }

    for (const row of venueAgg) {
      const c = Number(row.count || 0);
      statusTotals.totalSales += c;
      if (row._id === "COMPLETED") {
        statusTotals.completedSales += c;
        statusTotals.venueSalesCount += c;
        statusTotals.completedVolumeMinor += Math.round(Number(row.volumeMajor || 0) * 100);
      } else if (row._id === "PENDING") {
        statusTotals.pendingSales += c;
      } else if (row._id === "FAILED" || row._id === "FAILED_REFUND") {
        statusTotals.failedSales += c;
      } else if (row._id === "REFUNDED") {
        statusTotals.refundedSales += c;
      }
    }

    const currencyFromAgg = buildVolumeByCurrency(
      eventCurrencyAgg.filter((r) => typeof r._id === "object" && r._id?.currency),
      venueCurrencyAgg.filter((r) => typeof r._id === "object" && r._id?.currency),
    );
    statusTotals.volumeByCurrency = currencyFromAgg.length
      ? currencyFromAgg
      : statusTotals.completedVolumeMinor > 0
        ? [{ currency: "NGN", volumeMinor: statusTotals.completedVolumeMinor }]
        : [];

    const methodMap = new Map();
    const bumpMethod = (method, count, volumeMinor) => {
      const key = method || "UNSPECIFIED";
      const prev = methodMap.get(key) || { method: key, count: 0, volumeMinor: 0 };
      prev.count += count;
      prev.volumeMinor += volumeMinor;
      methodMap.set(key, prev);
    };
    for (const row of eventMethodAgg) {
      bumpMethod(row._id, Number(row.count || 0), Math.round(Number(row.volumeMinor || 0)));
    }
    for (const row of venueMethodAgg) {
      bumpMethod(row._id, Number(row.count || 0), Math.round(Number(row.volumeMajor || 0) * 100));
    }
    const paymentMethodBreakdown = [...methodMap.values()].sort(
      (a, b) => b.volumeMinor - a.volumeMinor,
    );

    const leaderboardMap = new Map();
    for (const row of eventTopMerchants) {
      const id = String(row._id);
      leaderboardMap.set(id, {
        merchantId: id,
        eventSalesCount: Number(row.eventCount || 0),
        venueSalesCount: 0,
        completedSalesCount: Number(row.eventCount || 0),
        completedVolumeMinor: Math.round(Number(row.eventVolumeMinor || 0)),
        lastSaleAt: row.lastSaleAt || null,
      });
    }
    for (const row of venueTopMerchants) {
      const id = String(row._id);
      const prev = leaderboardMap.get(id) || {
        merchantId: id,
        eventSalesCount: 0,
        venueSalesCount: 0,
        completedSalesCount: 0,
        completedVolumeMinor: 0,
        lastSaleAt: null,
      };
      const vCount = Number(row.venueCount || 0);
      const vVol = Math.round(Number(row.venueVolumeMajor || 0) * 100);
      prev.venueSalesCount += vCount;
      prev.completedSalesCount += vCount;
      prev.completedVolumeMinor += vVol;
      if (
        row.lastSaleAt &&
        (!prev.lastSaleAt || new Date(row.lastSaleAt) > new Date(prev.lastSaleAt))
      ) {
        prev.lastSaleAt = row.lastSaleAt;
      }
      leaderboardMap.set(id, prev);
    }

    const topRaw = [...leaderboardMap.values()]
      .sort((a, b) => b.completedVolumeMinor - a.completedVolumeMinor)
      .slice(0, 10);

    const topMerchantIds = topRaw
      .map((r) => r.merchantId)
      .filter((id) => mongoose.isValidObjectId(id));
    const topMerchantUsers = topMerchantIds.length
      ? await User.find({ _id: { $in: topMerchantIds } })
          .select("firstName surname email isIdentityVerified merchantProfile")
          .lean()
      : [];
    const userById = new Map(topMerchantUsers.map((u) => [String(u._id), u]));

    const topMerchants = topRaw.map((row) => {
      const u = userById.get(row.merchantId);
      return {
        ...row,
        businessName: u?.merchantProfile?.businessName || "",
        merchantCode: u?.merchantProfile?.merchantCode || "",
        fullName:
          `${u?.firstName || ""} ${u?.surname || ""}`.trim() ||
          u?.email ||
          "Merchant",
        email: u?.email || "",
        status: u?.merchantProfile?.status || "ACTIVE",
        isIdentityVerified: Boolean(u?.isIdentityVerified),
      };
    });

    const recentActivity = [
      ...recentEvents.map(mapAdminEventSale),
      ...recentVenues.map(mapAdminVenueSale),
    ]
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, 15);

    return res.status(200).json({
      success: true,
      data: {
        merchants: {
          total: totalMerchants,
          active: activeMerchants,
          suspended: suspendedMerchants,
          kycVerified: kycVerifiedMerchants,
          newLast30Days: newMerchants30d,
        },
        sales: statusTotals,
        paymentMethodBreakdown,
        topMerchants,
        recentActivity,
      },
    });
  } catch (error) {
    console.error("[ADMIN MERCHANTS OVERVIEW]", error);
    return res.status(500).json({
      success: false,
      message: "Could not load merchant overview.",
    });
  }
};

/**
 * GET /api/admin/merchants
 */
const listMerchants = async (req, res) => {
  try {
    const { status = "all", kyc = "all", search, page = 1, limit = 20 } = req.query;
    const pageNumber = Math.max(1, Number.parseInt(page, 10) || 1);
    const limitNumber = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 20));
    const skip = (pageNumber - 1) * limitNumber;

    const filter = { roles: "merchant" };
    if (status && status !== "all") {
      const upper = String(status).toUpperCase();
      if (!ALLOWED_MERCHANT_STATUSES.includes(upper)) {
        return res.status(400).json({ success: false, message: "Invalid merchant status filter." });
      }
      if (upper === "SUSPENDED") {
        filter["merchantProfile.status"] = "SUSPENDED";
      } else {
        filter["merchantProfile.status"] = { $ne: "SUSPENDED" };
      }
    }

    if (kyc === "verified") filter.isIdentityVerified = true;
    else if (kyc === "unverified") filter.isIdentityVerified = { $ne: true };

    if (typeof search === "string" && search.trim()) {
      const rx = new RegExp(escapeRegex(search.trim()), "i");
      filter.$or = [
        { firstName: rx },
        { surname: rx },
        { email: rx },
        { phoneNumber: rx },
        { "merchantProfile.businessName": rx },
        { "merchantProfile.merchantCode": rx },
        { "merchantProfile.outletAddress": rx },
      ];
    }

    const [users, total] = await Promise.all([
      User.find(filter)
        .select(
          "firstName surname email phoneNumber profilePicture isActive isIdentityVerified isEmailVerified merchantProfile createdAt",
        )
        .sort({ "merchantProfile.activatedAt": -1, createdAt: -1 })
        .skip(skip)
        .limit(limitNumber)
        .lean(),
      User.countDocuments(filter),
    ]);

    const merchantIds = users.map((u) => u._id);
    const [eventStats, venueStats] = merchantIds.length
      ? await Promise.all([
          EventBooking.aggregate([
            { $match: { saleChannel: "MERCHANT", issuedBy: { $in: merchantIds } } },
            {
              $group: {
                _id: "$issuedBy",
                totalCount: { $sum: 1 },
                completedCount: {
                  $sum: { $cond: [{ $eq: ["$paymentStatus", "COMPLETED"] }, 1, 0] },
                },
                completedVolumeMinor: {
                  $sum: {
                    $cond: [
                      { $eq: ["$paymentStatus", "COMPLETED"] },
                      { $ifNull: ["$totalAmount", 0] },
                      0,
                    ],
                  },
                },
                lastSaleAt: { $max: "$createdAt" },
              },
            },
          ]),
          EventCenterBooking.aggregate([
            { $match: { saleChannel: "MERCHANT", issuedBy: { $in: merchantIds } } },
            {
              $group: {
                _id: "$issuedBy",
                totalCount: { $sum: 1 },
                completedCount: {
                  $sum: { $cond: [{ $eq: ["$paymentStatus", "COMPLETED"] }, 1, 0] },
                },
                completedVolumeMajor: {
                  $sum: {
                    $cond: [
                      { $eq: ["$paymentStatus", "COMPLETED"] },
                      { $ifNull: ["$totalPrice.amount", 0] },
                      0,
                    ],
                  },
                },
                lastSaleAt: { $max: "$createdAt" },
              },
            },
          ]),
        ])
      : [[], []];

    const eventByMerchant = new Map(eventStats.map((s) => [String(s._id), s]));
    const venueByMerchant = new Map(venueStats.map((s) => [String(s._id), s]));

    const items = users.map((u) => {
      const id = String(u._id);
      const ev = eventByMerchant.get(id);
      const vn = venueByMerchant.get(id);
      const eventCompleted = Number(ev?.completedCount || 0);
      const venueCompleted = Number(vn?.completedCount || 0);
      const lastDates = [ev?.lastSaleAt, vn?.lastSaleAt]
        .filter(Boolean)
        .map((d) => new Date(d).getTime());
      return {
        ...serializeMerchantAccount(u),
        metrics: {
          totalSalesCount: Number(ev?.totalCount || 0) + Number(vn?.totalCount || 0),
          completedSalesCount: eventCompleted + venueCompleted,
          eventSalesCount: eventCompleted,
          venueSalesCount: venueCompleted,
          completedVolumeMinor:
            Math.round(Number(ev?.completedVolumeMinor || 0)) +
            Math.round(Number(vn?.completedVolumeMajor || 0) * 100),
          lastSaleAt: lastDates.length ? new Date(Math.max(...lastDates)).toISOString() : null,
        },
      };
    });

    return res.status(200).json({
      success: true,
      data: {
        items,
        pagination: {
          total,
          page: pageNumber,
          limit: limitNumber,
          pages: Math.max(1, Math.ceil(total / limitNumber)),
        },
      },
    });
  } catch (error) {
    console.error("[ADMIN LIST MERCHANTS]", error);
    return res.status(500).json({
      success: false,
      message: "Could not load merchants.",
    });
  }
};

/**
 * GET /api/admin/merchants/:id
 */
const getMerchantDetail = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid merchant ID." });
    }

    const user = await User.findOne({ _id: id, roles: "merchant" })
      .select(
        "firstName surname email phoneNumber profilePicture isActive isIdentityVerified isEmailVerified merchantProfile createdAt",
      )
      .lean();
    if (!user) {
      return res.status(404).json({ success: false, message: "Merchant not found." });
    }

    const merchantObjectId = new mongoose.Types.ObjectId(id);

    const [
      eventAgg,
      venueAgg,
      eventMethodAgg,
      venueMethodAgg,
      eventCurrencyAgg,
      venueCurrencyAgg,
      recentEvents,
      recentVenues,
    ] = await Promise.all([
      EventBooking.aggregate([
        { $match: { saleChannel: "MERCHANT", issuedBy: merchantObjectId } },
        {
          $group: {
            _id: "$paymentStatus",
            count: { $sum: 1 },
            volumeMinor: { $sum: { $ifNull: ["$totalAmount", 0] } },
            tickets: {
              $sum: {
                $reduce: {
                  input: { $ifNull: ["$items", []] },
                  initialValue: 0,
                  in: { $add: ["$$value", { $ifNull: ["$$this.quantity", 0] }] },
                },
              },
            },
          },
        },
      ]),
      EventCenterBooking.aggregate([
        { $match: { saleChannel: "MERCHANT", issuedBy: merchantObjectId } },
        {
          $group: {
            _id: "$paymentStatus",
            count: { $sum: 1 },
            volumeMajor: { $sum: { $ifNull: ["$totalPrice.amount", 0] } },
          },
        },
      ]),
      EventBooking.aggregate([
        {
          $match: {
            saleChannel: "MERCHANT",
            issuedBy: merchantObjectId,
            paymentStatus: "COMPLETED",
          },
        },
        {
          $group: {
            _id: { $ifNull: ["$customerPaymentMethod", "UNSPECIFIED"] },
            count: { $sum: 1 },
            volumeMinor: { $sum: { $ifNull: ["$totalAmount", 0] } },
          },
        },
      ]),
      EventCenterBooking.aggregate([
        {
          $match: {
            saleChannel: "MERCHANT",
            issuedBy: merchantObjectId,
            paymentStatus: "COMPLETED",
          },
        },
        {
          $group: {
            _id: { $ifNull: ["$customerPaymentMethod", "UNSPECIFIED"] },
            count: { $sum: 1 },
            volumeMajor: { $sum: { $ifNull: ["$totalPrice.amount", 0] } },
          },
        },
      ]),
      EventBooking.aggregate([
        {
          $match: {
            saleChannel: "MERCHANT",
            issuedBy: merchantObjectId,
            paymentStatus: "COMPLETED",
          },
        },
        {
          $group: {
            _id: { currency: { $ifNull: ["$currency", "NGN"] }, status: "COMPLETED" },
            volumeMinor: { $sum: { $ifNull: ["$totalAmount", 0] } },
          },
        },
      ]).catch(() => []),
      EventCenterBooking.aggregate([
        {
          $match: {
            saleChannel: "MERCHANT",
            issuedBy: merchantObjectId,
            paymentStatus: "COMPLETED",
          },
        },
        {
          $group: {
            _id: { currency: { $ifNull: ["$totalPrice.currency", "NGN"] }, status: "COMPLETED" },
            volumeMajor: { $sum: { $ifNull: ["$totalPrice.amount", 0] } },
          },
        },
      ]).catch(() => []),
      EventBooking.find({ saleChannel: "MERCHANT", issuedBy: merchantObjectId })
        .populate("eventId", "title location")
        .populate(
          "issuedBy",
          "firstName surname email merchantProfile.businessName merchantProfile.merchantCode merchantProfile.status",
        )
        .sort({ createdAt: -1 })
        .limit(25)
        .lean(),
      EventCenterBooking.find({ saleChannel: "MERCHANT", issuedBy: merchantObjectId })
        .populate("eventCenter", "venueName location")
        .populate(
          "issuedBy",
          "firstName surname email merchantProfile.businessName merchantProfile.merchantCode merchantProfile.status",
        )
        .sort({ createdAt: -1 })
        .limit(25)
        .lean(),
    ]);

    const summary = {
      totalSales: 0,
      completedSales: 0,
      pendingSales: 0,
      failedSales: 0,
      refundedSales: 0,
      completedVolumeMinor: 0,
      eventSalesCount: 0,
      venueSalesCount: 0,
      ticketsSold: 0,
      volumeByCurrency: [],
    };

    for (const r of eventAgg) {
      const c = Number(r.count || 0);
      summary.totalSales += c;
      if (r._id === "COMPLETED") {
        summary.completedSales += c;
        summary.eventSalesCount += c;
        summary.completedVolumeMinor += Math.round(Number(r.volumeMinor || 0));
        summary.ticketsSold += Number(r.tickets || 0);
      } else if (r._id === "PENDING") summary.pendingSales += c;
      else if (r._id === "FAILED" || r._id === "FAILED_REFUND") summary.failedSales += c;
      else if (r._id === "REFUNDED") summary.refundedSales += c;
    }

    for (const r of venueAgg) {
      const c = Number(r.count || 0);
      summary.totalSales += c;
      if (r._id === "COMPLETED") {
        summary.completedSales += c;
        summary.venueSalesCount += c;
        summary.completedVolumeMinor += Math.round(Number(r.volumeMajor || 0) * 100);
      } else if (r._id === "PENDING") summary.pendingSales += c;
      else if (r._id === "FAILED" || r._id === "FAILED_REFUND") summary.failedSales += c;
      else if (r._id === "REFUNDED") summary.refundedSales += c;
    }

    const detailCurrencies = buildVolumeByCurrency(
      eventCurrencyAgg.filter((r) => typeof r._id === "object" && r._id?.currency),
      venueCurrencyAgg.filter((r) => typeof r._id === "object" && r._id?.currency),
    );
    summary.volumeByCurrency = detailCurrencies.length
      ? detailCurrencies
      : summary.completedVolumeMinor > 0
        ? [{ currency: "NGN", volumeMinor: summary.completedVolumeMinor }]
        : [];

    const methodMap = new Map();
    const bump = (m, c, v) => {
      const k = m || "UNSPECIFIED";
      const prev = methodMap.get(k) || { method: k, count: 0, volumeMinor: 0 };
      prev.count += c;
      prev.volumeMinor += v;
      methodMap.set(k, prev);
    };
    for (const r of eventMethodAgg) bump(r._id, Number(r.count || 0), Math.round(Number(r.volumeMinor || 0)));
    for (const r of venueMethodAgg) bump(r._id, Number(r.count || 0), Math.round(Number(r.volumeMajor || 0) * 100));

    const recentSales = [
      ...recentEvents.map(mapAdminEventSale),
      ...recentVenues.map(mapAdminVenueSale),
    ]
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, 25);

    return res.status(200).json({
      success: true,
      data: {
        merchant: serializeMerchantAccount(user),
        summary,
        paymentMethodBreakdown: [...methodMap.values()].sort(
          (a, b) => b.volumeMinor - a.volumeMinor,
        ),
        recentSales,
      },
    });
  } catch (error) {
    console.error("[ADMIN GET MERCHANT DETAIL]", error);
    return res.status(500).json({
      success: false,
      message: "Could not load merchant details.",
    });
  }
};

/**
 * PATCH /api/admin/merchants/:id/status
 * Suspends/reactivates the merchant profile only; preserves the user's regular Munasaba session.
 */
const updateMerchantStatus = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid merchant ID." });
    }

    const nextStatus = String(req.body?.status || "").toUpperCase();
    const reason =
      typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 500) : "";

    if (!ALLOWED_MERCHANT_STATUSES.includes(nextStatus)) {
      return res.status(400).json({
        success: false,
        message: "Status must be 'ACTIVE' or 'SUSPENDED'.",
      });
    }

    const user = await User.findOne({ _id: id, roles: "merchant" });
    if (!user) {
      return res.status(404).json({ success: false, message: "Merchant not found." });
    }

    const previousStatus = user.merchantProfile?.status || "ACTIVE";
    if (previousStatus === nextStatus) {
      return res.status(200).json({
        success: true,
        message: `Merchant is already ${nextStatus.toLowerCase()}.`,
        data: serializeMerchantAccount(user),
      });
    }

    user.merchantProfile = {
      ...(user.merchantProfile?.toObject?.() || user.merchantProfile || {}),
      status: nextStatus,
    };
    if (nextStatus === "SUSPENDED") {
      // Clear only the isolated merchant refresh token. requireMerchant and
      // handleMerchantRefreshToken already block SUSPENDED merchants immediately,
      // so the user's regular Munasaba buyer/organiser session stays intact.
      user.merchantRefreshToken = null;
    }
    await user.save();

    await recordAdminAction({
      req,
      action:
        nextStatus === "SUSPENDED"
          ? "MERCHANT_SUSPENDED"
          : "MERCHANT_REACTIVATED",
      targetType: "User",
      targetId: user._id,
      previousValue: { merchantStatus: previousStatus },
      newValue: { merchantStatus: nextStatus },
      metadata: {
        merchantCode: user.merchantProfile?.merchantCode || "",
        businessName: user.merchantProfile?.businessName || "",
        reason,
      },
    });

    return res.status(200).json({
      success: true,
      message:
        nextStatus === "SUSPENDED"
          ? "Merchant suspended and merchant refresh token revoked."
          : "Merchant account reactivated.",
      data: serializeMerchantAccount(user),
    });
  } catch (error) {
    console.error("[ADMIN UPDATE MERCHANT STATUS]", error);
    return res.status(500).json({
      success: false,
      message: "Could not update merchant status.",
    });
  }
};

/**
 * PATCH /api/admin/merchants/:id/profile
 */
const updateMerchantProfile = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid merchant ID." });
    }

    const rawBusinessName = req.body?.businessName;
    const rawOutletAddress = req.body?.outletAddress;
    if (rawBusinessName === undefined && rawOutletAddress === undefined) {
      return res.status(400).json({
        success: false,
        message: "Provide businessName or outletAddress to update.",
      });
    }

    const user = await User.findOne({ _id: id, roles: "merchant" });
    if (!user) {
      return res.status(404).json({ success: false, message: "Merchant not found." });
    }

    const current = user.merchantProfile?.toObject?.() || user.merchantProfile || {};
    const previousValue = {
      businessName: current.businessName || "",
      outletAddress: current.outletAddress || "",
    };
    const nextBusinessName =
      typeof rawBusinessName === "string"
        ? rawBusinessName.trim().slice(0, 160)
        : current.businessName || "";
    const nextOutletAddress =
      typeof rawOutletAddress === "string"
        ? rawOutletAddress.trim().slice(0, 300)
        : current.outletAddress || "";

    user.merchantProfile = {
      ...current,
      businessName: nextBusinessName,
      outletAddress: nextOutletAddress,
    };
    await user.save();

    await recordAdminAction({
      req,
      action: "MERCHANT_PROFILE_UPDATED",
      targetType: "User",
      targetId: user._id,
      previousValue,
      newValue: {
        businessName: nextBusinessName,
        outletAddress: nextOutletAddress,
      },
      metadata: {
        merchantCode: user.merchantProfile?.merchantCode || "",
      },
    });

    return res.status(200).json({
      success: true,
      message: "Merchant outlet profile updated.",
      data: serializeMerchantAccount(user),
    });
  } catch (error) {
    console.error("[ADMIN UPDATE MERCHANT PROFILE]", error);
    return res.status(500).json({
      success: false,
      message: "Could not update merchant profile.",
    });
  }
};

/**
 * GET /api/admin/merchants/sales
 */
const listMerchantSales = async (req, res) => {
  try {
    const built = await buildMerchantSalesFilters(req.query);
    if (built.error) {
      return res.status(built.error.status).json({
        success: false,
        message: built.error.message,
      });
    }
    const { includeEvents, includeVenues, eventFilter, venueFilter } = built;

    const pageNumber = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limitNumber = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
    const skip = (pageNumber - 1) * limitNumber;
    const fetchWindow = skip + limitNumber;

    const [eventRows, eventTotal, venueRows, venueTotal, eventCompletedAgg, venueCompletedAgg] =
      await Promise.all([
        includeEvents
          ? EventBooking.find(eventFilter)
              .populate("eventId", "title location")
              .populate(
                "issuedBy",
                "firstName surname email merchantProfile.businessName merchantProfile.merchantCode merchantProfile.status",
              )
              .sort({ createdAt: -1 })
              .limit(fetchWindow)
              .lean()
          : Promise.resolve([]),
        includeEvents ? EventBooking.countDocuments(eventFilter) : Promise.resolve(0),
        includeVenues
          ? EventCenterBooking.find(venueFilter)
              .populate("eventCenter", "venueName location")
              .populate(
                "issuedBy",
                "firstName surname email merchantProfile.businessName merchantProfile.merchantCode merchantProfile.status",
              )
              .sort({ createdAt: -1 })
              .limit(fetchWindow)
              .lean()
          : Promise.resolve([]),
        includeVenues ? EventCenterBooking.countDocuments(venueFilter) : Promise.resolve(0),
        includeEvents
          ? EventBooking.aggregate([
              { $match: { ...eventFilter, paymentStatus: "COMPLETED" } },
              {
                $group: {
                  _id: { currency: { $ifNull: ["$currency", "NGN"] }, status: "COMPLETED" },
                  count: { $sum: 1 },
                  volumeMinor: { $sum: { $ifNull: ["$totalAmount", 0] } },
                },
              },
            ])
          : Promise.resolve([]),
        includeVenues
          ? EventCenterBooking.aggregate([
              { $match: { ...venueFilter, paymentStatus: "COMPLETED" } },
              {
                $group: {
                  _id: { currency: { $ifNull: ["$totalPrice.currency", "NGN"] }, status: "COMPLETED" },
                  count: { $sum: 1 },
                  volumeMajor: { $sum: { $ifNull: ["$totalPrice.amount", 0] } },
                },
              },
            ])
          : Promise.resolve([]),
      ]);

    const merged = [
      ...eventRows.map(mapAdminEventSale),
      ...venueRows.map(mapAdminVenueSale),
    ].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    const total = eventTotal + venueTotal;
    const items = merged.slice(skip, skip + limitNumber);

    const completedCount =
      eventCompletedAgg.reduce((sum, r) => sum + Number(r.count || 0), 0) +
      venueCompletedAgg.reduce((sum, r) => sum + Number(r.count || 0), 0);
    const completedVolumeMinor =
      eventCompletedAgg.reduce((sum, r) => sum + Math.round(Number(r.volumeMinor || 0)), 0) +
      venueCompletedAgg.reduce((sum, r) => sum + Math.round(Number(r.volumeMajor || 0) * 100), 0);

    const volumeByCurrency = buildVolumeByCurrency(
      eventCompletedAgg.filter((r) => typeof r._id === "object" && r._id?.currency),
      venueCompletedAgg.filter((r) => typeof r._id === "object" && r._id?.currency),
    );

    return res.status(200).json({
      success: true,
      data: {
        items,
        summary: {
          totalRecords: total,
          eventCount: eventTotal,
          venueCount: venueTotal,
          completedCount,
          completedVolumeMinor,
          volumeByCurrency: volumeByCurrency.length
            ? volumeByCurrency
            : completedVolumeMinor > 0
              ? [{ currency: "NGN", volumeMinor: completedVolumeMinor }]
              : [],
        },
        pagination: {
          total,
          page: pageNumber,
          limit: limitNumber,
          pages: Math.max(1, Math.ceil(total / limitNumber)),
        },
      },
    });
  } catch (error) {
    console.error("[ADMIN LIST MERCHANT SALES]", error);
    return res.status(500).json({
      success: false,
      message: "Could not load merchant sales.",
    });
  }
};

/**
 * GET /api/admin/merchants/sales/export.csv
 */
const exportMerchantSalesCsv = async (req, res) => {
  try {
    const built = await buildMerchantSalesFilters(req.query);
    if (built.error) {
      return res.status(built.error.status).json({
        success: false,
        message: built.error.message,
      });
    }
    const { includeEvents, includeVenues, eventFilter, venueFilter } = built;

    const [eventRows, venueRows] = await Promise.all([
      includeEvents
        ? EventBooking.find(eventFilter)
            .populate("eventId", "title location")
            .populate(
              "issuedBy",
              "firstName surname email merchantProfile.businessName merchantProfile.merchantCode merchantProfile.status",
            )
            .sort({ createdAt: -1 })
            .limit(CSV_EXPORT_LIMIT)
            .lean()
        : Promise.resolve([]),
      includeVenues
        ? EventCenterBooking.find(venueFilter)
            .populate("eventCenter", "venueName location")
            .populate(
              "issuedBy",
              "firstName surname email merchantProfile.businessName merchantProfile.merchantCode merchantProfile.status",
            )
            .sort({ createdAt: -1 })
            .limit(CSV_EXPORT_LIMIT)
            .lean()
        : Promise.resolve([]),
    ]);

    const merged = [
      ...eventRows.map(mapAdminEventSale),
      ...venueRows.map(mapAdminVenueSale),
    ]
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, CSV_EXPORT_LIMIT);

    const headers = [
      "Date",
      "Kind",
      "Merchant",
      "Merchant Code",
      "Listing",
      "Buyer Name",
      "Buyer Email",
      "Buyer Phone",
      "Customer Payment Method",
      "Settlement Model",
      "Payment Status",
      "Reference",
      "Currency",
      "Amount",
      "Platform Fee",
    ];
    const rows = merged.map((s) => [
      new Date(s.createdAt).toISOString(),
      s.kind,
      s.merchant?.name ?? "",
      s.merchant?.merchantCode ?? "",
      s.title,
      s.guestDetails.fullName || "Walk-in",
      s.guestDetails.email,
      s.guestDetails.phoneNumber,
      s.customerPaymentMethod ?? "",
      s.settlementModel ?? "",
      s.paymentStatus,
      s.paymentReference,
      s.currency,
      (Number(s.totalAmountMinor || 0) / 100).toFixed(2),
      (Number(s.platformFeeMinor || 0) / 100).toFixed(2),
    ]);
    const csv = [headers, ...rows]
      .map((row) => row.map(neutralizeCsvCell).join(","))
      .join("\n");

    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="munasaba-merchant-sales-${stamp}.csv"`,
    );
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).send(csv);
  } catch (error) {
    console.error("[ADMIN EXPORT MERCHANT SALES CSV]", error);
    return res.status(500).json({
      success: false,
      message: "Could not export merchant sales.",
    });
  }
};

module.exports = {
  getMerchantOverview,
  listMerchants,
  getMerchantDetail,
  updateMerchantStatus,
  updateMerchantProfile,
  listMerchantSales,
  exportMerchantSalesCsv,
};
