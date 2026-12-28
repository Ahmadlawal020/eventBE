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

module.exports = {
  MUNASABA_VERIFICATION_PUBLIC_FIELDS,
  resolveListingModel,
  isListingMunasabaVerified,
  loadOrganiserVerificationPrerequisites,
};
