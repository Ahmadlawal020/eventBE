const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
test("venue payment history scopes list and count to buyer and includes failed refunds in review", async () => {
  const calls = {};
  const chain = {};
  for (const method of ["populate", "select", "sort", "skip", "limit"]) chain[method] = value => { calls[method] = value; return chain; };
  chain.lean = async () => [{ _id: "venue-payment", paymentResolutionRequired: true }];
  const model = { find: filter => { calls.find = filter; return chain; }, countDocuments: async filter => { calls.count = filter; return 1; } };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../controllers/client/eventCenterTicket.controller.js"), "utf8"), {
    module, require(name) {
      if (name.endsWith("eventCenterBooking.schema")) return model;
      if (name === "../../services/payment") return { getPaymentGateway: () => ({}) };
      return {};
    },
  });
  const handler = module.exports.getMyTickets;
  let body;
  const response = { json: value => { body = value; }, status: () => response };
  await handler({ user: { id: "buyer-1" }, query: { needsAttention: "true", page: "2", limit: "10" } }, response);
  const ownerClause = {
    $or: [
      { buyer: "buyer-1", saleChannel: { $ne: "MERCHANT" } },
      { recipientUser: "buyer-1" },
    ],
  };
  assert.deepEqual(JSON.parse(JSON.stringify(calls.find)), {
    $and: [
      ownerClause,
      {
        $or: [
          { paymentResolutionRequired: true },
          { paymentStatus: "FAILED_REFUND" },
          { "refund.state": { $in: ["PENDING_APPROVAL", "QUEUED", "PENDING", "NEEDS_ATTENTION"] } },
        ],
      },
    ],
  });
  assert.equal(calls.find, calls.count);
  assert.match(calls.select, /paymentResolutionRequired/);
  assert.match(calls.select, /paymentResolution/);
  assert.equal(calls.skip, 10);
  assert.equal(body.pagination.total, 1);
  await handler({ user: { id: "buyer-2" }, query: {} }, response);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.find)), {
    $or: [
      { buyer: "buyer-2", saleChannel: { $ne: "MERCHANT" } },
      { recipientUser: "buyer-2" },
    ],
  });
});
