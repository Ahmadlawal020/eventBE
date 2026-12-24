const { getManualBookings } = require("../../services/manualBookingRead.service");
const BookingHistory = require("../../models/client/bookingHistory.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const CoOrganiserInvitation = require("../../models/client/coOrganiserInvitation.schema");
const StaffInvitation = require("../../models/client/staffInvitation.schema");
const mongoose = require("mongoose");
const { resolveVenueTimeZone } = require("../../services/locationTimeZone");

/**
 * Authorization helper — same pattern as staffBooking.controller
 */
async function authorizeBookingAccess(userId, eventCenterId) {
  const eventCenter = await EventCenter.findById(eventCenterId);
  if (!eventCenter) return { authorized: false, error: "Event center not found" };

  if (String(eventCenter.createdBy) === userId) return { authorized: true };

  const coOrganiserInvite = await CoOrganiserInvitation.findOne({
    coOrganiser: userId,
    host: eventCenter.createdBy,
    status: "ACCEPTED",
    "listings.listingId": eventCenter._id,
    permissions: { $in: ["MANAGE_BOOKINGS", "ALL_ACCESS", "VIEW_CALENDAR"] },
  });
  if (coOrganiserInvite) return { authorized: true };

  const staffInvite = await StaffInvitation.findOne({
    staff: userId,
    organiser: eventCenter.createdBy,
    status: "ACCEPTED",
    "listings.listingId": eventCenter._id,
    permissions: { $in: ["MANAGE_BOOKINGS", "ALL_ACCESS"] },
  });
  if (staffInvite) return { authorized: true };

  return { authorized: false, error: "Not authorized to view booking history" };
}

// ============================================================================
// INTERNAL HELPER — Call from other controllers to log actions
// ============================================================================
const logBookingHistory = async (data) => {
  try {
    await BookingHistory.create({
      eventCenter: data.eventCenter,
      ticket: data.ticket || null,
      bookingId: data.bookingId,
      bookingType: data.bookingType,
      bookingUnit: data.bookingUnit || "day",
      action: data.action,
      performedBy: data.performedBy,
      dates: data.dates || [],
      previousDates: data.previousDates || [],
      guestName: data.guestName || "",
      reason: data.reason || undefined,
      totalPrice: data.totalPrice || null,
    });
  } catch (err) {
    // Never block the main operation if logging fails
    console.error("[BOOKING HISTORY LOG ERROR]", err.message);
  }
};

// ============================================================================
// GET BOOKING HISTORY — Paginated, filterable
// ============================================================================
const getBookingHistory = async (req, res) => {
  const { eventCenterId } = req.params;
  const { action, bookingType, page = 1, limit = 20 } = req.query;

  try {
    const auth = await authorizeBookingAccess(req.user.id, eventCenterId);
    if (!auth.authorized) {
      return res.status(403).json({ success: false, message: auth.error });
    }

    const query = { eventCenter: eventCenterId };
    if (action) query.action = action;
    if (bookingType) query.bookingType = bookingType;

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const [entries, total] = await Promise.all([
      BookingHistory.find(query)
        .populate("performedBy", "firstName surname")
        .populate("ticket", "ticketNumber")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .lean(),
      BookingHistory.countDocuments(query),
    ]);

    res.status(200).json({
      success: true,
      data: entries,
      pagination: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: Math.ceil(total / parseInt(limit)),
      },
    });
  } catch (err) {
    console.error("[GET BOOKING HISTORY ERROR]", err);
    res.status(500).json({ success: false, message: "Server error fetching booking history" });
  }
};

async function getAuthorizedVenueFilter(organiserId, venueId = null) {
  const coInvites = await CoOrganiserInvitation.find({
    coOrganiser: organiserId,
    status: "ACCEPTED",
    permissions: {
      $in: ["MANAGE_BOOKINGS", "VIEW_FINANCES", "VIEW_CALENDAR", "MANAGE_CALENDAR", "ALL_ACCESS"],
    },
  })
    .select("listings.listingId")
    .lean();
  const permittedCoVenueIds = coInvites.flatMap((inv) =>
    (inv.listings || []).map((l) => l.listingId).filter(Boolean)
  );
  const accessOr = [{ createdBy: organiserId }];
  if (permittedCoVenueIds.length > 0) {
    accessOr.push({ _id: { $in: permittedCoVenueIds } });
  }
  const filter = {
    $or: accessOr,
    staff: { $ne: organiserId },
  };
  if (venueId && mongoose.Types.ObjectId.isValid(venueId)) {
    filter._id = new mongoose.Types.ObjectId(venueId);
  }
  return filter;
}

