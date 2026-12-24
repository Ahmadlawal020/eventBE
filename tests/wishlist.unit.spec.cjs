process.env.NODE_ENV = "test";
const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const User = require("../models/client/user.schema");
const { getWishlist } = require("../controllers/client/wishlist.controller");

afterEach(() => mock.restoreAll());

test("getWishlist filters public active events and venues, deduplicates, drops nulls, and sorts images", async () => {
  const populateCalls = [];
  const doc = {
    wishlistEvents: [
      null,
      {
        _id: "evt-1",
        title: "Jazz Night",
        eventType: "MUSIC_CONCERTS",
        images: [
          { url: "https://cdn.test/2.jpg", position: 2 },
          { url: "https://cdn.test/0.jpg", position: 0 },
        ],
        toJSON() {
          return { ...this, eventTypeLabel: "Music & Concerts" };
        },
      },
      {
        _id: "evt-1",
        title: "Jazz Night Duplicate",
      },
    ],
    wishlistEventCenters: [
      null,
      {
        _id: "ven-1",
        venueName: "Grand Hall",
        images: [
          { url: "https://cdn.test/v1.jpg", position: 1 },
          { url: "https://cdn.test/v0.jpg", position: 0 },
        ],
        basePrice: { amount: 250000, currency: "NGN", unit: "day" },
        capacity: { max: 300 },
        toJSON() {
          return { ...this };
        },
      },
      {
        _id: "ven-1",
        venueName: "Grand Hall Duplicate",
      },
    ],
  };

  mock.method(User, "findById", () => ({
    populate(opts) {
      populateCalls.push(opts);
      return this;
    },
    then(resolve, reject) {
      return Promise.resolve(doc).then(resolve, reject);
    },
  }));

  let responseBody;
  let statusCode = 200;
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(body) {
      responseBody = body;
      return this;
    },
  };

  await getWishlist({ user: { id: "user-1" } }, res);

  assert.equal(statusCode, 200);
  assert.equal(populateCalls.length, 2);

  const eventPop = populateCalls.find((p) => p.path === "wishlistEvents");
  assert.equal(eventPop.match.status, "LISTED");
  assert.deepEqual(eventPop.match["moderation.status"], {
    $nin: ["UNLISTED", "CANCELLED"],
  });
  assert.ok(Array.isArray(eventPop.match.$or));
  assert.equal(eventPop.match.$or.length, 2);

  const venuePop = populateCalls.find((p) => p.path === "wishlistEventCenters");
  assert.equal(venuePop.match.status, "LISTED");
  assert.equal(venuePop.match.archivedAt, null);
  assert.deepEqual(venuePop.match["moderation.status"], {
    $nin: ["UNLISTED", "CANCELLED"],
  });
  assert.match(venuePop.select, /basePrice/);

  assert.equal(responseBody.data.events.length, 1);
  assert.equal(responseBody.data.events[0].eventTypeLabel, "Music & Concerts");
  assert.equal(responseBody.data.events[0].images[0].url, "https://cdn.test/0.jpg");

  assert.equal(responseBody.data.eventCenters.length, 1);
  assert.equal(responseBody.data.eventCenters[0].images[0].url, "https://cdn.test/v0.jpg");
});
