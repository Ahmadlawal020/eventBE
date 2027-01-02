const { publicVenue, canReadPrivateVenue, withoutRetiredVenueHolds } = require("../../services/publicVenue.service");
const EventCenter = require("../../models/client/eventCenter.schema");
const User = require("../../models/client/user.schema");
const mongoose = require("mongoose");
const crypto = require("crypto");
const cloudinary = require("../../utils/cloudinary");
const CoOrganiserInvitation = require("../../models/client/coOrganiserInvitation.schema");
const {
  getEventCenterSettings,
  ownerMeetsPublishingRequirements,
  validateVenuePayload,
} = require("../../services/eventCenterSettings.service");
const {
  DEFAULT_TIME_ZONE,
  hasLocationCountry,
  isValidTimeZone,
  resolveTimeZoneFromLocation,
} = require("../../services/locationTimeZone");

// ===================== CREATE EVENT CENTER =====================
const createEventCenter = async (req, res) => {
  try {
    const sanitized = require("../../services/venueEditableFields.service").venueEditablePayload(req.body || {});
    const {
      isDraft,
      status: _ignoredStatus,
      expectedUpdatedAt: _ignoredExpectedUpdatedAt,
      yourSpace: _ignoredYourSpace,
      arrivalGuide: _ignoredArrivalGuide,
      ...fields
    } = sanitized;

    const settings = await getEventCenterSettings();
    const publishing = isDraft === false;
    const validationErrors = validateVenuePayload(req.body, settings, {
      publishing,
    });
    if (validationErrors.length) {
      return res.status(400).json({
        success: false,
        message: validationErrors.join("; "),
      });
    }
    const owner = publishing ? await User.findById(req.user.id) : null;
    const effectiveBookingSettings = fields.bookingSettings || settings.booking.defaultBookingMode;
    const defaultCurrency = settings.general.defaultCurrency || "NGN";
    const normalizedBasePrice = fields.basePrice
      ? {
          ...fields.basePrice,
          currency: fields.basePrice.currency || defaultCurrency,
        }
      : fields.basePrice;
    const normalizedWeekendPrice = fields.weekendPrice
      ? {
          ...fields.weekendPrice,
          currency: fields.weekendPrice.currency || normalizedBasePrice?.currency || defaultCurrency,
          ...(normalizedBasePrice?.unit ? { unit: normalizedBasePrice.unit } : {}),
        }
      : fields.weekendPrice;

    const paymentTerms = { bookingSettings: effectiveBookingSettings, basePrice: normalizedBasePrice };
    const canAutoPublish =
      publishing &&
      settings.publishing.autoPublishVerifiedOwners &&
      ownerMeetsPublishingRequirements(owner, settings, paymentTerms);

    const computedStatus = publishing
      ? canAutoPublish
        ? "LISTED"
        : "ACTION_REQUIRED"
      : "IN_PROGRESS";

    if (fields.timeZone !== undefined && !isValidTimeZone(fields.timeZone)) {
      return res.status(400).json({
        success: false,
        message: "Choose a valid IANA timezone.",
      });
    }
    const effectiveTimeZone = hasLocationCountry(fields.location)
      ? resolveTimeZoneFromLocation(fields.location)
      : isValidTimeZone(fields.timeZone)
        ? fields.timeZone.trim()
        : DEFAULT_TIME_ZONE;

    const centerId = new mongoose.Types.ObjectId();

    const savedCenter = await mongoose.connection.transaction(async session => {
      // Construct inside the transaction callback so Mongoose keeps isNew: true
      // if MongoDB retries the transaction after a transient error.
      const newCenter = new EventCenter({
        _id: centerId,
        ...fields,
        timeZone: effectiveTimeZone,
        bookingSettings: effectiveBookingSettings,
        basePrice: normalizedBasePrice,
        ...(normalizedWeekendPrice ? { weekendPrice: normalizedWeekendPrice } : {}),
        status: computedStatus,
        createdBy: req.user.id,
      });
      await require("../../services/venueMedia.service").attachVenueMedia(fields.images, null, centerId, req.user.id, session);
      if ((fields.availability?.unavailableDates || []).length || (fields.availability?.unavailableSlots || []).length) throw Object.assign(new Error("Save the venue draft before adding bookings."), { status: 400 });
      const created = await newCenter.save({ session });
      const { recordVenueActivity } = require("../../services/recordAudit.service");
      await recordVenueActivity({
        eventCenter: created,
        organiser: req.user.id,
        action: "VENUE_CREATED",
        actorId: req.user.id,
        actorRole: "ORGANISER",
        summary: `Created event center "${created.venueName || "Untitled venue"}" (${created.status}).`,
        newValue: { status: created.status, bookingSettings: created.bookingSettings },
        req,
        session,
      });
      if (created.status === "LISTED") {
        await recordVenueActivity({
          eventCenter: created,
          organiser: req.user.id,
          action: "VENUE_PUBLISHED",
          actorId: req.user.id,
          actorRole: "ORGANISER",
          summary: `Published event center "${created.venueName || "Untitled venue"}" live.`,
          newValue: { status: "LISTED" },
          req,
          session,
        });
      }
      return created;
    });

    res.status(201).json({
      success: true,
      message: "Event Center created successfully",
      data: savedCenter,
    });
  } catch (err) {
    console.error("[CREATE EVENT CENTER]", err);
    res.status(err.status || 500).json({ success: false, message: err.status ? err.message : "Server error" });
  }
};

