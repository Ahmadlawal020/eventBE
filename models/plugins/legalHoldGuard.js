const mongoose = require("mongoose");

function legalHoldPlugin(schema, options = {}) {
  const label = options.label || "Record";

  schema.add({
    legalHold: {
      active: { type: Boolean, default: false, index: true },
      reason: { type: String, default: "", maxlength: 500 },
      placedAt: { type: Date, default: null },
      placedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Staff", default: null },
      releasedAt: { type: Date, default: null },
      releasedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Staff", default: null },
    },
  });

  schema.pre("deleteOne", { document: true, query: false }, function (next) {
    if (this.legalHold?.active) {
      const err = new Error(`${label} is under an active legal hold and cannot be deleted.`);
      err.status = 409;
      err.statusCode = 409;
      return next(err);
    }
    next();
  });
}

module.exports = legalHoldPlugin;
