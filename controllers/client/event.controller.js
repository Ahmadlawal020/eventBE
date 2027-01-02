const { EVENT_FIELDS, prepareListingPatch } = require("../../utils/listingPatch");
const Event = require("../../models/client/event.schema");
const User = require("../../models/client/user.schema");
const Ticket = require("../../models/client/eventTicketType.schema");
const mongoose = require("mongoose");
const CoOrganiserInvitation = require("../../models/client/coOrganiserInvitation.schema");
const cloudinary = require("../../utils/cloudinary");
const {
  applyGuidanceDefaults,
  getEffectiveEventSettings: getEventSettings,
  normalizeTicketGuide,
  normalizeEventCancellationPolicy,
  organiserMeetsPublishingRequirements,
  validateEventPayload,
} = require("../../services/eventSettings.service");
const {
  realignTicketSalesWindows,
  reopenExpiredTicketSalesWindows,
} = require("../../services/ticketSalesWindow.service");
const {
  DEFAULT_TIME_ZONE,
  hasLocationCountry,
  resolveEventTimeZone,
  resolveTimeZoneFromLocation,
} = require("../../services/locationTimeZone");


async function canManageEventListing(event, userId) {
  if (String(event.createdBy) === String(userId)) return true;
  return Boolean(await CoOrganiserInvitation.findOne({
    coOrganiser: userId, host: event.createdBy, status: "ACCEPTED", "listings.listingId": event._id,
    permissions: { $in: ["MANAGE_LISTING", "ALL_ACCESS"] },
  }).lean());
}