// ============================================================================
// GET ALL BOOKING HISTORY — Across all venues for the organiser
// ============================================================================
const getAllBookingHistory = async (req, res) => {
  const { action, bookingType, page = 1, limit = 20 } = req.query;
  const organiserId = req.user.id;

  try {
    const venueFilter = await getAuthorizedVenueFilter(organiserId);
    const venues = await EventCenter.find(venueFilter).select("_id").lean();

    const venueIds = venues.map((v) => v._id);

    if (venueIds.length === 0) {
      return res.status(200).json({
        success: true,
        data: [],
        pagination: { total: 0, page: 1, limit: parseInt(limit), totalPages: 0 },
      });
    }

    const query = { eventCenter: { $in: venueIds } };
    if (action) query.action = action;
    if (bookingType) query.bookingType = bookingType;

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const [entries, total] = await Promise.all([
      BookingHistory.find(query)
        .populate("performedBy", "firstName surname")
        .populate("ticket", "ticketNumber")
        .populate("eventCenter", "venueName")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .lean(),
      BookingHistory.countDocuments(query),
    ]);

    res.status(200).json({
      success: true,
      data: entries,
      pagination: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: Math.ceil(total / parseInt(limit)),
      },
    });
  } catch (err) {
    console.error("[GET ALL BOOKING HISTORY ERROR]", err);
    res.status(500).json({ success: false, message: "Server error fetching booking history" });
  }
};

// ============================================================================
// CREATE HISTORY ENTRY — For client-side logging (manual bookings)
// ============================================================================
const createHistoryEntry = async (req, res) => {
  return res.status(410).json({ success: false, message: "Booking history is recorded automatically by the server." });
};