// ===================== GET ALL EVENT CENTERS =====================
const getEventCenters = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));
    const skip = (page - 1) * limit;

    const publicFilter = {
      status: "LISTED",
      archivedAt: null,
      "moderation.status": { $nin: ["UNLISTED", "CANCELLED"] },
    };
    const [centers, total] = await Promise.all([
      EventCenter.find(publicFilter)
        .populate("createdBy", "firstName surname preferredFirstName email")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      EventCenter.countDocuments(publicFilter),
    ]);

    res.json({
      success: true,
      message: "Event Centers fetched successfully",
      data: centers.map(publicVenue),
      pagination: { total, page, limit, pages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error("[GET EVENT CENTERS]", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// ===================== GET SINGLE EVENT CENTER BY ID =====================
const getEventCenterById = async (req, res) => {
  const { id } = req.params;

  try {
    const center = await EventCenter.findById(id)
      .populate(
        "createdBy",
        "firstName surname preferredFirstName email profilePicture isIdentityVerified isPhoneVerified",
      )
      .populate("coOrganisers", "firstName surname preferredFirstName email profilePicture")
      .populate("staff", "firstName surname preferredFirstName email profilePicture");

    if (!center)
      return res
        .status(404)
        .json({ success: false, message: "Event Center not found" });

    if (!require("../../services/listingVisibility").canViewListing(center, req.user)) return res.status(404).json({ success: false, message: "Listing is not available." });

    const isPrivateReader = await canReadPrivateVenue(center, req.user);
    let data;
    if (isPrivateReader) {
      const base = withoutRetiredVenueHolds(center);
      const { getVenueBookingLockSummary } = require("../../services/listingBookingGuard.service");
      const bookingLock =
        typeof getVenueBookingLockSummary === "function"
          ? await getVenueBookingLockSummary(center)
          : undefined;
      data = bookingLock ? { ...base, bookingLock } : base;
    } else {
      data = publicVenue(center);
    }

    res.json({
      success: true,
      message: "Event Center fetched successfully",
      data,
    });
  } catch (err) {
    console.error("[GET EVENT CENTER BY ID]", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// ===================== GET MY DRAFT EVENT CENTERS =====================
const getMyDraftEventCenters = async (req, res) => {
  try {
    const drafts = await EventCenter.find({
      archivedAt: null,
      status: "IN_PROGRESS",
      $or: [{ createdBy: req.user.id }, { coOrganisers: req.user.id }],
    }).populate("createdBy", "firstName surname preferredFirstName email");

    res.json({
      success: true,
      message: "Your draft event centers fetched successfully",
      data: drafts,
    });
  } catch (err) {
    console.error("[GET MY DRAFT EVENT CENTERS]", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// ===================== DELETE EVENT CENTER =====================
const getEventCenterRemovalEligibility = async (req, res) => {
  try {
    const result = await require("../../services/venueLifecycle.service").getVenueRemovalEligibility(
      req.params.id,
      req.user.id,
    );
    res.json({
      success: true,
      data: {
        canRemove: result.canRemove,
        blockers: result.blockers,
      },
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode ? error.message : "Could not check removal eligibility.",
    });
  }
};

const deleteEventCenter = async (req, res) => {
  try {
    const result = await require("../../services/venueLifecycle.service").removeVenue(
      req.params.id,
      req.user.id,
      { reasons: req.body?.reasons },
    );
    if (result?.deleted) {
      res.json({
        success: true,
        deleted: true,
        message: "Draft event center deleted permanently.",
      });
      if (result.mediaCleanupQueued > 0 && process.env.NODE_ENV !== "test") {
        require("../../services/eventMedia.service").cleanupEventMedia().catch(() => {});
      }
      return;
    }
    res.json({
      success: true,
      archived: true,
      message: "Venue removed. Booking and financial records have been retained for compliance and disputes.",
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode ? error.message : "Could not remove venue.",
      ...(error.blockers ? { blockers: error.blockers } : {}),
    });
  }
};

// ===================== UPDATE EVENT CENTER (PATCH) =====================
const normalizeImagePositions = (images = []) =>
  images
    .sort((a, b) => a.position - b.position)
    .map((img, index) => ({
      // Read schema fields explicitly: spreading a Mongoose subdocument loses them.
      publicId: img.publicId,
      url: img.url,
      position: index,
    }));

const updateEventCenter = async (req, res) => {
  const { id } = req.params;

  if (!mongoose.Types.ObjectId.isValid(id))
    return res
      .status(400)
      .json({ success: false, message: "Invalid Event Center ID" });

  try {
    const prevCenter = await EventCenter.findById(id);
    if (!prevCenter)
      return res
        .status(404)
        .json({ success: false, message: "Event Center not found" });

    const editablePayload = require("../../services/venueEditableFields.service").venueEditablePayload(req.body);
    if (prevCenter.archivedAt) return res.status(409).json({ message: "Archived venues cannot be edited." });
    if (
      (editablePayload.status === "IN_PROGRESS" || req.body?.isDraft === true) &&
      prevCenter.status !== "IN_PROGRESS"
    ) {
      return res.status(409).json({
        success: false,
        message: "Published event centers cannot return to draft. Unlist the venue instead.",
      });
    }

    // Permission check: co-organisers need MANAGE_LISTING, staff need MANAGE_CALENDAR (or ALL_ACCESS)
    const isOwner = prevCenter.createdBy?.toString() === req.user.id;
    let isCalendarOnlyStaff = false;

    if (!isOwner) {
      let hasAccess = false;

      // 1. Check Co-Organiser permissions
      const coOrganiserInvite = await CoOrganiserInvitation.findOne({
        coOrganiser: req.user.id,
        host: prevCenter.createdBy,
        status: "ACCEPTED",
        "listings.listingId": id,
      }).lean();
      const coOrganiserPerms = coOrganiserInvite?.permissions || [];
      if (
        coOrganiserPerms.includes("MANAGE_LISTING") ||
        coOrganiserPerms.includes("ALL_ACCESS")
      ) {
        hasAccess = true;
      } else if (coOrganiserPerms.includes("MANAGE_CALENDAR")) {
        hasAccess = true; isCalendarOnlyStaff = true;
      }

      // 2. Check Staff permissions if not a co-organiser
      if (!hasAccess) {
        const StaffInvitation = require("../../models/client/staffInvitation.schema");
        const staffInvite = await StaffInvitation.findOne({
          staff: req.user.id,
          organiser: prevCenter.createdBy,
          status: "ACCEPTED",
          "listings.listingId": id,
        }).lean();
        const staffPerms = staffInvite?.permissions || [];

        if (staffPerms.includes("ALL_ACCESS")) {
          hasAccess = true;
        } else if (staffPerms.includes("MANAGE_CALENDAR")) {
          hasAccess = true;
          isCalendarOnlyStaff = true;
        }
      }

      if (!hasAccess) {
        return res.status(403).json({
          success: false,
          message: "You do not have permission to manage this listing",
        });
      }
    }

    // Restrict staff with MANAGE_CALENDAR to only availability-related fields
    let updatePayload;
    if (isCalendarOnlyStaff) {
      const allowedFields = ["availability"];
      updatePayload = {};
      for (const key of allowedFields) {
        if (req.body[key] !== undefined) updatePayload[key] = req.body[key];
      }
      if (Object.keys(updatePayload).length === 0) {
        return res.status(400).json({
          success: false,
          message: "Staff with calendar access can only update availability",
        });
      }
      const { hasVenuePermission } = require("../../services/venueAccess.service");
      const canEditCustomPrices = await hasVenuePermission(req.user.id, prevCenter, ["VIEW_FINANCES", "MANAGE_LISTING"]);
      if (
        !canEditCustomPrices &&
        updatePayload.availability?.customPrices !== undefined &&
        JSON.stringify(updatePayload.availability.customPrices) !==
          JSON.stringify(prevCenter.availability?.customPrices || [])
      ) {
        return res.status(403).json({
          success: false,
          message: "Finance or listing management permission is required to modify custom date pricing.",
        });
      }
    } else {
      updatePayload = editablePayload;
    }

    const expectedUpdatedAt = req.body.expectedUpdatedAt;
    delete updatePayload.expectedUpdatedAt;
    delete updatePayload.updatedAt;
    delete updatePayload.__v;
    delete updatePayload.priceHistory;
    if (updatePayload.timeZone !== undefined && !isValidTimeZone(updatePayload.timeZone)) {
      return res.status(400).json({
        success: false,
        message: "Choose a valid IANA timezone.",
      });
    }
    if (updatePayload.location) {
      const prevLoc = prevCenter.location?.toObject
        ? prevCenter.location.toObject()
        : prevCenter.location || {};
      const mergedLocation = {
        ...prevLoc,
        ...updatePayload.location,
        coordinates: {
          ...(prevLoc.coordinates || {}),
          ...(updatePayload.location.coordinates || {}),
        },
      };
      if (hasLocationCountry(mergedLocation)) {
        updatePayload.timeZone = resolveTimeZoneFromLocation(mergedLocation);
      }
    } else if (!prevCenter.timeZone && !updatePayload.timeZone && hasLocationCountry(prevCenter.location)) {
      updatePayload.timeZone = resolveTimeZoneFromLocation(prevCenter.location);
    }
    if (Object.prototype.hasOwnProperty.call(updatePayload, "cancellationPolicy")) {
      updatePayload.cancellationPolicy = require("../../services/venuePolicyUpdate.service").mergePolicyUpdate(prevCenter, updatePayload.cancellationPolicy, expectedUpdatedAt);
    }
    if (updatePayload.availability && prevCenter.updatedAt &&
        (!expectedUpdatedAt || new Date(expectedUpdatedAt).getTime() !== new Date(prevCenter.updatedAt).getTime())) {
      return res.status(409).json({ success: false, message: "The calendar changed. Refresh it before saving your changes." });
    }
    // Platform reservations are server-owned and cannot be removed by a calendar save.
    if (updatePayload.availability) for (const field of ["unavailableDates", "unavailableSlots"]) {
      if (updatePayload.availability[field]) updatePayload.availability[field] = [
        ...updatePayload.availability[field].filter(entry => entry.type !== "BOOKED" && !entry.holdId).map(entry => { const clean = { ...entry }; delete clean.holdExpiresAt; delete clean.pendingCheckout; return clean; }),
        ...(prevCenter.availability?.[field] || []).filter(entry => entry.type === "BOOKED" && !entry.holdId),
      ];
    }

    // ===== Price unit consistency synchronization =====
    if (updatePayload.basePrice && updatePayload.basePrice.unit) {
      const newUnit = updatePayload.basePrice.unit;
      if (updatePayload.weekendPrice) {
        updatePayload.weekendPrice.unit = newUnit;
      } else if (prevCenter.weekendPrice) {
        updatePayload.weekendPrice = {
          amount: prevCenter.weekendPrice.amount,
          currency: prevCenter.weekendPrice.currency,
          feeMode: prevCenter.weekendPrice.feeMode,
          minDuration: prevCenter.weekendPrice.minDuration,
          unit: newUnit,
        };
      }
    } else if (updatePayload.weekendPrice) {
      const targetUnit = prevCenter.basePrice?.unit;
      if (targetUnit) {
        updatePayload.weekendPrice.unit = targetUnit;
      }
    }

    // ===== Record historical rates before base/weekend price changes =====
    if (
      prevCenter.status !== "IN_PROGRESS" &&
      (updatePayload.basePrice || updatePayload.weekendPrice)
    ) {
      const prevBaseAmount = prevCenter.basePrice?.amount;
      const prevWeekendAmount = prevCenter.weekendPrice?.amount;
      const prevCurrency =
        prevCenter.basePrice?.currency || prevCenter.weekendPrice?.currency;
      const nextBaseAmount = updatePayload.basePrice?.amount ?? prevBaseAmount;
      const nextWeekendAmount =
        updatePayload.weekendPrice?.amount ?? prevWeekendAmount;
      const nextCurrency =
        updatePayload.basePrice?.currency ??
        updatePayload.weekendPrice?.currency ??
        prevCurrency;

      const priceChanged =
        (prevBaseAmount != null && nextBaseAmount !== prevBaseAmount) ||
        (prevWeekendAmount != null && nextWeekendAmount !== prevWeekendAmount) ||
        (prevBaseAmount != null &&
          prevWeekendAmount == null &&
          nextWeekendAmount != null) ||
        (Boolean(prevCurrency) &&
          Boolean(nextCurrency) &&
          nextCurrency !== prevCurrency);

      if (priceChanged) {
        const existingHistory = Array.isArray(prevCenter.priceHistory)
          ? prevCenter.priceHistory.map((entry) =>
              typeof entry.toObject === "function" ? entry.toObject() : entry,
            )
          : [];
        updatePayload.priceHistory = [
          ...existingHistory,
          {
            effectiveUntil: new Date(),
            basePrice: prevBaseAmount,
            weekendPrice: prevWeekendAmount,
            currency: prevCurrency,
            updatedBy: req.user.id,
          },
        ];
      }
    }

    // ===== Image handling =====
    if (Array.isArray(updatePayload.images)) {
      const existingImages = prevCenter.images || [];
      const incomingImages = updatePayload.images;

      // Filter out existing images that are being "replaced" or "re-sent"
      const incomingPublicIds = new Set(
        incomingImages.map((img) => img.publicId),
      );
      const filteredExisting = existingImages.filter(
        (img) => !incomingPublicIds.has(img.publicId),
      );

      const nextPosition =
        filteredExisting.length > 0
          ? Math.max(...filteredExisting.map((img) => img.position)) + 1
          : 0;

      const newImages = incomingImages.map((img, index) => ({
        publicId: img.publicId,
        url: img.url,
        position: nextPosition + index,
      }));

      updatePayload.images = normalizeImagePositions([
        ...filteredExisting,
        ...newImages,
      ]);
    }

    // ===== Manual booking validation =====
    if (updatePayload.availability?.unavailableDates || updatePayload.availability?.unavailableSlots) {
      const existingBooked = [
        ...(prevCenter.availability?.unavailableDates || []),
        ...(prevCenter.availability?.unavailableSlots || []),
      ].filter((d) => d && typeof d === "object" && d.type === "BOOKED");
      const newDates = [
        ...(updatePayload.availability.unavailableDates || []),
        ...(updatePayload.availability.unavailableSlots || []),
      ];
      const errors = [];
      const entryDurationMinutes = (entry) => {
        if (entry?.startTime && entry?.endTime) {
          const toMin = (t, isEnd) => {
            if (isEnd && (t === "00:00" || t === "24:00")) return 1440;
            const [h = 0, m = 0] = String(t).split(":").map(Number);
            return h * 60 + m;
          };
          return Math.max(0, toMin(entry.endTime, true) - toMin(entry.startTime, false));
        }
        return entry?.startTime ? 60 : 1440;
      };
      const prevManualDuration = new Map();
      const prevManualPrice = new Map();
      for (const entry of [
        ...(prevCenter.availability?.unavailableDates || []),
        ...(prevCenter.availability?.unavailableSlots || []),
      ]) {
        if (entry?.type === "MANUAL" && entry.bookingId) {
          const bid = String(entry.bookingId);
          prevManualDuration.set(bid, (prevManualDuration.get(bid) || 0) + entryDurationMinutes(entry));
          if (!prevManualPrice.has(bid) && entry.totalPrice != null) {
            prevManualPrice.set(bid, entry.totalPrice);
          }
        }
      }
      const nextManualDuration = new Map();
      for (const entry of newDates) {
        if (entry?.type === "MANUAL" && entry.bookingId) {
          const bid = String(entry.bookingId);
          nextManualDuration.set(bid, (nextManualDuration.get(bid) || 0) + entryDurationMinutes(entry));
        }
      }
      const manualIds = [...new Set(newDates.filter(entry => entry?.type === "MANUAL" && entry.bookingId).map(entry => String(entry.bookingId)))];
      const ledgers = manualIds.length ? await require("../../models/client/bookingOperations.schema").find({ eventCenter: id, bookingId: { $in: manualIds } }).lean() : [];
      // Recorded collections can only change through the finance-authorized ledger API.
      for (const entry of newDates) {
        if (entry?.type !== "MANUAL") continue;
        const bid = String(entry.bookingId);
        const ledger = ledgers.find(record => record.bookingId === bid);
        if (!ledger) continue;
        const isShrinking = (prevManualDuration.get(bid) || 0) > (nextManualDuration.get(bid) || 0);
        const summary = require("../../services/bookingOperations.service").paymentSummary({ totalPrice: { amount: entry.totalPrice } }, ledger);
        const targetMinor = Math.round(Number(entry.totalPrice || 0) * 100);
        const balanceMinor = Math.max(0, targetMinor - summary.paidMinor);
        const prevAgreed = ledger.agreedPrice?.amount ?? prevManualPrice.get(bid);
        if (!ledger.rescheduleAdjustment && !isShrinking && targetMinor < summary.paidMinor && (!ledger.partialCancellationAdjustment || entry.totalPrice < prevAgreed)) errors.push("The agreed price cannot be lower than recorded payments. Record a refund first.");
        entry.depositAmount = summary.paidMinor / 100;
        entry.paymentStatus = balanceMinor === 0 ? "paid" : summary.paidMinor > 0 ? "partially_paid" : "pending";
      }

      const venueTz = require("../../services/locationTimeZone").resolveVenueTimeZone(prevCenter);
      const attendanceSvc = require("../../services/bookingAttendance.service");
      const toDateKey = (val) => {
        if (typeof attendanceSvc?.dayOf === "function") return attendanceSvc.dayOf(val, venueTz);
        return typeof val === "string" && /^\d{4}-\d{2}-\d{2}/.test(val)
          ? val.slice(0, 10)
          : new Date(val).toISOString().slice(0, 10);
      };

      for (let i = 0; i < newDates.length; i++) {
        const entry = newDates[i];
        if (!entry || typeof entry !== "object" || entry.type !== "MANUAL") continue;

        // Preserve the shared ID used by calendar grouping and booking history.
        if (!entry.bookingId) {
          entry.bookingId = `manual-${crypto.randomBytes(8).toString("hex")}`;
        }

        // Required fields
        if (
          !entry.clientName ||
          typeof entry.clientName !== "string" ||
          !entry.clientName.trim()
        ) {
          errors.push(`Entry ${i + 1}: clientName is required`);
        }
        if (
          entry.totalPrice == null ||
          typeof entry.totalPrice !== "number" ||
          entry.totalPrice <= 0
        ) {
          errors.push(`Entry ${i + 1}: totalPrice must be a positive number`);
        }

        // Conflict detection against existing BOOKED entries
        if (Number.isNaN(new Date(entry.date).getTime())) {
          errors.push(`Entry ${i + 1}: a valid date is required`);
          continue;
        }
        const isSlot = entry.startTime !== undefined || entry.endTime !== undefined;
        const normalizedEntryEnd = entry.endTime === "00:00" ? "24:00" : entry.endTime;
        if (isSlot && (!/^([01]\d|2[0-3]):[0-5]\d$/.test(entry.startTime) ||
            !/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/.test(normalizedEntryEnd) ||
            entry.startTime >= normalizedEntryEnd)) {
          errors.push(`Entry ${i + 1}: a valid time range is required`);
          continue;
        }
        const entryDateKey = toDateKey(entry.date);
        const hasConflict = existingBooked.some((booked) => {
          const bookedDateKey = toDateKey(booked.date);
          if (bookedDateKey !== entryDateKey) return false;
          if (!isSlot || !booked.startTime || !booked.endTime) return true;
          const normalizedBookedEnd = booked.endTime === "00:00" ? "24:00" : booked.endTime;
          return entry.startTime < normalizedBookedEnd && normalizedEntryEnd > booked.startTime;
        });
        if (hasConflict) {
          errors.push(
            `Entry ${i + 1}: date ${entryDateKey} conflicts with an existing platform booking`,
          );
        }
      }

      const combined = [
        ...(updatePayload.availability.unavailableDates || prevCenter.availability?.unavailableDates || []),
        ...(updatePayload.availability.unavailableSlots || prevCenter.availability?.unavailableSlots || []),
      ];
      for (let i = 0; i < combined.length; i++) for (let j = i + 1; j < combined.length; j++) {
        const a = combined[i], b = combined[j];
        if (Number.isNaN(new Date(a.date).getTime()) || Number.isNaN(new Date(b.date).getTime())) continue;
        if (a.type === "BOOKED" && b.type === "BOOKED") continue;
        if (a.bookingId && a.bookingId === b.bookingId) continue;
        if (toDateKey(a.date) !== toDateKey(b.date)) continue;
        if (!a.startTime || !b.startTime || (a.startTime < (b.endTime === "00:00" ? "24:00" : b.endTime) && b.startTime < (a.endTime === "00:00" ? "24:00" : a.endTime))) {
          errors.push("A selected date or time overlaps another booking or blocked period.");
        }
      }

      if (errors.length > 0) {
        console.error(`[UPDATE EVENT CENTER 400] manual booking errors:`, errors);
        return res
          .status(400)
          .json({ success: false, message: errors.join("; ") });
      }
    }

    // ===== Availability atomic update =====
    if (updatePayload.availability) {
      const prevAvail =
        prevCenter.availability && typeof prevCenter.availability.toObject === "function"
          ? prevCenter.availability.toObject()
          : prevCenter.availability || {};
      const avail = updatePayload.availability;
      updatePayload.availability = {
        ...prevAvail,
        ...avail,
      };
    }

    // ===== Location atomic update =====
    if (updatePayload.location) {
      const loc = updatePayload.location;
      updatePayload.location = {
        addressString: loc.addressString ?? prevCenter.location?.addressString,
        street: loc.street ?? prevCenter.location?.street,
        flat: loc.flat ?? prevCenter.location?.flat,
        city: loc.city ?? prevCenter.location?.city,
        area: loc.area ?? prevCenter.location?.area,
        postcode: loc.postcode ?? prevCenter.location?.postcode,
        country: loc.country ?? prevCenter.location?.country,
        countryCode: loc.countryCode ?? prevCenter.location?.countryCode,
        building: loc.building ?? prevCenter.location?.building,
        locality: loc.locality ?? prevCenter.location?.locality,
        district: loc.district ?? prevCenter.location?.district,
        coordinates: {
          latitude:
            loc.coordinates?.latitude ??
            prevCenter.location?.coordinates?.latitude,
          longitude:
            loc.coordinates?.longitude ??
            prevCenter.location?.coordinates?.longitude,
        },
      };
    }

    const settings = await getEventCenterSettings();
    const publishing =
      updatePayload.isDraft === false || ["LISTED", "ACTION_REQUIRED"].includes(updatePayload.status);
    const candidatePayload = {
      ...prevCenter.toObject(),
      ...updatePayload,
      location: updatePayload.location || prevCenter.location,
      basePrice: updatePayload.basePrice || prevCenter.basePrice,
      images: updatePayload.images || prevCenter.images,
      safety: updatePayload.safety || prevCenter.safety,
    };
    const validationErrors = validateVenuePayload(candidatePayload, settings, {
      publishing,
      requireComplete: publishing || (prevCenter.status === "LISTED" && updatePayload.location !== undefined),
      isListed: prevCenter.status === "LISTED" && updatePayload.status !== "UNLISTED",
      existing: true,
      changes: updatePayload,
    });
    if (validationErrors.length) {
      console.error(`[UPDATE EVENT CENTER 400] validationErrors:`, validationErrors);
      return res.status(400).json({
        success: false,
        message: validationErrors.join("; "),
      });
    }

    if (prevCenter.status === "LISTED" && updatePayload.status === undefined && updatePayload.isDraft === undefined) {
      const owner = await User.findById(prevCenter.createdBy);
      if (!ownerMeetsPublishingRequirements(owner, settings, candidatePayload)) updatePayload.status = "ACTION_REQUIRED";
    }
    // Handle status transition if isDraft: false is passed (legacy/intent)
    if (updatePayload.isDraft === false) {
      const user = await User.findById(prevCenter.createdBy);
      const canAutoPublish =
        settings.publishing.autoPublishVerifiedOwners &&
        ownerMeetsPublishingRequirements(user, settings, candidatePayload);
      updatePayload.status = canAutoPublish ? "LISTED" : "ACTION_REQUIRED";

      // Clean up legacy field if present in payload
      delete updatePayload.isDraft;
    } else if (
      updatePayload.status === "LISTED" ||
      updatePayload.status === "ACTION_REQUIRED"
    ) {
      // Explicit status update from frontend (new logic)
      const user = await User.findById(prevCenter.createdBy);
      const canAutoPublish =
        settings.publishing.autoPublishVerifiedOwners &&
        ownerMeetsPublishingRequirements(user, settings, candidatePayload);
      updatePayload.status = canAutoPublish ? "LISTED" : "ACTION_REQUIRED";
    }

    const updatedCenter = await require("../../services/venueCalendarMutation.service").commitVenueUpdate(id, updatePayload, prevCenter.updatedAt, req.user.id, {
      scheduleOverrideToken: req.body.scheduleOverrideToken,
      clearPartialBlockedSlots: req.body.clearPartialBlockedSlots,
      reason: typeof req.body.calendarChangeReason === "string" ? req.body.calendarChangeReason.trim().slice(0, 1000) : undefined,
    });
    if (!updatedCenter && updatePayload.availability) return res.status(409).json({ success: false, message: "The calendar changed while saving. Refresh and try again." });

    if (!updatedCenter) return res.status(409).json({ success: false, message: "A moderator must restore this listing before its status can change." });
    res.json({
      success: true,
      message: "Event Center updated successfully",
      data: updatedCenter,
    });
  } catch (err) {
    console.error(`[UPDATE EVENT CENTER CATCH]: status=${err.status} name=${err.name} message=${err.message}`, err);
    if (err.status || err.name === "ValidationError" || err.name === "CastError") {
      return res.status(err.status || 400).json({
        success: false,
        message: err.message,
        ...(err.code ? { code: err.code } : {}),
        ...(err.code === "SCHEDULE_REVIEW_REQUIRED" ? { warnings: err.warnings, reviewToken: err.reviewToken } : {}),
      });
    }
    console.error("[UPDATE EVENT CENTER]", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// ===================== IMAGE MANAGEMENT =====================
const imageAction = remove => async (req, res) => {
  try {
    const data = await require("../../services/venueMedia.service").changeImages(req.params.id, req.user.id, req.body, remove);
    return res.json({ success: true, message: remove ? "Photo removed." : "Photo order updated.", data, updatedAt: data?.updatedAt });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.status ? error.message : "Could not update venue photos." });
  }
};
const deleteEventCenterImage = imageAction(true);
const reorderEventCenterImages = imageAction(false);

// ===================== GET MY EVENT CENTERS =====================
const getMyEventCenters = async (req, res) => {
  try {
    await syncUserEventCenters(req.user.id);

    const centers = await EventCenter.find({
      archivedAt: null,
      $or: [{ createdBy: req.user.id }, { coOrganisers: req.user.id }],
      status: { $in: ["LISTED", "ACTION_REQUIRED", "UNLISTED"] },
    }).populate("createdBy", "firstName surname preferredFirstName email");

    res.json({
      success: true,
      message: "Your event centers fetched successfully",
      data: centers,
    });
  } catch (err) {
    console.error("[GET MY EVENT CENTERS]", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// ===================== GET PERSONAL EVENT CENTER LISTINGS =====================
const getPersonalEventCenterListings = async (req, res) => {
  try {
    if (!req.user?.id)
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });

    // Make sure event centers reflect current user verification status before serving
    await syncUserEventCenters(req.user.id);

    const centers = await EventCenter.find({
      archivedAt: null,
      $or: [{ createdBy: req.user.id }, { coOrganisers: req.user.id }],
    })
      .select({
        venueName: 1,
        images: 1,
        status: 1,
        venueType: 1,
        location: 1,
        createdAt: 1,
        createdBy: 1,
      })
      .sort({ createdAt: -1 });

    const userId = req.user.id;
    const formattedCenters = centers.map((center) => {
      const obj = center.toJSON();
      return {
        _id: obj._id,
        venueName: obj.venueName,
        status: obj.status,
        venueType: obj.venueType,
        location: obj.location || null,
        images: obj.images || [],
        createdAt: obj.createdAt,
        isCoOrganiser: obj.createdBy?.toString() !== userId,
      };
    });

    res.json({
      success: true,
      message: "Published event center listings fetched successfully",
      data: formattedCenters,
    });
  } catch (err) {
    console.error("[GET PERSONAL EVENT CENTER LISTINGS]", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// ===================== PRICING UNIT SWITCH PREVIEW =====================
const getPricingUnitSwitchPreview = async (req, res) => {
  try {
    const data = await require("../../services/venuePricingUnitSwitch.service").previewPricingUnitSwitch(
      req.params.id,
      req.query.targetUnit,
      req.user.id,
    );
    return res.json({ success: true, data });
  } catch (error) {
    return res.status(error.status || error.statusCode || 500).json({
      success: false,
      message:
        error.status || error.statusCode
          ? error.message
          : "Could not preview pricing unit switch.",
    });
  }
};

// ===================== SYNC EVENT CENTERS ON VERIFICATION =====================
const syncUserEventCenters = async (userId, { throwOnError = false } = {}) => {
  try {
    const [user, settings] = await Promise.all([
      User.findById(userId),
      getEventCenterSettings(),
    ]);
    if (!user) return;

    const candidates = await EventCenter.find({ createdBy: userId, archivedAt: null, status: { $in: ["ACTION_REQUIRED", "LISTED"] } }).lean();
    for (const venue of candidates) {
      const ready = ownerMeetsPublishingRequirements(user, settings, venue);
      const shouldRevokeVerification =
        !user.isIdentityVerified && venue.munasabaVerification?.status === "VERIFIED";
      if (!ready && venue.status === "LISTED") {
        const now = new Date();
        const update = shouldRevokeVerification
          ? {
              $set: {
                status: "ACTION_REQUIRED",
                "munasabaVerification.status": "REVOKED",
                "munasabaVerification.revokedAt": now,
                "munasabaVerification.revocationReason":
                  "Organiser KYC verification was revoked or rejected",
              },
              $push: {
                "munasabaVerification.history": {
                  action: "REVOKE",
                  previousStatus: "VERIFIED",
                  nextStatus: "REVOKED",
                  reason: "Organiser KYC verification was revoked or rejected",
                  actorModel: "Staff",
                  createdAt: now,
                },
              },
            }
          : { $set: { status: "ACTION_REQUIRED" } };
        await EventCenter.updateOne({ _id: venue._id, status: "LISTED", updatedAt: venue.updatedAt }, update);
      } else if (shouldRevokeVerification) {
        const now = new Date();
        await EventCenter.updateOne(
          { _id: venue._id, updatedAt: venue.updatedAt },
          {
            $set: {
              "munasabaVerification.status": "REVOKED",
              "munasabaVerification.revokedAt": now,
              "munasabaVerification.revocationReason":
                "Organiser KYC verification was revoked or rejected",
            },
            $push: {
              "munasabaVerification.history": {
                action: "REVOKE",
                previousStatus: "VERIFIED",
                nextStatus: "REVOKED",
                reason: "Organiser KYC verification was revoked or rejected",
                actorModel: "Staff",
                createdAt: now,
              },
            },
          },
        );
      } else if (ready && venue.status === "ACTION_REQUIRED" && settings.publishing.autoPublishVerifiedOwners) {
        if (validateVenuePayload(venue, settings, { publishing: true, requireComplete: true }).length) continue;
        await EventCenter.updateOne({ _id: venue._id, status: "ACTION_REQUIRED", updatedAt: venue.updatedAt }, { $set: { status: "LISTED" } });
      }
    }
  } catch (err) {
    console.error("[SYNC USER EVENT CENTERS]", err);
    if (throwOnError) throw err;
  }
};

module.exports = {
  createEventCenter,
  getEventCenters,
  getEventCenterById,
  getMyDraftEventCenters,
  updateEventCenter,
  getEventCenterRemovalEligibility,
  getPricingUnitSwitchPreview,
  deleteEventCenter,
  deleteEventCenterImage,
  reorderEventCenterImages,
  getMyEventCenters,
  getPersonalEventCenterListings,
  syncUserEventCenters,
};
