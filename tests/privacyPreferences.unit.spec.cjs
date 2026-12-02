const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const Conversation = require("../models/client/conversation.schema");
const Message = require("../models/client/message.schema");
const User = require("../models/client/user.schema");
const Event = require("../models/client/event.schema");
const StaffInvitation = require("../models/client/staffInvitation.schema");
const CoOrganiserInvitation = require("../models/client/coOrganiserInvitation.schema");
const Review = require("../models/client/venueReview.schema");

const messageController = require("../controllers/client/message.controller");
const venueReviewController = require("../controllers/client/venueReview.controller");

function createRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

function chainQuery(value) {
  const q = {
    session: () => q,
    select: () => q,
    populate: () => q,
    sort: () => q,
    skip: () => q,
    limit: () => q,
    lean: async () => value,
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
  };
  return q;
}

test("getMessages respects privacyPreferences.readReceipts=false while resetting own unreadCount", async (t) => {
  t.after(() => mock.restoreAll());

  const readerId = new mongoose.Types.ObjectId();
  const senderId = new mongoose.Types.ObjectId();
  const convId = new mongoose.Types.ObjectId();
  const eventId = new mongoose.Types.ObjectId();

  let savedUnreadMap = null;
  mock.method(Conversation, "findById", async () => ({
    _id: convId,
    participants: [readerId, senderId],
    contextType: "Event",
    contextId: eventId,
    unreadCount: new Map([[String(readerId), 3]]),
    async save() {
      savedUnreadMap = this.unreadCount;
      return this;
    },
  }));
  mock.method(Event, "findById", () => chainQuery({ _id: eventId, createdBy: senderId }));
  mock.method(StaffInvitation, "findOne", () => chainQuery(null));
  mock.method(CoOrganiserInvitation, "findOne", () => chainQuery(null));
  mock.method(Message, "find", () => chainQuery([]));
  mock.method(Message, "countDocuments", async () => 0);

  let readReceiptsDisabled = true;
  mock.method(User, "findById", () =>
    chainQuery({
      _id: readerId,
      privacyPreferences: { readReceipts: !readReceiptsDisabled },
    }),
  );

  let updateManyCalls = 0;
  mock.method(Message, "updateMany", async () => {
    updateManyCalls += 1;
    return { modifiedCount: 1 };
  });

  const req = {
    params: { conversationId: String(convId) },
    query: {},
    user: { id: String(readerId) },
  };

  // 1. readReceipts=false -> does not mark sender's messages read, still clears own unreadCount
  const res1 = createRes();
  await messageController.getMessages(req, res1);
  assert.equal(res1.statusCode, 200);
  assert.equal(updateManyCalls, 0);
  assert.equal(savedUnreadMap.get(String(readerId)), 0);

  // 2. readReceipts=true -> marks messages read
  readReceiptsDisabled = false;
  const res2 = createRes();
  await messageController.getMessages(req, res2);
  assert.equal(res2.statusCode, 200);
  assert.equal(updateManyCalls, 1);
});

test("venueReview.public enforces showLocationOnReviews and showEventTypeOnReviews without leaking author IDs", async (t) => {
  t.after(() => mock.restoreAll());

  const venueId = new mongoose.Types.ObjectId();
  const authorAllVisible = new mongoose.Types.ObjectId();
  const authorHidden = new mongoose.Types.ObjectId();

  mock.method(Review, "find", () =>
    chainQuery([
      {
        _id: new mongoose.Types.ObjectId(),
        author: authorAllVisible,
        authorName: "Amina",
        rating: 5,
        reviewText: "Great space",
        createdAt: new Date("2026-10-01T10:00:00Z"),
      },
      {
        _id: new mongoose.Types.ObjectId(),
        author: authorHidden,
        authorName: "Tunde",
        rating: 4,
        reviewText: "Solid venue",
        createdAt: new Date("2026-10-02T10:00:00Z"),
      },
    ]),
  );
  mock.method(Review, "aggregate", async () => [{ count: 2, average: 4.5 }]);
  mock.method(User, "find", () =>
    chainQuery([
      {
        _id: authorAllVisible,
        residentialAddress: { city: "Lagos", country: "Nigeria" },
        privacyPreferences: { showLocationOnReviews: true, showEventTypeOnReviews: true },
      },
      {
        _id: authorHidden,
        residentialAddress: { city: "Abuja", country: "Nigeria" },
        privacyPreferences: { showLocationOnReviews: false, showEventTypeOnReviews: false },
      },
    ]),
  );

  const res = createRes();
  await venueReviewController.public({ params: { eventCenterId: String(venueId) } }, res);

  assert.equal(res.statusCode, 200);
  const { reviews } = res.body.data;
  assert.equal(reviews.length, 2);
  assert.equal("author" in reviews[0], false);
  assert.equal("author" in reviews[1], false);
  assert.equal(reviews[0].authorLocation, "Lagos, Nigeria");
  assert.equal(reviews[0].bookingContext, "Venue booking");
  assert.equal(reviews[1].authorLocation, null);
  assert.equal(reviews[1].bookingContext, null);
});
