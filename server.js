const app = require("./app");
const mongoose = require("mongoose");
const { logEvents } = require("./middleware/logger");
const { startEmbeddedWorker } = require("./services/embeddedWorker.service");
const PORT = process.env.PORT || 5001;

// Validate critical environment variables at startup (fail-closed)
require("./utils/qr");
if (!process.env.ACCESS_TOKEN_SECRET || !process.env.REFRESH_TOKEN_SECRET) {
  throw new Error(
    "FATAL: ACCESS_TOKEN_SECRET and REFRESH_TOKEN_SECRET must be set in environment variables.",
  );
}

let server;
let embeddedScheduler = null;
let closing = false;

const startHttpServer = () => {
  if (server) return;
  console.log("connected to MongoDB");
  require("./services/financeSettings.service")
    .readFinanceSettings()
    .catch(() => {});
  // Runs embedded background scheduler on single-service deployments when enabled.
  server = app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    startEmbeddedWorker()
      .then((scheduler) => {
        if (!scheduler) return;
        if (!closing) {
          embeddedScheduler = scheduler;
        } else if (typeof scheduler.stop === "function") {
          void scheduler.stop();
        }
      })
      .catch((err) => {
        console.error("[EMBEDDED WORKER]", err?.message || err);
      });
  });
};

if (mongoose.connection.readyState === 1) {
  startHttpServer();
} else {
  mongoose.connection.once("open", startHttpServer);
}

mongoose.connection.on("error", (err) => {
  console.log(err);
  logEvents(
    `${err.no}: ${err.code}\t${err.syscall}\t${err.hostname}`,
    "mongoErrLog.log",
  );
});

// Graceful Shutdown Handling with re-entrancy guard and forced deadline
const gracefulShutdown = (signal, exitCode = 0) => {
  if (closing) return;
  closing = true;
  console.log(
    `${signal} signal received: closing HTTP server and MongoDB connection...`,
  );
  const deadline = setTimeout(() => {
    console.error("Shutdown deadline exceeded; forcing exit.");
    process.exit(exitCode || 1);
  }, 15000);
  deadline.unref();

  const closeMongo = () =>
    mongoose.connection
      .close(false)
      .then(() => {
        clearTimeout(deadline);
        console.log("MongoDB connection closed.");
        process.exit(exitCode);
      })
      .catch((err) => {
        clearTimeout(deadline);
        console.error("Error closing MongoDB connection:", err);
        process.exit(1);
      });

  const stopEmbeddedScheduler = async () => {
    if (!embeddedScheduler || typeof embeddedScheduler.stop !== "function") return;
    try {
      await embeddedScheduler.stop();
    } catch (err) {
      console.error("Error stopping embedded worker scheduler:", err);
    } finally {
      embeddedScheduler = null;
    }
  };

  if (server) {
    server.close(async () => {
      console.log("HTTP server closed.");
      await stopEmbeddedScheduler();
      closeMongo();
    });
  } else {
    void stopEmbeddedScheduler().then(closeMongo);
  }
};

process.on("SIGTERM", () => gracefulShutdown("SIGTERM", 0));
process.on("SIGINT", () => gracefulShutdown("SIGINT", 0));

process.on("unhandledRejection", (reason, promise) => {
  console.error("Unhandled Rejection at:", promise, "reason:", reason);
  logEvents(`Unhandled Rejection: ${reason}`, "errLog.log");
});

process.on("uncaughtException", (error) => {
  console.error("Uncaught Exception thrown:", error);
  logEvents(
    `Uncaught Exception: ${error.stack || error.message}`,
    "errLog.log",
  );
  gracefulShutdown("uncaughtException", 1);
});