// ============================================================================
// GET UNIFIED BOOKINGS — Unique bookings across all venues (platform + manual)
// Supports status, bookingType, venueId, search, from, to, balanceStatus
// ============================================================================
async function loadFilteredUnifiedBookings(organiserId, queryParams = {}) {
  const { status, bookingType, venueId, search, from, to, balanceStatus } = queryParams;

  const venueFilter = await getAuthorizedVenueFilter(organiserId, venueId);

  const venues = await EventCenter.find(venueFilter)
    .select("_id createdBy venueName timeZone availability basePrice images location createdAt updatedAt")
    .lean();

  const venueIds = venues.map((v) => v._id);
  if (venueIds.length === 0) return { bookings: [], opsByBookingId: new Map(), venues };

  const ticketQuery = { eventCenter: { $in: venueIds } };
  if (status) ticketQuery.status = status;

  const BookingOperations = require("../../models/client/bookingOperations.schema");
  const { paymentSummary } = require("../../services/bookingOperations.service");

  const [platformTickets, opsRecords] = await Promise.all([
    EventCenterBooking.find(ticketQuery)
      .select("-qrPayload")
      .populate("eventCenter", "venueName timeZone location")
      .sort({ createdAt: -1 })
      .lean(),
    BookingOperations.find({ eventCenter: { $in: venueIds } }).lean(),
  ]);

  const opsByBookingId = new Map(opsRecords.map((o) => [String(o.bookingId), o]));

  const platformBookings = platformTickets.map((t) => {
    const ops = opsByBookingId.get(String(t._id)) || {};
    const summary = paymentSummary(t, ops);
    return {
      bookingId: String(t._id),
      bookingType: "PLATFORM",
      status: t.status,
      guestName: t.guestDetails?.fullName || "",
      guestEmail: t.guestDetails?.email || "",
      guestPhone: t.guestDetails?.phoneNumber || "",
      dates: t.selectedDates || [],
      totalPrice: t.totalPrice,
      subtotalPrice: t.subtotalPrice,
      rescheduledPrice: t.rescheduledPrice,
      platformFeeAmount: t.platformFeeAmount,
      organiserPayoutAmount:
        t.organiserPayoutAmount ??
        t.subtotalPrice?.amount ??
        Math.max(0, Number(t.totalPrice?.amount || 0) - Number(t.platformFeeAmount || 0)),
      organiserNetAmount:
        (t.rescheduledPrice?.amount != null
          ? Math.max(0, Number(t.rescheduledPrice.amount) - Number(t.platformFeeAmount || 0))
          : null) ??
        t.organiserPayoutAmount ??
        t.subtotalPrice?.amount ??
        Math.max(0, Number(t.totalPrice?.amount || 0) - Number(t.platformFeeAmount || 0)),
      bookingUnit: t.bookingUnit,
      duration: t.duration,
      paymentStatus: t.paymentStatus,
      ticketNumber: t.ticketNumber,
      checkIn: t.checkIn,
      eventCenter: t.eventCenter,
      bookingMode: t.bookingMode,
      bookingTimeZone: resolveVenueTimeZone(t),
      reviewDeadline: t.reviewDeadline,
      paidMinor: summary.paidMinor,
      outstandingBalanceMinor: t.status === "CANCELLED" ? 0 : summary.balanceMinor,
      isOverdue: summary.overdue,
      paymentDueDate: ops.paymentDueDate || null,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    };
  });

  const manualBookings = (await getManualBookings(venues))
    .filter((booking) => !status || booking.status === status)
    .map((b) => {
      const ops = opsByBookingId.get(String(b.bookingId || b._id)) || {};
      const summary = paymentSummary(b, ops);
      return {
        ...b,
        paidMinor: summary.paidMinor,
        outstandingBalanceMinor: b.status === "CANCELLED" ? 0 : summary.balanceMinor,
        refundDueMinor: summary.refundDueMinor,
        isOverdue: summary.overdue,
        paymentDueDate: ops.paymentDueDate || null,
      };
    });

  let allBookings = [...platformBookings, ...manualBookings];

  if (bookingType) {
    allBookings = allBookings.filter((b) => b.bookingType === bookingType);
  }
  if (balanceStatus) {
    const financeInvites = await CoOrganiserInvitation.find({
      coOrganiser: organiserId,
      status: "ACCEPTED",
      permissions: { $in: ["VIEW_FINANCES", "ALL_ACCESS"] },
    })
      .select("listings.listingId")
      .lean();
    const allowedFinanceVenueIds = new Set(
      financeInvites.flatMap((inv) => (inv.listings || []).map((l) => String(l.listingId)))
    );
    const ownedVenueIds = new Set(
      venues.filter((v) => String(v.createdBy) === String(organiserId)).map((v) => String(v._id))
    );
    allBookings = allBookings.filter((b) => {
      const vId = String(b.eventCenter?._id || b.eventCenter || "");
      return ownedVenueIds.has(vId) || allowedFinanceVenueIds.has(vId);
    });
  }
  if (balanceStatus === "OVERDUE") {
    allBookings = allBookings.filter((b) => b.isOverdue);
  } else if (balanceStatus === "UNPAID") {
    allBookings = allBookings.filter((b) => b.status !== "CANCELLED" && (b.outstandingBalanceMinor || 0) > 0);
  } else if (balanceStatus === "PAID") {
    allBookings = allBookings.filter((b) => b.status !== "CANCELLED" && (b.outstandingBalanceMinor || 0) === 0);
  }

  if (from || to) {
    const startMs = from ? new Date(from).getTime() : null;
    let endMs = null;
    if (to) {
      const endDate = new Date(to);
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(to))) endDate.setUTCHours(23, 59, 59, 999);
      endMs = endDate.getTime();
    }
    allBookings = allBookings.filter((b) => {
      const primaryDate = b.dates?.[0]?.date || b.createdAt;
      const ts = new Date(primaryDate || 0).getTime();
      if (startMs && Number.isFinite(startMs) && ts < startMs) return false;
      if (endMs && Number.isFinite(endMs) && ts > endMs) return false;
      return true;
    });
  }

  const needle = typeof search === "string" ? search.trim().toLowerCase() : "";
  if (needle) {
    allBookings = allBookings.filter((b) => {
      const hay = [
        b.guestName,
        b.guestEmail,
        b.guestPhone,
        b.ticketNumber,
        b.bookingId,
        b.venueSnapshot?.venueName,
        b.eventCenter?.venueName,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(needle);
    });
  }

  allBookings.sort((a, b) => new Date(b.updatedAt || b.createdAt || 0) - new Date(a.updatedAt || a.createdAt || 0));

  return { bookings: allBookings, opsByBookingId, venues };
}

