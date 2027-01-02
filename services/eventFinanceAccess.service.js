const Event = require("../models/client/event.schema");
const Invitations = require("../models/client/coOrganiserInvitation.schema");
async function financialEvents(userId) {
  const [events, invitations] = await Promise.all([
    Event.find({ $or: [{ createdBy: userId }, { coOrganisers: userId }] }).select("_id title createdBy status").lean(),
    Invitations.find({ coOrganiser: userId, status: "ACCEPTED",
      permissions: { $in: ["VIEW_FINANCES", "ALL_ACCESS"] } }).select("host listings").lean(),
  ]);
  return events.filter(event => String(event.createdBy) === String(userId) || invitations.some(invite =>
    String(invite.host) === String(event.createdBy) && invite.listings.some(listing =>
      listing.listingType === "Event" && String(listing.listingId) === String(event._id))));
}
async function canViewEventFinances(eventOrId, userId) {
  if (!eventOrId || !userId) return false;
  const event =
    typeof eventOrId === "object" && eventOrId.createdBy
      ? eventOrId
      : await Event.findById(eventOrId).select("_id createdBy").lean();
  if (!event) return false;
  if (String(event.createdBy) === String(userId)) return true;
  const invite = await Invitations.exists({
    coOrganiser: userId,
    host: event.createdBy,
    status: "ACCEPTED",
    permissions: { $in: ["VIEW_FINANCES", "ALL_ACCESS"] },
    listings: { $elemMatch: { listingType: "Event", listingId: event._id } },
  });
  return Boolean(invite);
}
module.exports = { financialEvents, canViewEventFinances };
