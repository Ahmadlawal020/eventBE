const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const maintenanceGate = require("../middleware/maintenanceGate");
const platformSettingsService = require("../services/platformSettings.service");
const Message = require("../models/client/message.schema");

function mockRes() {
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

test("maintenanceGate blocks client API routes when maintenanceMode is active while allowing admin, health, and webhooks", async (t) => {
  const originalGet = platformSettingsService.getPlatformSettings;
  t.after(() => {
    platformSettingsService.getPlatformSettings = originalGet;
  });

  // Patch the module export read by re-requiring with mocked getPlatformSettings
  const serviceModulePath = require.resolve("../services/platformSettings.service");
  const gateModulePath = require.resolve("../middleware/maintenanceGate");
  const originalCache = require.cache[serviceModulePath];

  require.cache[serviceModulePath] = {
    id: serviceModulePath,
    filename: serviceModulePath,
    loaded: true,
    exports: {
      ...platformSettingsService,
      getPlatformSettings: async () => ({
        ...platformSettingsService.DEFAULT_PLATFORM_SETTINGS,
        maintenanceMode: true,
      }),
    },
  };
  delete require.cache[gateModulePath];
  const activeGate = require("../middleware/maintenanceGate");

  t.after(() => {
    require.cache[serviceModulePath] = originalCache;
    delete require.cache[gateModulePath];
  });

  // 1. Client route should be gated with 503
  const clientRes = mockRes();
  let clientNext = false;
  await activeGate({ path: "/events" }, clientRes, () => {
    clientNext = true;
  });
  assert.equal(clientNext, false);
  assert.equal(clientRes.statusCode, 503);
  assert.equal(clientRes.body?.code, "MAINTENANCE_MODE");

  // 2. Admin routes must remain accessible
  let adminNext = false;
  await activeGate({ path: "/admin/settings" }, mockRes(), () => {
    adminNext = true;
  });
  assert.equal(adminNext, true);

  // 3. Payment webhooks must remain accessible
  let webhookNext = false;
  await activeGate({ path: "/webhooks/payment" }, mockRes(), () => {
    webhookNext = true;
  });
  assert.equal(webhookNext, true);

  // 4. Health checks must remain accessible
  let healthNext = false;
  await activeGate({ path: "/health" }, mockRes(), () => {
    healthNext = true;
  });
  assert.equal(healthNext, true);
});

test("Message schema uses senderModel refPath defaulting to User and supporting Staff", () => {
  const senderPath = Message.schema.path("sender");
  const senderModelPath = Message.schema.path("senderModel");
  assert.equal(senderPath.options.refPath, "senderModel");
  assert.deepEqual(senderModelPath.enumValues, ["User", "Staff"]);

  const doc = new Message({
    conversationId: "507f1f77bcf86cd799439011",
    sender: "507f1f77bcf86cd799439012",
    receiver: "507f1f77bcf86cd799439013",
    content: "Hello",
    contextType: "Event",
    contextId: "507f1f77bcf86cd799439014",
  });
  assert.equal(doc.senderModel, "User");
});

test("management routes and controllers do not directly import client controllers", () => {
  const serverRoot = path.join(__dirname, "..");
  const dirs = [
    path.join(serverRoot, "routes", "management"),
    path.join(serverRoot, "controllers", "management"),
  ];

  for (const dir of dirs) {
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith(".js")) continue;
      const content = fs.readFileSync(path.join(dir, file), "utf8");
      assert.equal(
        /controllers\/client\/|\.\.\/client\//.test(content),
        false,
        `${file} must not directly import client controllers`,
      );
    }
  }
});
