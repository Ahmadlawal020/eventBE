const { format } = require("date-fns");
const { v4: uuid } = require("uuid");
const fs = require("fs");
const fsPromises = require("fs").promises;
const path = require("path");

const MAX_LOG_BYTES = 5 * 1024 * 1024; // 5 MB per log file
const MAX_ROTATED_FILES = 3;

const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:token|access_token|accessToken|refresh_token|refreshToken|resetToken|otp|code|password|secret|signature|api_key|apiKey)=)[^&#\s]*/gi;
const BEARER_TOKEN_RE = /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
const EMAIL_IN_QUERY_RE = /([?&](?:email|newEmail)=)[^&#\s]*/gi;

function redactSensitiveLogText(input) {
  if (!input) return "";
  return String(input)
    .replace(SENSITIVE_QUERY_PARAM_RE, "$1[REDACTED]")
    .replace(EMAIL_IN_QUERY_RE, "$1[REDACTED_EMAIL]")
    .replace(BEARER_TOKEN_RE, "$1[REDACTED]");
}

async function rotateIfNeeded(filePath) {
  try {
    const stat = await fsPromises.stat(filePath);
    if (stat.size < MAX_LOG_BYTES) return;

    const ext = path.extname(filePath);
    const base = filePath.slice(0, filePath.length - ext.length);

    for (let i = MAX_ROTATED_FILES - 1; i >= 1; i -= 1) {
      const older = `${base}.${i}${ext}`;
      const next = `${base}.${i + 1}${ext}`;
      if (fs.existsSync(older)) {
        await fsPromises.rename(older, next).catch(() => {});
      }
    }
    await fsPromises.rename(filePath, `${base}.1${ext}`).catch(() => {});
  } catch (err) {
    if (err.code !== "ENOENT") {
      // Non-fatal: never crash request handling due to log rotation
    }
  }
}

const logEvents = async (message, logFileName) => {
  const dateTime = format(new Date(), "yyyyMMdd\tHH:mm:ss");
  const safeMessage = redactSensitiveLogText(message);
  const logItem = `${dateTime}\t${uuid()}\t${safeMessage}\n`;

  try {
    const logsDir = path.join(__dirname, "..", "logs");
    if (!fs.existsSync(logsDir)) {
      await fsPromises.mkdir(logsDir, { recursive: true });
    }
    const targetFile = path.join(logsDir, path.basename(logFileName));
    await rotateIfNeeded(targetFile);
    await fsPromises.appendFile(targetFile, logItem);
  } catch (err) {
    console.log(err);
  }
};

const logger = (req, res, next) => {
  const incomingId = req.headers?.["x-request-id"];
  const requestId =
    typeof incomingId === "string" && /^[a-zA-Z0-9_-]{8,80}$/.test(incomingId)
      ? incomingId
      : uuid();
  req.requestId = requestId;
  if (typeof res?.setHeader === "function") {
    res.setHeader("X-Request-Id", requestId);
  }

  const safeUrl = redactSensitiveLogText(req.url);
  logEvents(`${requestId}\t${req.method}\t${safeUrl}\t${req.headers.origin || "-"}`, "reqLog.log");
  if (process.env.NODE_ENV !== "test") {
    console.log(`${req.method} ${req.path}`);
  }
  next();
};

module.exports = { logEvents, logger, redactSensitiveLogText, MAX_LOG_BYTES };
