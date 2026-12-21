process.env.NODE_ENV = "test";
process.env.QR_SIGNING_SECRET = "message-attribution-test-secret";

const { describe, it, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const StaffInvitation = require("../models/client/staffInvitation.schema");
const CoOrganiserInvitation = require("../models/client/coOrganiserInvitation.schema");
const Conversation = require("../models/client/conversation.schema");
const Message = require("../models/client/message.schema");
const Event = require("../models/client/event.schema");
const EventCenter = require("../models/client/eventCenter.schema");
const User = require("../models/client/user.schema");
const notifications = require("../services/notification");
const staffDashboard = require("../controllers/client/staffDashboard.controller");

const {
  buildListingTeamRoleMap,
  attachSenderMeta,
} = require("../services/messageAttribution.service");
const staffMessageController = require("../controllers/client/staffMessage.controller");

afterEach(() => mock.restoreAll());

const chain = (value) => ({
  select() { return this; },
  sort() { return this; },
  populate() { return this; },
  lean: async () => value,
  then: (res, rej) => Promise.resolve(value).then(res, rej),
});

const makeRes = () => ({
  code: 200,
  body: null,
  status(c) {
    this.code = c;
    return this;
  },
  json(payload) {
    this.body = payload;
    return this;
  },
});

describe("Message sender role attribution & guest privacy", () => {
  it("resolves OWNER, CO_ORGANISER, STAFF, former team members, and GUEST accurately", async () => {
    const listingId = new mongoose.Types.ObjectId();
    const ownerId = new mongoose.Types.ObjectId();
    const coOrgId = new mongoose.Types.ObjectId();
    const staffId = new mongoose.Types.ObjectId();
    const formerStaffId = new mongoose.Types.ObjectId();
    const guestId = new mongoose.Types.ObjectId();

    mock.method(CoOrganiserInvitation, "find", () =>
      chain([{ coOrganiser: coOrgId }]),
    );
    mock.method(StaffInvitation, "find", () =>
      chain([{ staff: staffId }]),
    );

    const roleMap = await buildListingTeamRoleMap(listingId, "EventCenter", ownerId);
    const participants = new Set([String(guestId), String(ownerId)]);

    // Team view (redactPersonalIdentity = false) includes senderName + role
    const coMsg = attachSenderMeta(
      {
        _id: new mongoose.Types.ObjectId(),
        sender: { _id: coOrgId, firstName: "Tunde", surname: "Ade" },
        content: "Yes, we allow external catering.",
      },
      roleMap,
      participants,
      { redactPersonalIdentity: false },
    );
    assert.equal(coMsg.senderRole, "CO_ORGANISER");
    assert.equal(coMsg.senderRoleLabel, "Co-organiser");
    assert.equal(coMsg.senderName, "Tunde Ade");

    // Former staff (not in roleMap and not a participant) still resolves to STAFF, never GUEST
    const formerMsg = attachSenderMeta(
      {
        _id: new mongoose.Types.ObjectId(),
        sender: { _id: formerStaffId, firstName: "Amina", surname: "Bello" },
        content: "Doors open at 8am.",
      },
      roleMap,
      participants,
      { redactPersonalIdentity: false },
    );
    assert.equal(formerMsg.senderRole, "STAFF");
    assert.equal(formerMsg.senderName, "Amina Bello");

    // Guest view (redactPersonalIdentity = true) keeps role pill metadata but strips personal names
    const guestViewOfStaffMsg = attachSenderMeta(
      {
        _id: new mongoose.Types.ObjectId(),
        sender: { _id: staffId, firstName: "Amina", surname: "Bello", profilePicture: { url: "x" } },
        receiver: { _id: guestId, firstName: "Bola", surname: "Guest" },
        content: "Parking is complimentary.",
      },
      roleMap,
      participants,
      { redactPersonalIdentity: true, viewerId: String(guestId) },
    );
    assert.equal(guestViewOfStaffMsg.senderRole, "STAFF");
    assert.equal(guestViewOfStaffMsg.senderRoleLabel, "Staff");
    assert.equal(guestViewOfStaffMsg.senderName, undefined);
    assert.deepEqual(guestViewOfStaffMsg.sender, { _id: staffId });
    // Viewer's own user ref is preserved
    assert.equal(guestViewOfStaffMsg.receiver.firstName, "Bola");
  });

  it("getStaffMessages attaches team roles and sendStaffMessage notifies guest using listing name (never staff name)", async () => {
    const venueId = new mongoose.Types.ObjectId();
    const convId = new mongoose.Types.ObjectId();
    const ownerId = new mongoose.Types.ObjectId();
    const coOrgId = new mongoose.Types.ObjectId();
    const staffId = new mongoose.Types.ObjectId();
    const guestId = new mongoose.Types.ObjectId();

    mock.method(StaffInvitation, "findOne", async () => ({ _id: new mongoose.Types.ObjectId() }));
    mock.method(CoOrganiserInvitation, "find", () => chain([{ coOrganiser: coOrgId }]));
    mock.method(StaffInvitation, "find", () => chain([{ staff: staffId }]));
    mock.method(Event, "findById", () => chain(null));
    mock.method(EventCenter, "findById", () =>
      chain({ _id: venueId, venueName: "Grand Hall", createdBy: ownerId, save: async () => {} }),
    );
    mock.method(Conversation, "findOne", async () => ({
      _id: convId,
      contextId: venueId,
      contextType: "EventCenter",
      participants: [guestId, ownerId],
      unreadCount: new Map(),
      save: async () => {},
    }));
    mock.method(Message, "find", () =>
      chain([
        { _id: new mongoose.Types.ObjectId(), sender: { _id: guestId, firstName: "Bola", surname: "Guest" }, content: "Hi" },
        { _id: new mongoose.Types.ObjectId(), sender: { _id: ownerId, firstName: "Ahmad", surname: "Lawal" }, content: "Hello" },
        { _id: new mongoose.Types.ObjectId(), sender: { _id: coOrgId, firstName: "Tunde", surname: "Ade" }, content: "Checking" },
      ]),
    );
    mock.method(Message, "updateMany", async () => ({ modifiedCount: 1 }));

    const getRes = makeRes();
    await staffMessageController.getStaffMessages(
      {
        params: { listingId: String(venueId), conversationId: String(convId) },
        user: { id: String(staffId) },
      },
      getRes,
    );
    assert.equal(getRes.code, 200);
    assert.deepEqual(
      getRes.body.data.map((m) => m.senderRole),
      ["GUEST", "OWNER", "CO_ORGANISER"],
    );
    assert.equal(getRes.body.data[1].senderName, "Ahmad Lawal");
    assert.equal(getRes.body.data[2].senderName, "Tunde Ade");

    // Test sendStaffMessage notification privacy + response enrichment
    const savedId = new mongoose.Types.ObjectId();
    mock.method(Conversation, "findById", async () => ({
      _id: convId,
      contextId: venueId,
      contextType: "EventCenter",
      participants: [guestId, ownerId],
      isReplied: true,
      unreadCount: new Map(),
      save: async () => {},
    }));
    mock.method(Message.prototype, "save", async function () {
      this._id = savedId;
      return this;
    });
    mock.method(Message, "findById", () =>
      chain({
        _id: savedId,
        conversationId: convId,
        sender: { _id: staffId, firstName: "Amina", surname: "Bello" },
        receiver: { _id: guestId, firstName: "Bola", surname: "Guest" },
        content: "We can host 300 seated guests.",
      }),
    );

    let dispatchedNotif = null;
    mock.method(notifications, "dispatchNotification", async (payload) => {
      dispatchedNotif = payload;
    });
    mock.method(staffDashboard, "logActivity", async () => {});

    const sendRes = makeRes();
    await staffMessageController.sendStaffMessage(
      {
        body: {
          conversationId: String(convId),
          contextId: String(venueId),
          contextType: "EventCenter",
          content: "We can host 300 seated guests.",
        },
        user: { id: String(staffId) },
      },
      sendRes,
    );
    assert.equal(sendRes.code, 201);
    assert.equal(sendRes.body.data.senderRole, "STAFF");
    assert.equal(sendRes.body.data.senderName, "Amina Bello");
    assert.equal(dispatchedNotif.title, "Message from Grand Hall");
    assert.ok(!dispatchedNotif.title.includes("Amina"));
  });
});
