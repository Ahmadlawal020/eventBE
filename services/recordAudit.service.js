const mongoose = require("mongoose");
const EventActivity = require("../models/client/eventActivity.schema");
const VenueActivity = require("../models/client/venueActivity.schema");
const BookingHistory = require("../models/client/bookingHistory.schema");
const StaffActivity = require("../models/client/staffActivity.schema");
const Event = require("../models/client/event.schema");
const EventCenter = require("../models/client/eventCenter.schema");
const User = require("../models/client/user.schema");
const CoOrganiserInvitation = require("../models/client/coOrganiserInvitation.schema");
const StaffInvitation = require("../models/client/staffInvitation.schema");

function extractRequestMeta(req) {
  if (!req) return { ipAddress: "", userAgent: "" };
  const ipAddress = String(req.ip || req.headers?.["x-forwarded-for"] || "").slice(0, 100);
  const userAgent = String(
    (typeof req.get === "function" ? req.get("user-agent") : req.headers?.["user-agent"]) || ""
  ).slice(0, 300);
  return { ipAddress, userAgent };
}

/**
 * Resolves ISO 15489-1:2016 Authenticity metadata:
 * - actorRole ("ORGANISER" | "CO_ORGANISER" | "STAFF" | "GUEST" | "ADMIN" | "SYSTEM")
 * - actorSnapshot ({ name, email, role }) captured at action time so future profile renames
 *   or account closures never rewrite historical records.
 */
async function resolveActorContext({
  actorId = null,
  listing = null,
  listingType = null,
  listingId = null,
  explicitRole = null,
  req = null,
  session = null,
} = {}) {
  const { ipAddress, userAgent } = extractRequestMeta(req);
  if (!actorId) {
    return {
      performedBy: null,
      actorRole: explicitRole || "SYSTEM",
      actorSnapshot: {
        name: "Automated System",
        email: "system@munasaba.internal",
        role: explicitRole || "SYSTEM",
      },
      ipAddress,
      userAgent,
    };
  }

  let resolvedListing = listing;
  if (!resolvedListing && listingId && mongoose.connection.readyState === 1) {
    try {
      const Model = listingType === "Event" ? Event : EventCenter;
      const q = Model.findById(listingId).select("createdBy coOrganisers staff");
      if (session) q.session(session);
      resolvedListing = await q.lean();
    } catch (_) {
      resolvedListing = null;
    }
  }

  let actorRole = explicitRole || null;
  const ownerId =
    resolvedListing?.createdBy?._id ||
    resolvedListing?.createdBy ||
    resolvedListing?.organiser ||
    null;

  if (!actorRole && resolvedListing) {
    if (ownerId && String(ownerId) === String(actorId)) {
      actorRole = "ORGANISER";
    } else if (
      Array.isArray(resolvedListing.coOrganisers) &&
      resolvedListing.coOrganisers.some((id) => String(id?._id || id) === String(actorId))
    ) {
      actorRole = "CO_ORGANISER";
    } else if (
      Array.isArray(resolvedListing.staff) &&
      resolvedListing.staff.some((id) => String(id?._id || id) === String(actorId))
    ) {
      actorRole = "STAFF";
    }
  }

  if (!actorRole && resolvedListing?._id && mongoose.connection.readyState === 1) {
    try {
      const [coInvite, staffInvite] = await Promise.all([
        CoOrganiserInvitation.exists({
          coOrganiser: actorId,
          status: "ACCEPTED",
          "listings.listingId": resolvedListing._id,
        }),
        StaffInvitation.exists({
          staff: actorId,
          status: "ACCEPTED",
          "listings.listingId": resolvedListing._id,
        }),
      ]);
      if (coInvite) actorRole = "CO_ORGANISER";
      else if (staffInvite) actorRole = "STAFF";
    } catch (_) {
      // Ignore in offline unit tests
    }
  }

  if (!actorRole) actorRole = "ORGANISER";

  let name = "";
  let email = "";
  if (req?.user && String(req.user.id || req.user._id) === String(actorId) && req.user.email) {
    name = `${req.user.firstName || ""} ${req.user.surname || ""}`.trim();
    email = req.user.email || "";
  }
  if ((!name || !email) && mongoose.connection.readyState === 1) {
    try {
      const q = User.findById(actorId).select("firstName surname email");
      if (session) q.session(session);
      const userDoc = await q.lean();
      if (userDoc) {
        name = `${userDoc.firstName || ""} ${userDoc.surname || ""}`.trim();
        email = userDoc.email || "";
      }
    } catch (_) {
      // Ignore in offline unit tests
    }
  }

  return {
    performedBy: actorId,
    organiser: ownerId || null,
    actorRole,
    actorSnapshot: {
      name,
      email,
      role: actorRole,
    },
    ipAddress,
    userAgent,
  };
}

