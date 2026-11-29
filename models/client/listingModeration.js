const mongoose = require("mongoose");

const BLOCKED = ["UNLISTED", "CANCELLED"];
module.exports = function listingModeration(schema) {
  schema.add({
    moderation: {
      status: { type: String, enum: ["PENDING", "APPROVED", ...BLOCKED], default: "PENDING" },
      reason: { type: String, maxlength: 2000 },
      reviewedAt: Date,
      reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Staff" },
      history: [{
        decision: String,
        reason: String,
        previousStatus: String,
        listingStatus: String,
        reviewer: { type: mongoose.Schema.Types.ObjectId, ref: "Staff" },
        createdAt: { type: Date, default: Date.now },
      }],
    },
  });
  schema.path("moderation.history").select(false);
  schema.index({ "moderation.status": 1, status: 1, createdAt: -1 });
  // Covers organiser updates, verification sync and legacy admin status endpoints.
  // Terminal or downward states (UNLISTED, CANCELLED, COMPLETED) remain allowed so
  // organisers can still cancel (creating buyer refunds) and the completion worker
  // can close ended events even after a moderator has unlisted them.
  const ALLOWED_WHILE_BLOCKED = ["UNLISTED", "CANCELLED", "COMPLETED"];
  schema.pre(["findOneAndUpdate", "updateOne", "updateMany"], function () {
    const update = this.getUpdate() || {};
    const values = { ...update, ...update.$set };
    if (values.status && !ALLOWED_WHILE_BLOCKED.includes(values.status) &&
      !["APPROVED", "UNLISTED", "CANCELLED"].includes(values["moderation.status"])) {
      this.where({ "moderation.status": { $nin: BLOCKED } });
    }
  });
  schema.pre("validate", function () {
    if (this.isModified("status") && !ALLOWED_WHILE_BLOCKED.includes(this.status) && BLOCKED.includes(this.moderation?.status)) {
      this.invalidate("status", "A moderator must restore this listing before it can be published.");
    }
  });
};