const getUnifiedBookings = async (req, res) => {
  const { page = 1, limit = 20 } = req.query;
  const organiserId = req.user.id;

  try {
    const { bookings: allBookings, venues } = await loadFilteredUnifiedBookings(organiserId, req.query);
    const financeInvites = await CoOrganiserInvitation.find({
      coOrganiser: organiserId,
      status: "ACCEPTED",
      permissions: { $in: ["VIEW_FINANCES", "ALL_ACCESS"] },
    })
      .select("listings.listingId")
      .lean();
    const allowedFinanceVenueIds = new Set(
      financeInvites.flatMap((inv) => (inv.listings || []).map((l) => String(l.listingId)))
    );
    const ownedVenueIds = new Set(
      venues.filter((v) => String(v.createdBy) === String(organiserId)).map((v) => String(v._id))
    );

    const total = allBookings.length;
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const skip = (pageNum - 1) * limitNum;
    const paginated = allBookings.slice(skip, skip + limitNum).map((b) => {
      const vId = String(b.eventCenter?._id || b.eventCenter || "");
      if (ownedVenueIds.has(vId) || allowedFinanceVenueIds.has(vId)) return b;
      return {
        ...b,
        totalPrice: undefined,
        subtotalPrice: undefined,
        rescheduledPrice: undefined,
        platformFeeAmount: undefined,
        organiserPayoutAmount: undefined,
        organiserNetAmount: undefined,
        paidMinor: undefined,
        outstandingBalanceMinor: undefined,
        refundDueMinor: undefined,
        depositAmount: undefined,
        manualFinance: undefined,
        isOverdue: undefined,
        paymentDueDate: undefined,
      };
    });

    res.status(200).json({
      success: true,
      data: paginated,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum),
      },
    });
  } catch (err) {
    console.error("[GET UNIFIED BOOKINGS ERROR]", err);
    res.status(500).json({ success: false, message: "Server error fetching bookings" });
  }
};