// 📌 Create Event
const createEvent = async (req, res) => {
  const {
    title,
    shortDescription,
    description,
    images,
    highlights,
    amenities,
    eventType,
    ageRestriction,
    schedule,
    location,
    capacity,
    isDraft,
    safety,
    safetyConsiderations,
    ticketGuide,
    cancellationRefundProcess,
    cancellationRefundTimeline,
    cancellationRefundMinDays,
    cancellationRefundDays,
    arrivalGuide,
    performers,
    entry,
  } = req.body;

  try {
    const settings = await getEventSettings();
    const payload = normalizeEventCancellationPolicy(applyGuidanceDefaults(
      {
        title,
        shortDescription,
        description,
        images,
        highlights,
        amenities,
        eventType,
        ageRestriction,
        schedule,
        location,
        capacity,
        isDraft,
        safety,
        safetyConsiderations,
        ticketGuide,
        ...(cancellationRefundProcess !== undefined ? { cancellationRefundProcess } : {}),
        ...(cancellationRefundTimeline !== undefined ? { cancellationRefundTimeline } : {}),
        ...(cancellationRefundMinDays !== undefined ? { cancellationRefundMinDays } : {}),
        ...(cancellationRefundDays !== undefined ? { cancellationRefundDays } : {}),
        arrivalGuide,
        performers,
        entry,
      },
      settings,
    ));
    payload.ticketGuide = normalizeTicketGuide(payload.ticketGuide);
    const validationErrors = validateEventPayload(payload, settings, {
      publishing: isDraft === false,
    });
    if (validationErrors.length) {
      return res.status(400).json({
        success: false,
        message: validationErrors[0],
        errors: validationErrors,
      });
    }

    let status = "IN_PROGRESS";
    if (isDraft === false) {
      const user = await User.findById(req.user.id).select(
        "isIdentityVerified isPhoneVerified vendorAccountCode bankDetails",
      );
      const canAutoPublish =
        settings.publishing.autoPublishVerifiedOrganisers &&
        organiserMeetsPublishingRequirements(user);
      status = canAutoPublish ? "LISTED" : "ACTION_REQUIRED";
    }

    const eventId = new mongoose.Types.ObjectId();

    const savedEvent = await mongoose.connection.transaction(async session => {
      // Construct inside the transaction callback so Mongoose keeps isNew: true
      // if MongoDB retries the transaction after a transient error.
      const newEvent = new Event({
        _id: eventId,
        title,
        shortDescription,
        description,
        images,
        highlights,
        amenities,
        eventType,
        ageRestriction,
        schedule: payload.schedule,
        location,
        capacity,
        status,
        createdBy: req.user.id,
        safety,
        safetyConsiderations,
        ticketGuide: payload.ticketGuide,
        cancellationRefundProcess: payload.cancellationRefundProcess,
        cancellationRefundTimeline: payload.cancellationRefundTimeline,
        cancellationRefundMinDays: payload.cancellationRefundMinDays,
        cancellationRefundDays: payload.cancellationRefundDays,
        arrivalGuide: payload.arrivalGuide,
        performers,
        entry,
      });
      if (images?.length || performers?.length) await require("../../services/eventMedia.service").attachMedia(
        { images, performers }, {}, eventId, req.user.id, session);
      const created = await newEvent.save({ session });
      const { recordEventActivity } = require("../../services/recordAudit.service");
      await recordEventActivity({
        event: created._id,
        eventDoc: created,
        organiser: req.user.id,
        action: "EVENT_CREATED",
        actorId: req.user.id,
        actorRole: "ORGANISER",
        summary: `Created event "${created.title || "Untitled event"}" (${created.status})`,
        newValue: { status: created.status, eventType: created.eventType },
        req,
        session,
      });
      if (created.status === "LISTED") {
        await recordEventActivity({
          event: created._id,
          eventDoc: created,
          organiser: req.user.id,
          action: "EVENT_PUBLISHED",
          actorId: req.user.id,
          actorRole: "ORGANISER",
          summary: `Published event "${created.title || "Untitled event"}" live`,
          newValue: { status: "LISTED" },
          req,
          session,
        });
      }
      return created;
    });

    res.status(201).json({
      success: true,
      message: "Event created successfully",
      data: savedEvent,
    });
  } catch (err) {
    console.error(err);
    if (err.status === 400 || err.name === "ValidationError" || err.name === "CastError") {
      return res.status(400).json({
        success: false,
        message: Object.values(err.errors || {})[0]?.message || err.message || "Invalid event",
      });
    }
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// 📋 Get All Events
const getEvents = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));
    const skip = (page - 1) * limit;

    const publicFilter = {
      status: "LISTED",
      "moderation.status": { $nin: ["UNLISTED", "CANCELLED"] },
    };
    const [events, total] = await Promise.all([
      Event.find(publicFilter)
        .populate("createdBy", "firstName surname preferredFirstName")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Event.countDocuments(publicFilter),
    ]);

    res.json({
      success: true,
      message: "Events fetched successfully",
      data: events,
      pagination: { total, page, limit, pages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// 📌 Get Single Event by ID
const getEventById = async (req, res) => {
  const { id } = req.params;

  try {
    const event = await Event.findById(id)
      .populate(
        "createdBy",
        "firstName surname preferredFirstName profilePicture isIdentityVerified isPhoneVerified",
      )
      .populate("coOrganisers", "firstName surname preferredFirstName profilePicture")
      .populate("staff", "firstName surname preferredFirstName profilePicture");
    if (!event)
      return res
        .status(404)
        .json({ success: false, message: "Event not found" });

    if (!require("../../services/listingVisibility").canViewListing(event, req.user)) return res.status(404).json({ success: false, message: "Listing is not available." });

    const viewerId = req.user?.id ? String(req.user.id) : "";
    const isTeamViewer = Boolean(
      viewerId &&
      (String(event.createdBy?._id || event.createdBy) === viewerId ||
        (event.coOrganisers || []).some((u) => String(u?._id || u) === viewerId) ||
        (event.staff || []).some((u) => String(u?._id || u) === viewerId)),
    );
    let responseData = event;
    if (isTeamViewer) {
      const { getEventBookingLockSummary } = require("../../services/listingBookingGuard.service");
      if (typeof getEventBookingLockSummary === "function") {
        const bookingLock = await getEventBookingLockSummary(event);
        const plain = typeof event.toObject === "function" ? event.toObject() : event;
        responseData = { ...plain, bookingLock };
      }
    }

    res.json({
      success: true,
      message: "Event fetched successfully",
      data: responseData,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// 📋 Get Draft Events for the Logged-in User
const getMyDraftEvents = async (req, res) => {
  try {
    const drafts = await Event.find({
      status: "IN_PROGRESS",
      $or: [{ createdBy: req.user.id }, { coOrganisers: req.user.id }],
    }).populate("createdBy", "firstName surname preferredFirstName");

    res.json({
      success: true,
      message: "Your draft events fetched successfully",
      data: drafts,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};
const normalizeImagePositions = (images = []) => {
  return images
    .sort((a, b) => a.position - b.position)
    .map((img, index) => ({
      // Mongoose subdocument properties are getters, not spreadable own fields.
      publicId: img.publicId,
      url: img.url,
      position: index,
    }));
};
/* ================================
   UPDATE EVENT (PATCH)
================================ */
const updateEvent = async (req, res) => {
  const { id } = req.params;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid event ID",
    });
  }

  try {
    const prevEvent = await Event.findById(id);
    if (!prevEvent) {
      return res.status(404).json({
        success: false,
        message: "Event not found",
      });
    }

    // Permission check: co-organisers need MANAGE_LISTING
    const isOwner = prevEvent.createdBy?.toString() === req.user.id;
    if (!isOwner) {
      const coOrganiserInvite = await CoOrganiserInvitation.findOne({
        coOrganiser: req.user.id,
        host: prevEvent.createdBy,
        status: "ACCEPTED",
        "listings.listingId": id,
      }).lean();
      const perms = coOrganiserInvite?.permissions || [];
      if (!perms.includes("MANAGE_LISTING") && !perms.includes("ALL_ACCESS")) {
        return res.status(403).json({
          success: false,
          message: "You do not have permission to manage this listing",
        });
      }
    }

    if (prevEvent.status === "CANCELLED") {
      return res.status(409).json({ success: false, message: "You can't update this field because the event has been cancelled." });
    }

    const policyEdit = ["cancellationRefundProcess", "cancellationRefundTimeline", "cancellationRefundMinDays", "cancellationRefundDays"].some(key => Object.hasOwn(req.body, key) || Object.hasOwn(req.body.ticketGuide || {}, key));
    if ((policyEdit || req.body.expectedUpdatedAt !== undefined) && (!req.body.expectedUpdatedAt || +new Date(req.body.expectedUpdatedAt) !== +new Date(prevEvent.updatedAt))) {
      return res.status(409).json({ success: false, message: "This event changed since you started editing. Reload the latest settings before saving." });
    }
    const updatePayload = normalizeEventCancellationPolicy(
      prepareListingPatch(req.body, EVENT_FIELDS, prevEvent.toObject()),
      prevEvent.toObject(),
    );
    delete updatePayload.previousTicketPolicy;
    delete updatePayload.expectedUpdatedAt;
    if (prevEvent.status === "CANCELLED" &&
      (updatePayload.status !== undefined || updatePayload.isDraft !== undefined)) {
      return res.status(409).json({ success: false, message: "A cancelled event cannot be relisted. Create a new event instead." });
    }
    const { occurrenceEnded, changeSchedule } = require("../../services/eventOccurrence.service");
    const ended = occurrenceEnded(prevEvent);
    if (ended && !updatePayload.schedule && (updatePayload.status !== undefined || updatePayload.isDraft !== undefined))
      return res.status(409).json({ success: false, message: "Choose new dates before reopening an ended event." });
    if (prevEvent.status === "CANCELLED" && updatePayload.schedule)
      return res.status(409).json({ success: false, message: "A cancelled event cannot be rescheduled." });
    if (updatePayload.status === "IN_PROGRESS" && prevEvent.status !== "IN_PROGRESS") {
      return res.status(409).json({ success: false, message: "Published events cannot return to draft. Unlist to stop sales, or use cancellation." });
    }
    const settings = await getEventSettings(prevEvent.managementLocation);

    /* ================================
       IMAGE POSITION MANAGEMENT
    ================================= */
    if (Array.isArray(updatePayload.images)) {
      const existingImages = prevEvent.images || [];
      const incomingImages = updatePayload.images;

      // Filter out existing images that are being "replaced" or "re-sent"
      const incomingPublicIds = new Set(
        incomingImages.map((img) => img.publicId),
      );
      const filteredExisting = existingImages.filter(
        (img) => !incomingPublicIds.has(img.publicId),
      );

      // Determine next available position
      const nextPosition =
        filteredExisting.length > 0
          ? Math.max(...filteredExisting.map((img) => img.position)) + 1
          : 0;

      // Assign positions to incoming images
      const newImages = incomingImages.map((img, index) => ({
        publicId: img.publicId,
        url: img.url,
        position: nextPosition + index,
      }));

      // Merge and normalize
      const mergedImages = normalizeImagePositions([
        ...filteredExisting,
        ...newImages,
      ]);

      updatePayload.images = mergedImages;
    }

    /* ================================
       LOCATION (ATOMIC UPDATE)
    ================================= */
    if (updatePayload.location) {
      const loc = updatePayload.location;

      updatePayload.location = {
        addressString: loc.addressString ?? prevEvent.location?.addressString,
        street: loc.street ?? prevEvent.location?.street,
        flat: loc.flat ?? prevEvent.location?.flat,
        city: loc.city ?? prevEvent.location?.city,
        area: loc.area ?? prevEvent.location?.area,
        postcode: loc.postcode ?? prevEvent.location?.postcode,
        country: loc.country ?? prevEvent.location?.country,
        countryCode: loc.countryCode ?? prevEvent.location?.countryCode,
        building: loc.building ?? prevEvent.location?.building,
        locality: loc.locality ?? prevEvent.location?.locality,
        district: loc.district ?? prevEvent.location?.district,
        coordinates: {
          latitude:
            loc.coordinates?.latitude ??
            prevEvent.location?.coordinates?.latitude,
          longitude:
            loc.coordinates?.longitude ??
            prevEvent.location?.coordinates?.longitude,
        },
      };

      if (hasLocationCountry(updatePayload.location)) {
        const prevSchedule = prevEvent.schedule?.toObject
          ? prevEvent.schedule.toObject()
          : prevEvent.schedule || {};
        updatePayload.schedule = {
          ...prevSchedule,
          ...(updatePayload.schedule || {}),
          timeZone: resolveTimeZoneFromLocation(updatePayload.location),
        };
      }
    } else if (
      updatePayload.schedule &&
      !updatePayload.schedule.timeZone &&
      hasLocationCountry(prevEvent.location)
    ) {
      updatePayload.schedule = {
        ...updatePayload.schedule,
        timeZone: resolveTimeZoneFromLocation(prevEvent.location),
      };
    }

    /* ================================
       TICKET GUIDE / TERMS & POLICY (NORMALIZATION)
    ================================= */
    if (updatePayload.ticketGuide) {
      updatePayload.ticketGuide = normalizeTicketGuide(updatePayload.ticketGuide);
    }

    const previousObject = prevEvent.toObject();
    const mergedPayload = { ...previousObject, ...updatePayload };
    const resubmittingCompletedEvent =
      ended &&
      updatePayload.schedule?.to &&
      new Date(updatePayload.schedule.to) > new Date();
    const validationErrors = validateEventPayload(mergedPayload, settings, {
      publishing:
        updatePayload.isDraft === false ||
        ["LISTED", "ACTION_REQUIRED"].includes(updatePayload.status) ||
        resubmittingCompletedEvent,
      requireComplete: updatePayload.isDraft === false ||
        ["LISTED", "ACTION_REQUIRED"].includes(updatePayload.status) ||
        resubmittingCompletedEvent ||
        (prevEvent.status === "LISTED" && !["IN_PROGRESS", "UNLISTED"].includes(updatePayload.status)),
      existing: true,
      changes: updatePayload,
    });
    if (validationErrors.length) {
      return res.status(400).json({
        success: false,
        message: validationErrors[0],
        errors: validationErrors,
      });
    }

    // Handle status transition
    if (updatePayload.isDraft === false) {
      const user = await User.findById(prevEvent.createdBy);
      const canAutoPublish =
        settings.publishing.autoPublishVerifiedOrganisers &&
        organiserMeetsPublishingRequirements(user);
      updatePayload.status = canAutoPublish ? "LISTED" : "ACTION_REQUIRED";

      delete updatePayload.isDraft;
    } else if (
      updatePayload.status === "LISTED" ||
      updatePayload.status === "ACTION_REQUIRED"
    ) {
      const user = await User.findById(prevEvent.createdBy);
      const canAutoPublish =
        settings.publishing.autoPublishVerifiedOrganisers &&
        organiserMeetsPublishingRequirements(user);
      updatePayload.status = canAutoPublish ? "LISTED" : "ACTION_REQUIRED";
    } else if (ended && updatePayload.schedule?.to) {
      const newToDate = new Date(updatePayload.schedule.to);
      if (newToDate > new Date()) {
        const user = await User.findById(prevEvent.createdBy);
        const canAutoPublish =
          settings.publishing.autoPublishVerifiedOrganisers &&
          organiserMeetsPublishingRequirements(user);
        updatePayload.status = canAutoPublish ? "LISTED" : "ACTION_REQUIRED";
      }
    }

    if (prevEvent.status === "LISTED" && updatePayload.status === undefined) {
      const owner = await User.findById(prevEvent.createdBy);
      if (!organiserMeetsPublishingRequirements(owner)) updatePayload.status = "ACTION_REQUIRED";
    }
    delete updatePayload.isDraft;
    let adjustedTicketCount = 0;
    let reopenedTicketCount = 0;
    let postCommitEventNotify = null;
    const updatedEvent = await mongoose.connection.transaction(async session => {
      const locked = await Event.findOneAndUpdate(
        { _id: id, status: prevEvent.status, updatedAt: prevEvent.updatedAt },
        { $inc: { saleVersion: 1 } }, { new: true, session });
      if (!locked) throw Object.assign(Error("This event changed. Refresh before saving."), { status: 409 });
      if (updatePayload.images || updatePayload.performers) await require("../../services/eventMedia.service").attachMedia(
        updatePayload, locked, id, req.user.id, session);
      if (updatePayload.schedule && await require("../../models/client/userEventTicket.schema").exists({ eventId: id, refundHold: true }).session(session))
        throw Object.assign(Error("Resolve tickets held for refund settlement before changing dates."), { status: 409 });
      const restarted = await changeSchedule(locked, updatePayload, req.body.previousTicketPolicy, session);
      const needsTicketGuardCheck =
        !restarted &&
        ["eventType", "location", "title", "arrivalGuide", "performers"].some((k) =>
          Object.hasOwn(updatePayload, k),
        );
      if (needsTicketGuardCheck) {
        const {
          findActiveEventTickets,
          evaluateEventPostBookingEdit,
        } = require("../../services/listingBookingGuard.service");
        if (typeof findActiveEventTickets === "function") {
          const activeTickets = await findActiveEventTickets(id, locked.occurrence || 0, session);
          if (activeTickets.length > 0) {
            const lockedObj = typeof locked.toObject === "function" ? locked.toObject() : locked;
            const guardResult = evaluateEventPostBookingEdit(
              lockedObj,
              { ...lockedObj, ...updatePayload },
              Object.keys(updatePayload),
            );
            if (guardResult.blockedReason) {
              throw Object.assign(Error(guardResult.blockedReason), {
                status: 409,
                code: guardResult.code || "ACTIVE_TICKETS_LOCK",
              });
            }
            if (guardResult.operationalChanges.length > 0) {
              postCommitEventNotify = {
                tickets: activeTickets,
                changes: guardResult.operationalChanges,
              };
            }
          }
        }
      }
      if (updatePayload.capacity !== undefined || restarted) await require("../../services/eventCapacity.service").assertEventCapacity(
        { _id: locked._id, occurrence: updatePayload.occurrence ?? locked.occurrence, capacity: updatePayload.capacity ?? locked.capacity }, 0, session);
      const result = await Event.findByIdAndUpdate(id, { $set: updatePayload }, { new: true, runValidators: true, session });
      if (updatePayload.schedule) {
        if (restarted) {
          reopenedTicketCount = await reopenExpiredTicketSalesWindows(id, result.schedule, null, session);
        }
        adjustedTicketCount = await realignTicketSalesWindows(id, result.schedule?.to || result.schedule?.from, null, session);
        if (!restarted) {
          const UserTicket = require("../../models/client/userEventTicket.schema");
          const { occurrenceFilter } = require("../../services/eventOccurrence.service");
          const filter = { eventId: id, ...occurrenceFilter(locked.occurrence || 0), status: "UNREDEEMED" };
          const holders = await UserTicket.distinct("owner", filter).session(session);
          await UserTicket.updateMany(filter, { $set: { validSchedule: result.schedule } }, { session });
          const rawFrom = result.schedule?.from || locked.schedule?.from;
          const parsedFrom = rawFrom ? new Date(rawFrom) : null;
          const bookingTz = resolveEventTimeZone(
            result,
            resolveEventTimeZone(locked, DEFAULT_TIME_ZONE),
          );
          const formattedStart =
            parsedFrom && Number.isFinite(parsedFrom.getTime())
              ? new Intl.DateTimeFormat("en-GB", {
                timeZone: bookingTz,
                day: "numeric",
                month: "short",
                year: "numeric",
                hour: "2-digit",
                minute: "2-digit",
                hourCycle: "h23",
              }).format(parsedFrom)
              : "soon";
          await require("../../services/refundNotifications.service").queueNotices(holders.map(recipient => ({
            key: "event-rescheduled:" + id + ":" + result.updatedAt.getTime() + ":" + recipient,
            recipient, sender: result.createdBy, type: "SYSTEM", title: "Event dates changed",
            message: '"' + result.title + '" has new dates starting ' + formattedStart + '. Your ticket remains valid. Open Tickets for details.',
            data: { eventId: id, screen: "Tickets" },
          })), session);
        }
      }

      let recordEventActivity = null;
      try {
        ({ recordEventActivity } = require("../../services/recordAudit.service"));
      } catch (_) { }
      const scheduleChanged =
        Boolean(updatePayload.schedule) &&
        (String(locked.schedule?.from || "") !== String(result.schedule?.from || "") ||
          String(locked.schedule?.to || "") !== String(result.schedule?.to || ""));
      const statusChanged = locked.status !== result.status;
      const changedFields = Object.keys(updatePayload).filter((k) => k !== "saleVersion");

      if (typeof recordEventActivity === "function") {
        if (scheduleChanged) {
          await recordEventActivity({
            event: result._id,
            eventDoc: result,
            action: "EVENT_RESCHEDULED",
            actorId: req.user.id,
            summary: `Rescheduled "${result.title}"`,
            previousValue: { schedule: locked.schedule },
            newValue: { schedule: result.schedule },
            req,
            session,
          });
        } else if (statusChanged) {
          await recordEventActivity({
            event: result._id,
            eventDoc: result,
            action: result.status === "LISTED" && locked.status === "IN_PROGRESS" ? "EVENT_PUBLISHED" : "EVENT_STATUS_CHANGED",
            actorId: req.user.id,
            summary: `Changed event status from ${locked.status} to ${result.status}`,
            previousValue: { status: locked.status },
            newValue: { status: result.status },
            req,
            session,
          });
        } else if (changedFields.length > 0 && result.status !== "IN_PROGRESS") {
          const beforeSnap = {};
          const afterSnap = {};
          for (const field of changedFields) {
            if (field === "images") {
              beforeSnap.imageCount = (locked.images || []).length;
              afterSnap.imageCount = (result.images || []).length;
            } else {
              beforeSnap[field] = locked[field];
              afterSnap[field] = result[field];
            }
          }
          await recordEventActivity({
            event: result._id,
            eventDoc: result,
            action: "EVENT_UPDATED",
            actorId: req.user.id,
            summary: `Updated event (${changedFields.slice(0, 4).join(", ")})`,
            previousValue: beforeSnap,
            newValue: afterSnap,
            req,
            session,
          });
        }
      }
      return result;
    });

    if (updatedEvent && postCommitEventNotify?.changes?.length) {
      try {
        const { notifyEventHoldersOfDetailsUpdate } = require("../../services/listingBookingGuard.service");
        await notifyEventHoldersOfDetailsUpdate({
          event: updatedEvent,
          tickets: postCommitEventNotify.tickets,
          changes: postCommitEventNotify.changes,
          actorId: req.user.id,
        });
      } catch (notifyErr) {
        console.error("[EVENT UPDATE HOLDER NOTIFY ERROR]", notifyErr);
      }
    }

    const notices = [];
    if (reopenedTicketCount > 0) {
      notices.push(`${reopenedTicketCount} ticket tier(s) had their sales window reopened to match the new event end time.`);
    }
    if (adjustedTicketCount > 0) {
      notices.push(`${adjustedTicketCount} ticket tier(s) had their sales end time adjusted to match the new event end time.`);
    }

    res.json({
      success: true,
      message: notices.length > 0
        ? `Event updated successfully. ${notices.join(" ")}`
        : "Event updated successfully",
      data: updatedEvent,
      adjustedTicketCount,
      reopenedTicketCount,
    });

  } catch (err) {
    console.error("[UPDATE EVENT]", err);
    if (err.status === 409) {
      return res.status(409).json({
        success: false,
        message: err.message,
        ...(err.code ? { code: err.code } : {}),
      });
    }
    if (err.status === 400 || err.name === "ValidationError" || err.name === "CastError") {
      return res.status(400).json({
        success: false,
        message: Object.values(err.errors || {})[0]?.message || err.message || "Invalid event",
      });
    }
    res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
};

// controllers/user/event.controller.js

const deleteEventImage = async (req, res) => {
  const { id } = req.params;
  const { publicId } = req.body;

  if (!publicId) {
    return res.status(400).json({
      success: false,
      message: "publicId is required",
    });
  }

  try {
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ success: false, message: "Invalid event ID." });
    const event = await Event.findById(id);
    if (!event) {
      return res.status(404).json({
        success: false,
        message: "Event not found",
      });
    }
    if (!await canManageEventListing(event, req.user.id)) return res.status(403).json({ success: false, message: "You do not have permission to manage this listing." });
    if (event.status === "CANCELLED") return res.status(409).json({ success: false, message: "You can't update this field because the event has been cancelled." });


    if (!event.images?.some(image => image.publicId === publicId)) return res.status(404).json({ success: false, message: "Image not found in this event." });
    // Legacy public uploads have no trusted server ownership record. Remove the
    // reference only; private refund proof has its own verified cleanup pipeline.
    // 2️⃣ Remove from database
    const settings = await getEventSettings(event.managementLocation);
    const requiredImages = Math.max(settings.publishing.requireCoverImage ? 1 : 0,
      settings.publishing.minimumImages || 0, settings.contentLimits.minImages || 0);
    if (event.status === "LISTED" && event.images.filter(image => image.publicId !== publicId).length < requiredImages)
      return res.status(409).json({ success: false, message: "Add a replacement image before removing this published event's required images." });
    event.images = event.images
      .filter((img) => img.publicId !== publicId)
      .sort((a, b) => a.position - b.position)
      .map((img, index) => ({
        publicId: img.publicId,
        url: img.url,
        position: index,
      }));

    const saved = await Event.findOneAndUpdate({ _id: id, updatedAt: event.updatedAt }, { $set: { images: event.images } }, { new: true, runValidators: true });
    if (!saved) return res.status(409).json({ success: false, message: "This event changed. Refresh before removing an image." });

    res.json({
      success: true,
      message: "Image removed from the event",
      data: event.images,
    });
  } catch (err) {
    console.error("[DELETE EVENT IMAGE]", err);
    res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
};

const reorderEventImages = async (req, res) => {
  const { id } = req.params;
  const { publicId, toPosition } = req.body;

  if (typeof publicId !== "string" || !Number.isInteger(toPosition) || toPosition < 0) {
    return res.status(400).json({
      success: false,
      message: "publicId and toPosition are required",
    });
  }

  try {
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ success: false, message: "Invalid event ID." });
    const event = await Event.findById(id);
    if (!event) {
      return res.status(404).json({
        success: false,
        message: "Event not found",
      });
    }
    if (!await canManageEventListing(event, req.user.id)) return res.status(403).json({ success: false, message: "You do not have permission to manage this listing." });
    if (event.status === "CANCELLED") return res.status(409).json({ success: false, message: "You can't update this field because the event has been cancelled." });


    // 1️⃣ Sort images by current position
    const images = [...event.images].sort((a, b) => a.position - b.position);

    // 2️⃣ Find image being moved
    const fromIndex = images.findIndex((img) => img.publicId === publicId);

    if (fromIndex === -1) {
      return res.status(404).json({
        success: false,
        message: "Image not found",
      });
    }

    // 3️⃣ Remove image from old position
    const [movedImage] = images.splice(fromIndex, 1);

    // 4️⃣ Insert image into new position
    images.splice(toPosition, 0, movedImage);

    // 5️⃣ Recalculate ALL positions
    event.images = images.map((img, index) => ({
      publicId: img.publicId,
      url: img.url,
      position: index,
    }));

    await event.save();

    res.json({
      success: true,
      message: "Image order updated successfully",
      data: event.images,
    });
  } catch (err) {
    console.error("[REORDER EVENT IMAGES]", err);
    res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
};

// 🗑️ Delete Event
const deleteEvent = async (req, res) => {
  const { id } = req.params;

  try {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid event ID." });
    }

    const event = await Event.findById(id);

    if (!event) {
      return res
        .status(404)
        .json({ success: false, message: "Event not found" });
    }

    // Only the original creator can delete an event
    if (event.createdBy.toString() !== req.user.id.toString()) {
      return res.status(403).json({
        success: false,
        message: "Only the original host can remove this listing",
      });
    }

    // 1️⃣ Delete associated tickets, media, and references for unused drafts
    const mediaCleanupQueued = await mongoose.connection.transaction(async session => {
      const draft = await Event.findOneAndUpdate(
        { _id: id, status: "IN_PROGRESS", createdBy: req.user.id },
        { $inc: { saleVersion: 1 } },
        { new: true, session },
      );
      if (!draft) {
        throw Object.assign(
          new Error("Only unused drafts can be deleted. Cancel or unlist published events to preserve buyer and refund records."),
          { statusCode: 409 },
        );
      }
      if (draft.legalHold?.active) {
        throw Object.assign(
          new Error("Event is under an active legal hold and cannot be deleted."),
          { statusCode: 409 },
        );
      }

      const EventBooking = require("../../models/client/eventBooking.schema");
      const EventRefund = require("../../models/client/eventRefund.schema");
      const UserEventTicket = require("../../models/client/userEventTicket.schema");
      const [hasBooking, hasRefund, hasUserTicket] = await Promise.all([
        EventBooking.exists({ eventId: id }).session(session),
        EventRefund.exists({ eventId: id }).session(session),
        UserEventTicket.exists({ eventId: id }).session(session),
      ]);
      if (hasBooking || hasRefund || hasUserTicket) {
        throw Object.assign(
          new Error("Only unused drafts can be deleted. Cancel or unlist published events to preserve buyer and refund records."),
          { statusCode: 409 },
        );
      }

      const EventMedia = require("../../models/client/eventMedia.schema");
      const StaffInvitation = require("../../models/client/staffInvitation.schema");
      const { Behavior: DiscoveryBehavior } = require("../../models/client/discovery.schema");

      await Ticket.deleteMany({ eventId: id }, { session });
      const mediaRes = await EventMedia.updateMany(
        { eventId: id, state: { $ne: "DELETED" } },
        { $set: { cleanupAfter: new Date(), eventId: null } },
        { session },
      );

      await Promise.all([
        CoOrganiserInvitation.updateMany(
          { "listings.listingId": id },
          { $pull: { listings: { listingId: id } } },
          { session },
        ),
        StaffInvitation.updateMany(
          { "listings.listingId": id },
          { $pull: { listings: { listingId: id } } },
          { session },
        ),
        User.updateMany(
          { wishlistEvents: id },
          { $pull: { wishlistEvents: id } },
          { session },
        ),
        DiscoveryBehavior.deleteMany(
          { entityType: "Event", entityId: id },
          { session },
        ),
      ]);

      await Event.deleteOne({ _id: id }, { session });
      return mediaRes?.modifiedCount || 0;
    });

    // 3️⃣ Respond immediately so the client doesn't time out
    res.json({
      success: true,
      deleted: true,
      message: "Draft event deleted permanently.",
    });

    if (mediaCleanupQueued > 0 && process.env.NODE_ENV !== "test") {
      require("../../services/eventMedia.service").cleanupEventMedia().catch(() => {});
    }

  } catch (err) {
    console.error("[DELETE EVENT]", err);
    res.status(err.statusCode || 500).json({ success: false, message: err.statusCode ? err.message : "Server error" });
  }
};

// 📋 Get All NON-DRAFT Events for the Logged-in User
const getMyEvents = async (req, res) => {
  try {
    await syncUserEvents(req.user.id);

    const events = await Event.find({
      status: { $in: ["LISTED", "ACTION_REQUIRED", "UNLISTED"] },
      $or: [{ createdBy: req.user.id }, { coOrganisers: req.user.id }],
    }).populate("createdBy", "firstName surname");

    res.json({
      success: true,
      message: "Your events fetched successfully",
      data: events,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// 📋 Get Personal Event Listings (Lightweight)

const getPersonalEventListings = async (req, res) => {
  try {

    if (!req.user?.id) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    await syncUserEvents(req.user.id);

    const events = await Event.find({
      $or: [{ createdBy: req.user.id }, { coOrganisers: req.user.id }],
    })
      .select({
        title: 1,
        images: 1,
        status: 1,
        eventType: 1,
        location: 1,
        createdAt: 1,
        createdBy: 1,
      })
      .sort({ createdAt: -1 });

    const userId = req.user.id;
    const formattedEvents = events.map((event) => {
      const obj = event.toJSON(); // keeps eventTypeLabel

      return {
        _id: obj._id,
        title: obj.title,
        status: obj.status,
        eventTypeLabel: obj.eventTypeLabel,
        location: obj.location || null,
        images: obj.images || [], // ✅ FIXED
        createdAt: obj.createdAt,
        isCoOrganiser: obj.createdBy?.toString() !== userId,
      };
    });

    res.json({
      success: true,
      message: "Published event listings fetched successfully",
      data: formattedEvents,
    });
  } catch (err) {
    console.error("[GET PUBLISHED LISTINGS] ERROR:", err);
    res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
};

// 🗑️ Delete Performer from Event
const deleteEventPerformer = async (req, res) => {
  const { id, performerId } = req.params;

  if (!performerId) {
    return res.status(400).json({
      success: false,
      message: "performerId is required",
    });
  }

  try {
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ success: false, message: "Invalid event ID." });
    const event = await Event.findById(id);

    if (!event) {
      return res.status(404).json({
        success: false,
        message: "Event not found",
      });
    }
    if (!await canManageEventListing(event, req.user.id)) return res.status(403).json({ success: false, message: "You do not have permission to manage this listing." });
    if (event.status === "CANCELLED") return res.status(409).json({ success: false, message: "You can't update this field because the event has been cancelled." });


    const performer = event.performers.id(performerId);

    if (!performer) {
      return res.status(404).json({
        success: false,
        message: "Performer not found",
      });
    }

    const removedName = performer.name;
    event.performers = event.performers.filter(
      (p) => p._id.toString() !== performerId,
    );

    await event.save();

    if (event.status === "LISTED") {
      try {
        const {
          findActiveEventTickets,
          notifyEventHoldersOfDetailsUpdate,
        } = require("../../services/listingBookingGuard.service");
        const activeTickets = await findActiveEventTickets(event._id, event.occurrence || 0);
        if (activeTickets.length > 0) {
          await notifyEventHoldersOfDetailsUpdate({
            event,
            tickets: activeTickets,
            changes: [`Performer "${removedName}" removed from lineup`],
            actorId: req.user.id,
          });
        }
      } catch (notifyErr) {
        console.error("[DELETE PERFORMER NOTIFY ERROR]", notifyErr);
      }
    }

    res.json({
      success: true,
      message: "Performer deleted successfully",
      data: event.performers,
    });
  } catch (err) {
    console.error("[DELETE EVENT PERFORMER]", err);
    res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
};

// ✏️ Update Performer in Event
const updateEventPerformer = (req, res) => require("./eventPerformer.controller").save(req, res);

// 🗑️ Delete Performer Image
const deletePerformerImage = async (req, res) => {
  const { id, performerId } = req.params;
  const { publicId } = req.body;

  if (!publicId) {
    return res.status(400).json({
      success: false,
      message: "publicId is required",
    });
  }

  try {
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ success: false, message: "Invalid event ID." });
    const event = await Event.findById(id);

    if (!event) {
      return res.status(404).json({
        success: false,
        message: "Event not found",
      });
    }
    if (!await canManageEventListing(event, req.user.id)) return res.status(403).json({ success: false, message: "You do not have permission to manage this listing." });
    if (event.status === "CANCELLED") return res.status(409).json({ success: false, message: "You can't update this field because the event has been cancelled." });


    const performer = event.performers.id(performerId);

    if (!performer) {
      return res.status(404).json({
        success: false,
        message: "Performer not found",
      });
    }

    performer.image = null;
    await event.save();

    res.json({
      success: true,
      message: "Performer image deleted successfully",
      data: performer,
    });
  } catch (err) {
    console.error("[DELETE PERFORMER IMAGE]", err);
    res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
};

// ===================== SYNC EVENTS ON VERIFICATION =====================
const syncUserEvents = async (userId, { throwOnError = false } = {}) => {
  try {
    const user = await User.findById(userId);
    if (!user) return;

    const candidates = await Event.find({ createdBy: userId, status: { $in: ["ACTION_REQUIRED", "LISTED"] } }).lean();
    for (const event of candidates) {
      const currentSettings = await getEventSettings(event.managementLocation);
      const ready = organiserMeetsPublishingRequirements(user, event);
      const shouldRevokeVerification =
        !user.isIdentityVerified && event.munasabaVerification?.status === "VERIFIED";
      if (!ready && event.status === "LISTED") {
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
        await Event.updateOne({ _id: event._id, status: "LISTED", updatedAt: event.updatedAt }, update);
      } else if (shouldRevokeVerification) {
        const now = new Date();
        await Event.updateOne(
          { _id: event._id, updatedAt: event.updatedAt },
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
      } else if (ready && event.status === "ACTION_REQUIRED" && currentSettings.publishing.autoPublishVerifiedOrganisers) {
        if (validateEventPayload(event, currentSettings, { publishing: true, requireComplete: true }).length) continue;
        if (require("../../services/eventOccurrence.service").occurrenceEnded(event)) continue;
        await Event.updateOne({ _id: event._id, status: "ACTION_REQUIRED", updatedAt: event.updatedAt }, { $set: { status: "LISTED" } });
      }
    }
  } catch (err) {
    console.error("[SYNC USER EVENTS]", err);
    if (throwOnError) throw err;
  }
};

module.exports = {
  createEvent,
  getEvents,
  getMyEvents,
  getEventById,
  getMyDraftEvents,
  updateEventPerformer,
  deletePerformerImage,
  updateEvent,
  deleteEvent,
  getPersonalEventListings,
  reorderEventImages,
  deleteEventImage,
  deleteEventPerformer,
  syncUserEvents,
};
