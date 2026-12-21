const mongoose = require("mongoose");
const StaffInvitation = require("../models/client/staffInvitation.schema");
const CoOrganiserInvitation = require("../models/client/coOrganiserInvitation.schema");

const ROLE_LABELS = {
  OWNER: "Owner",
  CO_ORGANISER: "Co-organiser",
  STAFF: "Staff",
  GUEST: "Guest",
};

const getSenderDisplayName = (sender) => {
  if (!sender || typeof sender !== "object") return "Team member";
  return (
    `${sender.preferredFirstName || sender.firstName || ""} ${sender.surname || ""}`.trim() ||
    "Team member"
  );
};

const canQueryInvitations = () =>
  mongoose.connection.readyState === 1 ||
  Boolean(CoOrganiserInvitation.find?.mock) ||
  Boolean(StaffInvitation.find?.mock);

async function buildListingTeamRoleMap(contextId, contextType, ownerId) {
  const roleMap = new Map();
  if (ownerId) roleMap.set(String(ownerId), "OWNER");
  if (!contextId || !["Event", "EventCenter"].includes(contextType)) {
    return roleMap;
  }
  if (!canQueryInvitations()) return roleMap;

  try {
    const [coInvites, staffInvites] = await Promise.all([
      CoOrganiserInvitation.find({
        "listings.listingId": contextId,
        status: "ACCEPTED",
      })
        .select("coOrganiser")
        .lean(),
      StaffInvitation.find({
        "listings.listingId": contextId,
        status: "ACCEPTED",
      })
        .select("staff")
        .lean(),
    ]);

    for (const inv of coInvites || []) {
      if (inv.coOrganiser) {
        const id = String(inv.coOrganiser);
        if (!roleMap.has(id)) roleMap.set(id, "CO_ORGANISER");
      }
    }
    for (const inv of staffInvites || []) {
      if (inv.staff) {
        const id = String(inv.staff);
        if (!roleMap.has(id)) roleMap.set(id, "STAFF");
      }
    }
  } catch (err) {
    console.error("[buildListingTeamRoleMap ERROR]", err);
  }

  return roleMap;
}

async function buildBatchListingTeamRoleMaps(listings = []) {
  const mapsByListingId = new Map();
  const validIds = [];

  for (const entry of listings) {
    if (!entry?.listingId) continue;
    const lid = String(entry.listingId);
    if (!mapsByListingId.has(lid)) {
      const m = new Map();
      if (entry.ownerId) m.set(String(entry.ownerId), "OWNER");
      mapsByListingId.set(lid, m);
      if (mongoose.Types.ObjectId.isValid(lid)) {
        validIds.push(new mongoose.Types.ObjectId(lid));
      }
    }
  }

  if (validIds.length === 0 || !canQueryInvitations()) {
    return mapsByListingId;
  }

  try {
    const [coInvites, staffInvites] = await Promise.all([
      CoOrganiserInvitation.find({
        "listings.listingId": { $in: validIds },
        status: "ACCEPTED",
      })
        .select("coOrganiser listings.listingId")
        .lean(),
      StaffInvitation.find({
        "listings.listingId": { $in: validIds },
        status: "ACCEPTED",
      })
        .select("staff listings.listingId")
        .lean(),
    ]);

    for (const inv of coInvites || []) {
      const coId = inv.coOrganiser ? String(inv.coOrganiser) : "";
      if (!coId) continue;
      for (const l of inv.listings || []) {
        const map = mapsByListingId.get(String(l.listingId));
        if (map && !map.has(coId)) map.set(coId, "CO_ORGANISER");
      }
    }
    for (const inv of staffInvites || []) {
      const stId = inv.staff ? String(inv.staff) : "";
      if (!stId) continue;
      for (const l of inv.listings || []) {
        const map = mapsByListingId.get(String(l.listingId));
        if (map && !map.has(stId)) map.set(stId, "STAFF");
      }
    }
  } catch (err) {
    console.error("[buildBatchListingTeamRoleMaps ERROR]", err);
  }

  return mapsByListingId;
}

function scrubUserRef(userRef, viewerId) {
  if (!userRef || typeof userRef !== "object") return userRef;
  const id = userRef._id || userRef.id;
  if (!id) return userRef;
  if (viewerId && String(id) === String(viewerId)) return userRef;
  return { _id: id };
}

function attachSenderMeta(
  msg,
  roleMap,
  participantIds,
  { isSupport = false, redactPersonalIdentity = false, viewerId = null } = {},
) {
  if (!msg) return msg;
  const rawSenderId = String(msg.sender?._id || msg.sender || "");
  let senderRole = "GUEST";

  if (isSupport) {
    senderRole = participantIds.has(rawSenderId) ? "GUEST" : "STAFF";
  } else if (roleMap && roleMap.has(rawSenderId)) {
    senderRole = roleMap.get(rawSenderId);
  } else if (rawSenderId && participantIds && !participantIds.has(rawSenderId)) {
    // Former co-organiser or staff whose invitation was later revoked
    senderRole = "STAFF";
  }

  const enriched = {
    ...msg,
    senderRole,
    senderRoleLabel: ROLE_LABELS[senderRole] || "Guest",
  };

  if (redactPersonalIdentity) {
    enriched.sender = scrubUserRef(msg.sender, viewerId);
    if (msg.receiver) {
      enriched.receiver = scrubUserRef(msg.receiver, viewerId);
    }
  } else if (senderRole !== "GUEST") {
    enriched.senderName = getSenderDisplayName(msg.sender);
  }

  return enriched;
}

module.exports = {
  ROLE_LABELS,
  getSenderDisplayName,
  buildListingTeamRoleMap,
  buildBatchListingTeamRoleMaps,
  scrubUserRef,
  attachSenderMeta,
};