// ============================================================================
// EXPORT VENUE BOOKINGS CSV (Platform + Manual + Handover + Balances)
// ============================================================================
const exportBookingsCSV = async (req, res) => {
  try {
    const { bookings, opsByBookingId, venues } = await loadFilteredUnifiedBookings(req.user.id, req.query);
    const nonOwnedVenueIds = venues
      .filter((v) => String(v.createdBy) !== String(req.user.id))
      .map((v) => String(v._id));

    let hasFinancePerm = venues.length > 0;
    if (nonOwnedVenueIds.length > 0) {
      const financeInvites = await CoOrganiserInvitation.find({
        coOrganiser: req.user.id,
        status: "ACCEPTED",
        permissions: { $in: ["VIEW_FINANCES", "ALL_ACCESS"] },
      })
        .select("listings.listingId")
        .lean();
      const allowedFinanceVenueIds = new Set(
        financeInvites.flatMap((inv) =>
          (inv.listings || []).map((l) => String(l.listingId))
        )
      );
      hasFinancePerm = nonOwnedVenueIds.every((id) => allowedFinanceVenueIds.has(id));
    }

    const { formatVenueBookingsCsv } = require("../../services/venueExport.service");
    const csv = formatVenueBookingsCsv({
      bookings,
      operationsByBookingId: opsByBookingId,
      hasFinancePerm,
    });
    const { recordVenueActivity } = require("../../services/recordAudit.service");
    for (const v of venues.slice(0, 10)) {
      recordVenueActivity({
        eventCenter: v._id,
        venueDoc: v,
        action: "DATA_EXPORTED",
        actorId: req.user.id,
        summary: `Exported venue bookings CSV (${bookings.length} row(s), finance=${hasFinancePerm ? "included" : "redacted"})`,
        metadata: { exportType: "VENUE_BOOKINGS_CSV", rowCount: bookings.length, hasFinancePerm },
        req,
      }).catch(() => {});
    }
    const dateStamp = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="munasaba_venue_bookings_${dateStamp}.csv"`);
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.send(csv);
  } catch (err) {
    console.error("[EXPORT VENUE BOOKINGS CSV ERROR]", err);
    res.status(500).json({ success: false, message: "Server error exporting venue bookings" });
  }
};

// ============================================================================
// GENERATE BRANDED PDF BOOKING INVOICE / RECEIPT
// ============================================================================
const generateBookingInvoicePDF = async (req, res) => {
  const { bookingId } = req.params;
  try {
    let booking = null;
    let eventCenterId = null;
    let venueDoc = null;

    if (mongoose.Types.ObjectId.isValid(bookingId)) {
      booking = await EventCenterBooking.findById(bookingId)
        .select("-qrPayload")
        .populate("eventCenter", "venueName location createdBy")
        .lean();
      if (booking) {
        venueDoc = booking.eventCenter;
        eventCenterId = booking.eventCenter?._id || booking.eventCenter;
      }
    }

    if (!booking) {
      venueDoc = await EventCenter.findOne({
        $or: [
          { "availability.unavailableDates": { $elemMatch: { bookingId, type: "MANUAL" } } },
          { "availability.unavailableSlots": { $elemMatch: { bookingId, type: "MANUAL" } } },
        ],
      }).lean();
      if (!venueDoc) {
        const hist = await BookingHistory.findOne({ bookingId, bookingType: "MANUAL" }).lean();
        if (hist) venueDoc = await EventCenter.findById(hist.eventCenter).lean();
      }
      if (!venueDoc) {
        const saved = await require("../../models/client/bookingOperations.schema")
          .findOne({ bookingId, bookingSnapshot: { $exists: true } })
          .select("eventCenter")
          .lean();
        if (saved) venueDoc = await EventCenter.findById(saved.eventCenter).lean();
      }
      if (!venueDoc) return res.status(404).json({ success: false, message: "Booking not found" });
      eventCenterId = venueDoc._id;
      booking = (await getManualBookings([venueDoc])).find((item) => item.bookingId === bookingId);
      if (!booking) return res.status(404).json({ success: false, message: "Booking not found" });
    }

    const auth = await authorizeBookingAccess(req.user.id, eventCenterId);
    if (!auth.authorized) {
      return res.status(403).json({ success: false, message: auth.error });
    }
    const { hasVenuePermission } = require("../../services/venueAccess.service");
    const fullVenue = venueDoc?.createdBy ? venueDoc : await EventCenter.findById(eventCenterId).select("createdBy venueName").lean();
    if (!(await hasVenuePermission(req.user.id, fullVenue, ["VIEW_FINANCES"]))) {
      return res.status(403).json({ success: false, message: "Finance access is required to download financial booking invoices." });
    }

    const opsRecord = await require("../../models/client/bookingOperations.schema")
      .findById(`${eventCenterId}:${booking._id || bookingId}`)
      .lean();
    const { ensureVenueBookingInvoiceNumber } = require("../../services/invoiceSequence.service");
    const invoiceNumber = await ensureVenueBookingInvoiceNumber({
      booking,
      opsRecord,
      eventCenterId,
    });
    if (invoiceNumber) {
      booking = { ...booking, invoiceNumber };
    }
    const { attendanceForBookings } = require("../../services/bookingAttendance.service");
    const attendanceList = await attendanceForBookings([booking]);
    const sessions = attendanceList?.[0]?.attendance?.sessions || [];

    const snapLoc = booking?.venueSnapshot?.location;
    const loc = snapLoc?.city || snapLoc?.addressString || snapLoc?.street ? snapLoc : venueDoc?.location;
    const venueAddress = loc
      ? [loc.addressString || loc.street || loc.address, loc.city, loc.state, loc.country].filter(Boolean).join(", ")
      : "";

    const { generateVenueInvoicePDF } = require("../../services/venueExport.service");
    const pdfBuffer = await generateVenueInvoicePDF({
      booking,
      invoiceNumber,
      venueName: venueDoc?.venueName || booking.venueSnapshot?.venueName || booking.eventCenter?.venueName || "Event Center",
      venueAddress,
      opsRecord: opsRecord || {},
      sessions,
    });

    const safeRef = String(invoiceNumber || booking.ticketNumber || booking.bookingId || booking._id).replace(/[^a-zA-Z0-9_-]/g, "");
    const { recordVenueActivity } = require("../../services/recordAudit.service");
    recordVenueActivity({
      eventCenter: eventCenterId,
      venueDoc: fullVenue,
      action: "DATA_EXPORTED",
      actorId: req.user.id,
      bookingId: String(booking._id || bookingId),
      guestName: booking.guestName || booking.guestDetails?.fullName || "",
      summary: `Exported PDF invoice ${invoiceNumber || safeRef}`,
      metadata: {
        exportType: "BOOKING_INVOICE_PDF",
        bookingId: String(booking._id || bookingId),
        invoiceNumber: invoiceNumber || null,
      },
      req,
    }).catch(() => {});
    const primaryVenueName = booking?.venueSnapshot?.venueName || venueDoc?.venueName || booking?.eventCenter?.venueName || "venue";
    const safeVenueSlug = String(primaryVenueName).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "venue";
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${safeVenueSlug}_invoice_${safeRef}.pdf"`);
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.send(pdfBuffer);
  } catch (err) {
    console.error("[GENERATE BOOKING INVOICE PDF ERROR]", err);
    res.status(500).json({ success: false, message: "Server error generating booking invoice" });
  }
};

