const defaultAllowedOrigins = require("./allowedOrigins");

const envOrigins = (process.env.CORS_ALLOWED_ORIGINS || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

const allowedOrigins = [...new Set([...(process.env.NODE_ENV === "production" ? [] : defaultAllowedOrigins), ...envOrigins])];

const corsOptions = {
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }

    const corsError = new Error("Not allowed by CORS");
    corsError.status = 403;
    return callback(corsError);
  },
  credentials: true,
  optionsSuccessStatus: 200,
};

module.exports = corsOptions;