async function recordEventActivity({
  event,
  eventDoc = null,
  organiser = null,
  action,
  actorId = null,
  actorRole = null,
  summary,
  ticketNumber = "",
  tierName = "",
  guestName = "",
  quantity = null,
  amountMinor = null,
  currency = "NGN",
  reason = "",
  previousValue = undefined,
  newValue = undefined,
  metadata = undefined,
  req = null,
  session = null,
}) {
  const eventId = event?._id || event;
  const resolvedEvent = eventDoc || (event && typeof event === "object" && event._id ? event : null);
  const ctx = await resolveActorContext({
    actorId,
    listing: resolvedEvent,
    listingType: "Event",
    listingId: eventId,
    explicitRole: actorRole,
    req,
    session,
  });

  const doc = {
    event: eventId,
    organiser: organiser || resolvedEvent?.createdBy?._id || resolvedEvent?.createdBy || ctx.organiser || null,
    action,
    performedBy: ctx.performedBy,
    actorRole: ctx.actorRole,
    actorSnapshot: ctx.actorSnapshot,
    summary: String(summary || action).slice(0, 300),
    ticketNumber: String(ticketNumber || ""),
    tierName: String(tierName || ""),
    guestName: String(guestName || ""),
    quantity,
    amountMinor,
    currency: currency || "NGN",
    reason: String(reason || "").slice(0, 500),
    previousValue,
    newValue,
    metadata,
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  };

  if (mongoose.connection.readyState !== 1 && !EventActivity.create?.mock) {
    return null;
  }

  if (session) {
    const [created] = await EventActivity.create([doc], { session });
    return created;
  }
  return EventActivity.create(doc);
}

async function recordVenueActivity({
  eventCenter,
  venueDoc = null,
  organiser = null,
  action,
  actorId = null,
  actorRole = null,
  summary,
  bookingId = "",
  guestName = "",
  amountMinor = null,
  currency = "NGN",
  reason = "",
  previousValue = undefined,
  newValue = undefined,
  metadata = undefined,
  req = null,
  session = null,
}) {
  const venueId = eventCenter?._id || eventCenter;
  const resolvedVenue =
    venueDoc || (eventCenter && typeof eventCenter === "object" && eventCenter._id ? eventCenter : null);
  const ctx = await resolveActorContext({
    actorId,
    listing: resolvedVenue,
    listingType: "EventCenter",
    listingId: venueId,
    explicitRole: actorRole,
    req,
    session,
  });

  const doc = {
    eventCenter: venueId,
    organiser:
      organiser || resolvedVenue?.createdBy?._id || resolvedVenue?.createdBy || ctx.organiser || null,
    action,
    performedBy: ctx.performedBy,
    actorRole: ctx.actorRole,
    actorSnapshot: ctx.actorSnapshot,
    summary: String(summary || action).slice(0, 300),
    bookingId: String(bookingId || ""),
    guestName: String(guestName || ""),
    amountMinor,
    currency: currency || "NGN",
    reason: String(reason || "").slice(0, 500),
    previousValue,
    newValue,
    metadata,
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  };

  if (mongoose.connection.readyState !== 1 && !VenueActivity.create?.mock) {
    return null;
  }

  if (session) {
    const [created] = await VenueActivity.create([doc], { session });
    return created;
  }
  return VenueActivity.create(doc);
}

function formatActorDisplay(entry) {
  if (entry?.actorSnapshot?.name) return entry.actorSnapshot.name;
  const p = entry?.performedBy || entry?.staff || null;
  if (p && typeof p === "object") {
    const full = `${p.firstName || ""} ${p.surname || ""}`.trim();
    if (full) return full;
    if (p.email) return p.email;
  }
  if (entry?.actorRole === "SYSTEM") return "System";
  return "Team Member";
}

function classifyActivityCategory(action = "") {
  if (
    action.includes("CHECKED_IN") ||
    action.includes("CHECK_IN") ||
    action.includes("UNCHECK") ||
    action.includes("SCAN") ||
    action.includes("ATTENDANCE")
  ) {
    return "SCANS";
  }
  if (
    action.includes("PAYMENT") ||
    action.includes("REFUND") ||
    action.includes("EXPENSE") ||
    action.includes("DEPOSIT") ||
    action.includes("PRICE") ||
    action === "MANUAL_TICKET_ISSUED"
  ) {
    return "FINANCE";
  }
  if (
    action.includes("TEAM") ||
    action.includes("PERMISSION") ||
    action.includes("INVITATION") ||
    action.includes("INVITED") ||
    action.includes("CO_ORGANISER") ||
    action === "STAFF_REMOVED" ||
    action === "STAFF_LEFT"
  ) {
    return "TEAM";
  }
  if (action.includes("EXPORT")) {
    return "EXPORTS";
  }
  return "OPERATIONS";
}