// ============================================================================
// GET BOOKING ACTIVITY — Full timeline for a specific booking
// ============================================================================
const getBookingActivity = async (req, res) => {
  const { bookingId } = req.params;

  try {
    // Find the booking to determine its event center for authorization
    let eventCenterId = null;

    // Try platform booking first
    const platformBooking = mongoose.Types.ObjectId.isValid(bookingId)
      ? await EventCenterBooking.findById(bookingId).select("eventCenter").lean() : null;
    if (platformBooking) {
      eventCenterId = platformBooking.eventCenter;
    } else {
      // Try manual booking via history
      const historyEntry = await BookingHistory.findOne({ bookingId }).select("eventCenter").lean();
      if (historyEntry) {
        eventCenterId = historyEntry.eventCenter;
      }
    }

    if (!eventCenterId) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }

    const auth = await authorizeBookingAccess(req.user.id, eventCenterId);
    if (!auth.authorized) {
      return res.status(403).json({ success: false, message: auth.error });
    }

    const entries = await BookingHistory.find({ bookingId, eventCenter: eventCenterId })
      .populate("performedBy", "firstName surname")
      .populate("eventCenter", "venueName")
      .sort({ createdAt: 1 })
      .lean();

    res.status(200).json({
      success: true,
      data: entries,
    });
  } catch (err) {
    console.error("[GET BOOKING ACTIVITY ERROR]", err);
    res.status(500).json({ success: false, message: "Server error fetching booking activity" });
  }
};

