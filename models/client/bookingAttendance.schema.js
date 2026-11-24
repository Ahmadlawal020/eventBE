const mongoose = require("mongoose");
const auditSchema = new mongoose.Schema({
  status: { type: String, enum: ["ATTENDED", "NO_SHOW", "UNCHECKED_IN"], required: true },
  previousStatus: String,
  actor: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  actorRole: String,
  actorSnapshot: { name: String, email: String, role: String },
  at: { type: Date, required: true },
  reason: { type: String, maxlength: 500 },
  method: { type: String, enum: ["MANUAL", "QR"], required: true },
  proofVerified: Boolean,
}, { _id: false });
const schema = new mongoose.Schema({
  _id: { type: String, required: true },
  eventCenter: { type: mongoose.Schema.Types.ObjectId, ref: "EventCenter", required: true, index: true },
  bookingId: { type: String, required: true },
  sessionId: { type: String, required: true },
  status: { type: String, enum: ["ATTENDED", "NO_SHOW", "UNCHECKED_IN"], required: true },
  revision: { type: Number, required: true },
  // State and its audit entry are written atomically in the same document.
  audit: { type: [auditSchema], required: true },
}, { timestamps: true });
for (const hook of ["findOneAndDelete", "deleteMany"]) {
  schema.pre(hook, function () { throw new Error("Booking attendance records cannot be deleted."); });
}
schema.pre("deleteOne", { document: true, query: true }, function () {
  throw new Error("Booking attendance records cannot be deleted.");
});
schema.index({ eventCenter: 1, bookingId: 1, sessionId: 1 }, { unique: true });
module.exports = mongoose.model("BookingAttendance", schema);
