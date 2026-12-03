process.env.NODE_ENV = "test";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { shouldRunEmbeddedWorker } = require("../services/embeddedWorker.service");

test("shouldRunEmbeddedWorker respects test env, WORKER_HEALTH_URL, and ENABLE_EMBEDDED_WORKER", () => {
  assert.equal(shouldRunEmbeddedWorker({ NODE_ENV: "test", ENABLE_EMBEDDED_WORKER: "true" }), false);
  assert.equal(shouldRunEmbeddedWorker({ NODE_ENV: "production" }), true);
  assert.equal(shouldRunEmbeddedWorker({ NODE_ENV: "production", WORKER_HEALTH_URL: "" }), true);
  assert.equal(
    shouldRunEmbeddedWorker({ NODE_ENV: "production", WORKER_HEALTH_URL: "https://worker.example.com/health" }),
    false,
  );
  assert.equal(
    shouldRunEmbeddedWorker({
      NODE_ENV: "production",
      WORKER_HEALTH_URL: "https://worker.example.com/health",
      ENABLE_EMBEDDED_WORKER: "true",
    }),
    true,
  );
  assert.equal(
    shouldRunEmbeddedWorker({ NODE_ENV: "production", ENABLE_EMBEDDED_WORKER: "false" }),
    false,
  );
});

function loadNotificationService(pushCalls) {
  const dependencies = {
    "../../models/client/notification.schema": {
      findOne: () => ({ lean: async () => null }),
      create: async (doc) => ({ _id: "notif-1", ...doc, save: async () => {} }),
    },
    "../../models/client/user.schema": {
      findById: () => ({
        select: () => ({
          lean: async () => ({
            _id: "user-1",
            firstName: "Ada",
            email: "ada@example.test",
            pushTokens: [{ token: "ExponentPushToken[abc]" }],
            notificationPreferences: { channels: { push: true, email: false } },
          }),
        }),
      }),
      updateOne: async () => {},
    },
    "./push.service": {
      sendPushNotifications: async (payload) => {
        pushCalls.push(payload);
        return { successCount: 1, failureCount: 0, invalidTokens: [], errors: [] };
      },
    },
    "../email.service": { sendEmail: async () => ({ id: "mail-1" }) },
    "./emailTemplates": { generalNotificationTemplate: () => "<p>ok</p>" },
    "../../constants/notificationTypes": require("../constants/notificationTypes"),
  };

  const context = {
    module: { exports: {} },
    require: (id) => {
      assert.ok(id in dependencies, `Unexpected import: ${id}`);
      return dependencies[id];
    },
    console,
  };
  vm.runInNewContext(
    fs.readFileSync(require.resolve("../services/notification/notification.service"), "utf8"),
    context,
  );
  return context.module.exports;
}

test("dispatchNotification preserves high priority on Android for high and urgent notifications", async () => {
  const pushCalls = [];
  const { dispatchNotification, NOTIFICATION_TYPES } = loadNotificationService(pushCalls);

  await dispatchNotification({
    recipient: "user-1",
    type: NOTIFICATION_TYPES.MESSAGE_RECEIVED,
    title: "Msg",
    message: "Hello",
  });
  await dispatchNotification({
    recipient: "user-1",
    type: NOTIFICATION_TYPES.BOOKING_CREATED,
    title: "Booking",
    message: "Booked",
  });
  await dispatchNotification({
    recipient: "user-1",
    type: NOTIFICATION_TYPES.BOOKING_REQUEST,
    title: "Request",
    message: "Review",
  });
  await dispatchNotification({
    recipient: "user-1",
    type: NOTIFICATION_TYPES.SYSTEM,
    title: "System",
    message: "FYI",
  });

  assert.deepEqual(
    pushCalls.map((c) => c.priority),
    ["high", "high", "high", "default"],
  );
});

test("registerPushToken pulls the token from other user accounts before saving", async () => {
  const updateManyCalls = [];
  let saved = false;
  const userDoc = {
    pushTokens: [],
    save: async () => {
      saved = true;
    },
  };

  const dependencies = {
    "../../models/client/notification.schema": {},
    "../../models/client/user.schema": {
      findById: async () => userDoc,
      updateMany: async (filter, update) => {
        updateManyCalls.push({ filter, update });
      },
    },
    "../../models/client/event.schema": {},
    "../../models/client/eventCenter.schema": {},
    "../../models/client/conversation.schema": {},
    "../../models/client/coOrganiserInvitation.schema": {},
    "../../models/client/staffInvitation.schema": {},
    "../../services/notification/push.service": require("../services/notification/push.service"),
    "../../constants/notificationTypes": require("../constants/notificationTypes"),
  };

  const context = {
    module: { exports: {} },
    require: (id) => {
      assert.ok(id in dependencies, `Unexpected import: ${id}`);
      return dependencies[id];
    },
    console,
  };
  vm.runInNewContext(
    fs.readFileSync(require.resolve("../controllers/client/notification.controller"), "utf8"),
    context,
  );

  let jsonBody = null;
  const res = {
    status() {
      return this;
    },
    json(body) {
      jsonBody = body;
      return this;
    },
  };

  await context.module.exports.registerPushToken(
    {
      user: { id: "user-2" },
      body: { token: "ExponentPushToken[device-1]", platform: "android" },
    },
    res,
  );

  assert.equal(updateManyCalls.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(updateManyCalls[0])), {
    filter: { _id: { $ne: "user-2" }, "pushTokens.token": "ExponentPushToken[device-1]" },
    update: { $pull: { pushTokens: { token: "ExponentPushToken[device-1]" } } },
  });
  assert.equal(saved, true);
  assert.equal(userDoc.pushTokens.length, 1);
  assert.equal(jsonBody.success, true);
});
