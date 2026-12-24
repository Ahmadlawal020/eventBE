const User = require("../../models/client/user.schema");
const Event = require("../../models/client/event.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const EventBooking = require("../../models/client/eventBooking.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const VenuePayout = require("../../models/client/venuePayout.schema");
const geo = require("../../services/management/geography.service");

const globalSearch = async (req, res) => {
  try {
    const { q } = req.query;

    if (!q || typeof q !== "string" || q.trim().length < 2 || q.trim().length > 100) {
      return res.status(200).json({
        success: true,
        data: { users: [], events: [], venues: [], bookings: [], payouts: [] },
      });
    }

    const staff = req.managementStaff;
    const roles = (staff?.roles || req.user?.roles || []).map((r) => r.toLowerCase());
    const isSuper = roles.some((r) => ["admin", "super_admin", "superadmin"].includes(r));
    const isAuditor = roles.some((r) => ["compliance_auditor", "auditor"].includes(r));
    const isFinance =
      isSuper ||
      isAuditor ||
      roles.some((r) => ["finance_admin", "finance_manager", "finance", "finance_ops"].includes(r));
    const isOps = isSuper || isAuditor || roles.some((r) => ["marketplace_ops", "operations_admin"].includes(r));
    const isSupport = isSuper || isAuditor || roles.some((r) => ["support_admin", "support"].includes(r));
    const canSeeUsers =
      isSuper || isAuditor || roles.includes("moderator") || isFinance || isSupport;
    const canSeeBookings = isSuper || isAuditor || isFinance || isOps || isSupport;
    const canSeeFinance = isFinance;
    const restrictions = staff?.dataRestrictions || [];
    const hidePii = restrictions.includes("attendee_pii") || restrictions.includes("identity_documents");
    const hideFinance = restrictions.includes("financial_data");
    const isScoped = !geo.isGlobal(staff);

    const workingLocation = req.query.location || req.headers["x-working-location"];
    let geoFilter = {};
    try {
      geoFilter = await geo.recordFilter(staff, workingLocation || undefined, "records.read");
    } catch {
      geoFilter = { _id: null };
    }

    const searchRegex = new RegExp(q.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    const limit = 5;

    const [users, events, venues, eventBookings, venueBookings, payouts] = await Promise.all([
      !isScoped && canSeeUsers && !hidePii
        ? User.find({
            $or: [
              { firstName: searchRegex },
              { surname: searchRegex },
              { email: searchRegex },
              { "merchantProfile.merchantCode": searchRegex },
              { "merchantProfile.businessName": searchRegex },
            ],
          })
            .select("firstName surname email roles profilePicture merchantProfile")
            .limit(limit)
            .lean()
        : Promise.resolve([]),

      Event.find({
        ...geoFilter,
        $or: [{ title: searchRegex }, { shortDescription: searchRegex }],
      })
        .select("title status images createdBy")
        .populate("createdBy", hidePii ? "firstName" : "firstName surname")
        .limit(limit)
        .lean(),

      EventCenter.find({
        ...geoFilter,
        $or: [{ venueName: searchRegex }, { shortDescription: searchRegex }],
      })
        .select("venueName status images createdBy")
        .populate("createdBy", hidePii ? "firstName" : "firstName surname")
        .limit(limit)
        .lean(),

      !isScoped && canSeeBookings
        ? EventBooking.find({
            $or: [{ paymentReference: searchRegex }, { bookingReference: searchRegex }],
          })
            .populate("buyer", hidePii ? "firstName" : "firstName surname email")
            .populate("eventId", "title")
            .select(
              hideFinance
                ? "buyer eventId paymentReference paymentStatus createdAt"
                : "buyer eventId paymentReference paymentStatus totalAmount currency createdAt",
            )
            .limit(limit)
            .lean()
        : Promise.resolve([]),

      !isScoped && canSeeBookings
        ? EventCenterBooking.find({
            $or: [{ paymentReference: searchRegex }, { ticketNumber: searchRegex }],
          })
            .populate("buyer", hidePii ? "firstName" : "firstName surname email")
            .populate("eventCenter", "venueName")
            .select(
              hideFinance
                ? "buyer eventCenter ticketNumber paymentReference paymentStatus createdAt"
                : "buyer eventCenter ticketNumber paymentReference paymentStatus totalPrice createdAt",
            )
            .limit(limit)
            .lean()
        : Promise.resolve([]),

      !isScoped && canSeeFinance && !hideFinance
        ? VenuePayout.find({ reference: searchRegex })
            .select("reference status amountMinor currency createdAt")
            .limit(limit)
            .lean()
        : Promise.resolve([]),
    ]);

    const bookings = [
      ...eventBookings.map((b) => ({ ...b, bookingType: "event", resultType: "booking" })),
      ...venueBookings.map((b) => ({ ...b, bookingType: "venue", resultType: "booking" })),
    ];

    res.status(200).json({
      success: true,
      data: {
        users: users.map((u) => ({ ...u, resultType: "user" })),
        events: events.map((e) => ({ ...e, resultType: "event" })),
        venues: venues.map((v) => ({ ...v, resultType: "venue" })),
        bookings,
        payouts: payouts.map((p) => ({ ...p, resultType: "payout" })),
      },
    });
  } catch (error) {
    console.error("[ADMIN GLOBAL SEARCH ERROR]", error);
    res.status(500).json({ success: false, message: "Server error performing search" });
  }
};

module.exports = { globalSearch };
