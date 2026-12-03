const Health = require("../models/client/refundWorkerHealth.schema");

const FALSY_FLAGS = new Set(["false", "0", "no", "off"]);
const TRUTHY_FLAGS = new Set(["true", "1", "yes", "on"]);

/**
 * Determines whether the HTTP server process should run the embedded background
 * worker scheduler. Defaults to enabled when no external worker health URL is configured.
 *
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @returns {boolean}
 */
function shouldRunEmbeddedWorker(env = process.env) {
  if (env.NODE_ENV === "test") return false;

  const flag = (env.ENABLE_EMBEDDED_WORKER || "").trim().toLowerCase();
  if (FALSY_FLAGS.has(flag)) return false;
  if (TRUTHY_FLAGS.has(flag)) return true;

  return !((env.WORKER_HEALTH_URL || "").trim());
}

function hasUniqueNameIndex(indexes) {
  return Array.isArray(indexes) && indexes.some(
    (index) => index.unique && index.key?.name === 1 && Object.keys(index.key).length === 1,
  );
}

/**
 * Starts the lease-locked background scheduler inside the API process when enabled.
 * Never throws on missing indexes so HTTP serving stays resilient.
 *
 * @param {{ env?: NodeJS.ProcessEnv, healthModel?: any, startScheduler?: Function }} [deps]
 * @returns {Promise<{ stop: Function, active: Map }|null>}
 */
async function startEmbeddedWorker(deps = {}) {
  const env = deps.env || process.env;
  if (!shouldRunEmbeddedWorker(env)) return null;

  const healthModel = deps.healthModel || Health;
  try {
    let indexes = await healthModel.collection.indexes();
    if (!hasUniqueNameIndex(indexes)) {
      await healthModel.init();
      indexes = await healthModel.collection.indexes();
    }
    if (!hasUniqueNameIndex(indexes)) {
      console.error("[EMBEDDED WORKER] Skipping startup: worker lease unique index is missing.");
      return null;
    }
  } catch (err) {
    console.error("[EMBEDDED WORKER] Skipping startup:", err?.message || err);
    return null;
  }

  const startScheduler =
    deps.startScheduler || require("./workerScheduler.service").startScheduler;
  const scheduler = startScheduler();
  console.log("[EMBEDDED WORKER] Scheduler started");
  return scheduler;
}

module.exports = {
  shouldRunEmbeddedWorker,
  startEmbeddedWorker,
};
