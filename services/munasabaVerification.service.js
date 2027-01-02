const Event = require("../models/client/event.schema");
const EventCenter = require("../models/client/eventCenter.schema");
const User = require("../models/client/user.schema");
const EventRefund = require("../models/client/eventRefund.schema");
const EventCenterRefund = require("../models/client/eventCenterRefund.schema");

const fail = (message, statusCode = 400) =>
  Object.assign(new Error(message), { statusCode });

const MUNASABA_VERIFICATION_PUBLIC_FIELDS = [
  "munasabaVerification.status",
  "munasabaVerification.requestedAt",
  "munasabaVerification.requestedBy",
  "munasabaVerification.verifiedAt",
  "munasabaVerification.verifiedBy",
  "munasabaVerification.verifiedOccurrence",
  "munasabaVerification.rejectedAt",
  "munasabaVerification.rejectedBy",
  "munasabaVerification.rejectionReason",
  "munasabaVerification.revokedAt",
  "munasabaVerification.revokedBy",
  "munasabaVerification.revocationReason",
].join(" ");

const LISTING_META = {
  event: { model: Event, targetType: "Event", titleField: "title" },
  "event-center": {
    model: EventCenter,
    targetType: "EventCenter",
    titleField: "venueName",
  },
};

function resolveListingModel(type) {
  const key = String(type || "").toLowerCase();
  const entry = LISTING_META[key];
  if (!entry) {
    throw fail("Invalid listing type. Use 'event' or 'event-center'.", 400);
  }
  return { ...entry, type: key };
}

function isListingMunasabaVerified(listing, type = null) {
  const mv = listing?.munasabaVerification;
  if (!mv || mv.status !== "VERIFIED") return false;
  const isEvent =
    type === "event" || (type == null && listing.occurrence !== undefined);
  if (isEvent) {
    const currentOccurrence = listing.occurrence || 0;
    if (
      mv.verifiedOccurrence != null &&
      mv.verifiedOccurrence !== currentOccurrence
    ) {
      return false;
    }
  }
  return true;
}

async function loadOrganiserVerificationPrerequisites(userId) {
  const [user, openEventRefunds, openVenueRefunds] = await Promise.all([
    User.findById(userId)
      .select(
        "firstName surname email phoneNumber isIdentityVerified vendorAccountCode bankDetails",
      )
      .lean(),
    EventRefund.find({
      organiser: userId,
      status: { $nin: ["CONFIRMED_BY_BUYER", "CANCELLED"] },
    })
      .select("amountMinor currency status markedPaidAt")
      .lean(),
    EventCenterRefund.find({
      organiser: userId,
      status: { $nin: ["CONFIRMED_BY_BUYER", "CANCELLED"] },
    })
      .select("amountMinor sentMinor currency status markedPaidAt")
      .lean(),
  ]);

  let totalOpenDebtMinor = 0;
  let overdueOrDisputedCount = 0;
  for (const r of openEventRefunds) {
    const sent = r.markedPaidAt ? r.amountMinor || 0 : 0;
    totalOpenDebtMinor += Math.max(0, (r.amountMinor || 0) - sent);
    if (["OVERDUE", "DISPUTED"].includes(r.status)) overdueOrDisputedCount += 1;
  }
  for (const r of openVenueRefunds) {
    const sent = r.sentMinor ?? (r.markedPaidAt ? r.amountMinor || 0 : 0);
    totalOpenDebtMinor += Math.max(0, (r.amountMinor || 0) - sent);
    if (["OVERDUE", "DISPUTED"].includes(r.status)) overdueOrDisputedCount += 1;
  }

  return {
    user,
    isIdentityVerified: Boolean(user?.isIdentityVerified),
    hasSubaccount: Boolean(user?.vendorAccountCode),
    hasBankDetails: Boolean(
      user?.bankDetails?.accountNumber && user?.bankDetails?.bankCode,
    ),
    openRefundDebt: {
      count: openEventRefunds.length + openVenueRefunds.length,
      overdueOrDisputedCount,
      totalOwedMinor: totalOpenDebtMinor,
    },
  };
}