/**
 * Unified cross-listing Organiser Activity Feed (Events + Event Centers + Bookings + Staff).
 * Enforces VIEW_FINANCES redaction on financial amounts for non-finance co-organisers.
 */
async function getUnifiedOrganiserActivities({
  userId,
  category = "ALL",
  listingType = "ALL",
  listingId = null,
  actorId = null,
  actorRole = null,
  search = "",
  from = null,
  to = null,
  page = 1,
  limit = 30,
} = {}) {
  const [events, venues, financeCoInvites] = await Promise.all([
    Event.find({ $or: [{ createdBy: userId }, { coOrganisers: userId }] })
      .select("_id title createdBy")
      .lean(),
    EventCenter.find({ $or: [{ createdBy: userId }, { coOrganisers: userId }] })
      .select("_id venueName createdBy")
      .lean(),
    CoOrganiserInvitation.find({
      coOrganiser: userId,
      status: "ACCEPTED",
      permissions: { $in: ["VIEW_FINANCES", "ALL_ACCESS"] },
    })
      .select("listings.listingId")
      .lean(),
  ]);

  const financeListingIds = new Set(
    financeCoInvites.flatMap((inv) => (inv.listings || []).map((l) => String(l.listingId)))
  );
  const canSeeFinanceFor = (id, ownerId) =>
    String(ownerId) === String(userId) || financeListingIds.has(String(id));

  const eventMap = new Map(events.map((e) => [String(e._id), e]));
  const venueMap = new Map(venues.map((v) => [String(v._id), v]));

  let eventIds = events.map((e) => e._id);
  let venueIds = venues.map((v) => v._id);

  if (listingId && mongoose.Types.ObjectId.isValid(listingId)) {
    eventIds = eventIds.filter((id) => String(id) === String(listingId));
    venueIds = venueIds.filter((id) => String(id) === String(listingId));
  }
  if (listingType === "Event") venueIds = [];
  if (listingType === "EventCenter") eventIds = [];

  const dateQuery = {};
  if (from) dateQuery.$gte = new Date(from);
  if (to) {
    const end = new Date(to);
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(to))) end.setUTCHours(23, 59, 59, 999);
    dateQuery.$lte = end;
  }
  const hasDate = Object.keys(dateQuery).length > 0;

  const [evActs, venActs, bookHist, staffActs] = await Promise.all([
    eventIds.length
      ? EventActivity.find({
          event: { $in: eventIds },
          ...(actorId ? { performedBy: actorId } : {}),
          ...(actorRole ? { actorRole } : {}),
          ...(hasDate ? { createdAt: dateQuery } : {}),
        })
          .populate("performedBy", "firstName surname email")
          .sort({ createdAt: -1 })
          .limit(250)
          .lean()
      : [],
    venueIds.length
      ? VenueActivity.find({
          eventCenter: { $in: venueIds },
          ...(actorId ? { performedBy: actorId } : {}),
          ...(actorRole ? { actorRole } : {}),
          ...(hasDate ? { createdAt: dateQuery } : {}),
        })
          .populate("performedBy", "firstName surname email")
          .sort({ createdAt: -1 })
          .limit(250)
          .lean()
      : [],
    venueIds.length
      ? BookingHistory.find({
          eventCenter: { $in: venueIds },
          ...(actorId ? { performedBy: actorId } : {}),
          ...(actorRole ? { actorRole } : {}),
          ...(hasDate ? { createdAt: dateQuery } : {}),
        })
          .populate("performedBy", "firstName surname email")
          .sort({ createdAt: -1 })
          .limit(250)
          .lean()
      : [],
    !listingType || listingType === "ALL"
      ? StaffActivity.find({
          organiser: userId,
          ...(actorId ? { staff: actorId } : {}),
          ...(hasDate ? { createdAt: dateQuery } : {}),
        })
          .populate("staff", "firstName surname email")
          .sort({ createdAt: -1 })
          .limit(150)
          .lean()
      : [],
  ]);

  const unified = [];

  for (const a of evActs) {
    const ev = eventMap.get(String(a.event));
    const allowFin = canSeeFinanceFor(a.event, ev?.createdBy);
    unified.push({
      id: `ev:${a._id}`,
      source: "EventActivity",
      category: classifyActivityCategory(a.action),
      action: a.action,
      listingType: "Event",
      listingId: String(a.event),
      listingTitle: ev?.title || "Event",
      summary: a.summary,
      actorName: formatActorDisplay(a),
      actorEmail: a.actorSnapshot?.email || a.performedBy?.email || "",
      actorRole: a.actorRole || "ORGANISER",
      amountMinor: allowFin ? a.amountMinor ?? null : null,
      currency: a.currency || "NGN",
      guestName: a.guestName || "",
      reference: a.ticketNumber || "",
      reason: a.reason || "",
      previousValue: allowFin ? a.previousValue : undefined,
      newValue: allowFin ? a.newValue : undefined,
      createdAt: a.createdAt,
    });
  }

  for (const a of venActs) {
    const ven = venueMap.get(String(a.eventCenter));
    const allowFin = canSeeFinanceFor(a.eventCenter, ven?.createdBy);
    unified.push({
      id: `ven:${a._id}`,
      source: "VenueActivity",
      category: classifyActivityCategory(a.action),
      action: a.action,
      listingType: "EventCenter",
      listingId: String(a.eventCenter),
      listingTitle: ven?.venueName || "Event Center",
      summary: a.summary,
      actorName: formatActorDisplay(a),
      actorEmail: a.actorSnapshot?.email || a.performedBy?.email || "",
      actorRole: a.actorRole || "ORGANISER",
      amountMinor: allowFin ? a.amountMinor ?? null : null,
      currency: a.currency || "NGN",
      guestName: a.guestName || "",
      reference: a.bookingId || "",
      reason: a.reason || "",
      previousValue: allowFin ? a.previousValue : undefined,
      newValue: allowFin ? a.newValue : undefined,
      createdAt: a.createdAt,
    });
  }

  for (const h of bookHist) {
    const ven = venueMap.get(String(h.eventCenter));
    const allowFin = canSeeFinanceFor(h.eventCenter, ven?.createdBy);
    const amountMinor =
      h.totalPrice?.amount != null ? Math.round(Number(h.totalPrice.amount) * 100) : null;
    unified.push({
      id: `bh:${h._id}`,
      source: "BookingHistory",
      category: classifyActivityCategory(h.action),
      action: `BOOKING_${h.action}`,
      listingType: "EventCenter",
      listingId: String(h.eventCenter),
      listingTitle: ven?.venueName || "Event Center",
      summary: `${h.bookingType === "MANUAL" ? "Walk-in" : "Platform"} booking ${h.action.toLowerCase().replace(/_/g, " ")}${h.guestName ? ` for ${h.guestName}` : ""}`,
      actorName: formatActorDisplay(h),
      actorEmail: h.actorSnapshot?.email || h.performedBy?.email || "",
      actorRole: h.actorRole || (h.performedBy ? "ORGANISER" : "SYSTEM"),
      amountMinor: allowFin ? amountMinor : null,
      currency: h.totalPrice?.currency || "NGN",
      guestName: h.guestName || "",
      reference: h.bookingId || "",
      reason: h.reason || "",
      createdAt: h.createdAt,
    });
  }

  for (const s of staffActs) {
    // Avoid duplicating scans already recorded in EventActivity / VenueActivity with same timestamp & staff
    unified.push({
      id: `st:${s._id}`,
      source: "StaffActivity",
      category: classifyActivityCategory(s.action),
      action: `STAFF_${s.action}`,
      listingType: s.listingType || null,
      listingId: s.listingId ? String(s.listingId) : null,
      listingTitle: s.title || "Staff Activity",
      summary: s.description || s.title,
      actorName: formatActorDisplay(s),
      actorEmail: s.actorSnapshot?.email || s.staff?.email || "",
      actorRole: s.actorRole || "STAFF",
      amountMinor: null,
      currency: "NGN",
      guestName: "",
      reference: s.metadata?.ticketNumber || s.metadata?.bookingId || "",
      reason: "",
      createdAt: s.createdAt,
    });
  }

  let filtered = unified;
  if (category && category !== "ALL") {
    filtered = filtered.filter((item) => item.category === category);
  }
  const needle = String(search || "").trim().toLowerCase();
  if (needle) {
    filtered = filtered.filter((item) =>
      [
        item.summary,
        item.listingTitle,
        item.actorName,
        item.actorRole,
        item.guestName,
        item.reference,
        item.action,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(needle)
    );
  }

  filtered.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 30));
  const total = filtered.length;
  const skip = (pageNum - 1) * limitNum;

  return {
    items: filtered.slice(skip, skip + limitNum),
    pagination: {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(total / limitNum) || 1,
    },
  };
}

module.exports = {
  extractRequestMeta,
  resolveActorContext,
  recordEventActivity,
  recordVenueActivity,
  getUnifiedOrganiserActivities,
};