// ============================================================================
// GET BOOKING FULL DETAILS — Booking info + activity timeline
// ============================================================================
const getBookingFullDetails = async (req, res) => {
  const { bookingId } = req.params;

  try {
    let booking = null;
    let isPlatform = false;
    let eventCenterId = null;

    // Determine if this is a platform booking (ObjectId) or manual booking
    if (mongoose.Types.ObjectId.isValid(bookingId)) {
      // Platform booking — fetch from EventCenterBooking
      booking = await EventCenterBooking.findById(bookingId)
        .select("-qrPayload")
        .populate("buyer", "firstName surname email phoneNumber profilePicture isVerified isEmailVerified isPhoneVerified createdAt")
        .populate("eventCenter", "venueName timeZone images location capacity amenities venueRules checkIn checkOut handoverDetails")
        .populate("checkIn.checkedInBy", "firstName surname")
        .lean();

      if (booking) {
        booking.bookingTimeZone = resolveVenueTimeZone(booking);
        isPlatform = true;
        eventCenterId = booking.eventCenter?._id || booking.eventCenter;
      }
    }

    if (!booking) {
      let venue = await EventCenter.findOne({ $or: [
        { "availability.unavailableDates": { $elemMatch: { bookingId, type: "MANUAL" } } },
        { "availability.unavailableSlots": { $elemMatch: { bookingId, type: "MANUAL" } } },
      ] }).lean();
      if (!venue) {
        const historyEntry = await BookingHistory.findOne({ bookingId, bookingType: "MANUAL" }).lean();
        if (historyEntry) venue = await EventCenter.findById(historyEntry.eventCenter).lean();
      }
      if (!venue) {
        const saved = await require("../../models/client/bookingOperations.schema").findOne({ bookingId, bookingSnapshot: { $exists: true } }).select("eventCenter").lean();
        if (saved) venue = await EventCenter.findById(saved.eventCenter).lean();
      }
      if (!venue) return res.status(404).json({ success: false, message: "Booking not found" });
      eventCenterId = venue._id;
      const auth = await authorizeBookingAccess(req.user.id, eventCenterId);
      if (!auth.authorized) return res.status(403).json({ success: false, message: auth.error });
      booking = (await getManualBookings([venue])).find(item => item.bookingId === bookingId);
      if (!booking) return res.status(404).json({ success: false, message: "Booking not found" });
    }

    // Authorization check
    if (eventCenterId) {
      const auth = await authorizeBookingAccess(req.user.id, eventCenterId);
      if (!auth.authorized) {
        return res.status(403).json({ success: false, message: auth.error });
      }
    }

    // Fetch activity timeline and payment summary
    const [activity, opsRecord] = await Promise.all([
      BookingHistory.find({ bookingId, eventCenter: eventCenterId })
        .populate("performedBy", "firstName surname")
        .sort({ createdAt: 1 })
        .lean(),
      eventCenterId
        ? require("../../models/client/bookingOperations.schema")
            .findById(`${eventCenterId}:${booking._id || bookingId}`)
            .lean()
        : null,
    ]);
    const paymentSummary = require("../../services/bookingOperations.service").paymentSummary(
      booking,
      opsRecord || {},
    );
    const organiserNetAmount = isPlatform
      ? (booking.rescheduledPrice?.amount != null
          ? Math.max(0, Number(booking.rescheduledPrice.amount) - Number(booking.platformFeeAmount || 0))
          : null) ??
        booking.organiserPayoutAmount ??
        booking.subtotalPrice?.amount ??
        Math.max(0, Number(booking.totalPrice?.amount || 0) - Number(booking.platformFeeAmount || 0))
      : opsRecord?.agreedPrice?.amount ?? booking.rescheduledPrice?.amount ?? booking.totalPrice?.amount ?? 0;

    const { hasVenuePermission } = require("../../services/venueAccess.service");
    const venueForPerm = await EventCenter.findById(eventCenterId).select("createdBy").lean();
    const canFinance = await hasVenuePermission(req.user.id, venueForPerm, ["VIEW_FINANCES"]);

    res.status(200).json({
      success: true,
      data: {
        booking: canFinance
          ? {
              ...booking,
              organiserNetAmount,
            }
          : {
              ...booking,
              totalPrice: undefined,
              subtotalPrice: undefined,
              rescheduledPrice: undefined,
              platformFeeAmount: undefined,
              organiserPayoutAmount: undefined,
              organiserNetAmount: undefined,
              depositAmount: undefined,
              manualFinance: undefined,
            },
        activity: canFinance
          ? activity
          : activity.map((entry) => ({
              ...entry,
              totalPrice: undefined,
              previousPrice: undefined,
              priceDifferenceMinor: undefined,
              balanceMinor: undefined,
              refundMinor: undefined,
            })),
        isPlatform,
        paymentSummary: canFinance ? paymentSummary : null,
        hasRescheduleAdjustment: Boolean(opsRecord?.rescheduleAdjustment),
        isCustomerLinked: Boolean(opsRecord?.customerId),
      },
    });
  } catch (err) {
    console.error("[GET BOOKING FULL DETAILS ERROR]", err);
    res.status(500).json({ success: false, message: "Server error fetching booking details" });
  }
};

module.exports = {
  getBookingHistory,
  getAllBookingHistory,
  createHistoryEntry,
  logBookingHistory,
  getUnifiedBookings,
  getBookingActivity,
  getBookingFullDetails,
  exportBookingsCSV,
  generateBookingInvoicePDF,
};