async function expirePendingSplitCheckouts({
  listingType,
  listingId,
  organiserId,
  reason,
} = {}) {
  const mongoose = require("mongoose");
  const EventBooking = require("../models/client/eventBooking.schema");
  const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
  const VenueRescheduleCheckout = require("../models/client/venueRescheduleCheckout.schema");
  const hasMock =
    Boolean(EventBooking.find?.mock) ||
    Boolean(EventCenterBooking.find?.mock) ||
    Boolean(VenueRescheduleCheckout.find?.mock);
  if (mongoose.connection.readyState !== 1 && !hasMock) {
    return {
      eventBookingsExpired: 0,
      venueBookingsExpired: 0,
      rescheduleAttemptsExpired: 0,
    };
  }

  const cleanReason =
    reason ||
    "Munasaba Verified status was revoked before payment completed. Please restart checkout under escrow.";
  const { expireEventReservation } = require("./checkoutSafety.service");
  const { expireVenueCheckout } = require("./venueCheckout.service");

  let eventBookingsExpired = 0;
  let venueBookingsExpired = 0;
  let rescheduleAttemptsExpired = 0;

  const expireRescheduleAttempt = async (attemptId) => {
    return mongoose.connection.transaction(async (session) => {
      const attempt = await VenueRescheduleCheckout.findOne({
        _id: attemptId,
        settlementModel: "SPLIT",
        paymentStatus: "PENDING",
        status: "ACTIVE",
      }).session(session);
      if (!attempt) return false;
      await EventCenter.updateOne(
        { _id: attempt.eventCenter },
        {
          $pull: {
            "availability.unavailableDates": { bookingId: `reschedule-${attempt._id}` },
            "availability.unavailableSlots": { bookingId: `reschedule-${attempt._id}` },
          },
        },
        { session },
      );
      await EventCenterBooking.updateOne(
        { _id: attempt.booking, rescheduleCheckoutId: attempt._id },
        { $set: { rescheduleCheckoutId: null } },
        { session },
      );
      attempt.status = "CANCELLED";
      attempt.paymentStatus = "FAILED";
      await attempt.save({ session });
      return true;
    });
  };

  const eventIds = [];
  if (listingType === "event" && listingId) {
    eventIds.push(listingId);
  } else if (organiserId) {
    const ownedEvents = await Event.find({ createdBy: organiserId })
      .select("_id")
      .lean();
    for (const ev of ownedEvents || []) eventIds.push(ev._id);
  }

  if (eventIds.length > 0) {
    const pendingEvents = await EventBooking.find({
      eventId: { $in: eventIds },
      settlementModel: "SPLIT",
      paymentStatus: "PENDING",
      status: "ACTIVE",
    })
      .select("_id")
      .lean();
    for (const b of pendingEvents || []) {
      const expired = await expireEventReservation(b._id, { force: true });
      if (expired) eventBookingsExpired += 1;
    }
  }

  const venueFilter =
    listingType === "event-center" && listingId
      ? { eventCenter: listingId, settlementModel: "SPLIT", paymentStatus: "PENDING", status: "ACTIVE" }
      : organiserId
        ? { organiser: organiserId, settlementModel: "SPLIT", paymentStatus: "PENDING", status: "ACTIVE" }
        : null;

  if (venueFilter) {
    const [pendingVenues, pendingReschedules] = await Promise.all([
      EventCenterBooking.find(venueFilter).select("_id").lean(),
      VenueRescheduleCheckout.find(venueFilter).select("_id").lean(),
    ]);
    for (const b of pendingVenues || []) {
      const expired = await expireVenueCheckout(b._id, {
        force: true,
        reason: cleanReason,
      });
      if (expired) venueBookingsExpired += 1;
    }
    for (const r of pendingReschedules || []) {
      const expired = await expireRescheduleAttempt(r._id);
      if (expired) rescheduleAttemptsExpired += 1;
    }
  }

  return {
    eventBookingsExpired,
    venueBookingsExpired,
    rescheduleAttemptsExpired,
  };
}

module.exports = {
  MUNASABA_VERIFICATION_PUBLIC_FIELDS,
  resolveListingModel,
  isListingMunasabaVerified,
  loadOrganiserVerificationPrerequisites,
  expirePendingSplitCheckouts,
};
