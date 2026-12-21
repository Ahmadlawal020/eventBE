const mongoose = require("mongoose");
const SequenceCounter = require("../models/client/sequenceCounter.schema");

function formatSequenceNumber(prefix, year, seq) {
  const padded = String(seq).padStart(6, "0");
  return `${prefix}-${year}-${padded}`;
}

/**
 * Atomically allocates the next gap-free sequential document number (e.g. INV-2026-000001).
 */
async function nextSequentialNumber(
  prefix = "INV",
  year = new Date().getUTCFullYear(),
  session = null
) {
  const cleanPrefix = String(prefix || "DOC").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const cleanYear = Number.isInteger(year) ? year : new Date().getUTCFullYear();
  const key = `${cleanPrefix}:${cleanYear}`;

  const opts = { upsert: true, new: true };
  if (session) opts.session = session;

  const counter = await SequenceCounter.findOneAndUpdate(
    { _id: key },
    { $inc: { seq: 1 } },
    opts
  );
  return formatSequenceNumber(cleanPrefix, cleanYear, counter.seq);
}

/**
 * Ensures an Event Center booking (platform or walk-in manual) has a permanent,
 * immutable sequential invoice number persisted on its record.
 */
async function ensureVenueBookingInvoiceNumber({
  booking,
  opsRecord = null,
  eventCenterId = null,
} = {}) {
  if (!booking) return null;
  if (booking.invoiceNumber) return booking.invoiceNumber;
  if (opsRecord?.invoiceNumber) return opsRecord.invoiceNumber;

  if (mongoose.connection.readyState !== 1 && !SequenceCounter.findOneAndUpdate?.mock) {
    return null;
  }

  const refDate = booking.createdAt ? new Date(booking.createdAt) : new Date();
  const year = Number.isFinite(refDate.getTime())
    ? refDate.getUTCFullYear()
    : new Date().getUTCFullYear();
  const allocated = await nextSequentialNumber("INV", year);

  const rawId = String(booking._id || booking.bookingId || "");
  const isPlatform = mongoose.Types.ObjectId.isValid(rawId) && !rawId.startsWith("manual-");

  if (isPlatform) {
    const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
    const updated = await EventCenterBooking.findOneAndUpdate(
      {
        _id: rawId,
        $or: [
          { invoiceNumber: null },
          { invoiceNumber: "" },
          { invoiceNumber: { $exists: false } },
        ],
      },
      { $set: { invoiceNumber: allocated } },
      { new: true }
    )
      .select("invoiceNumber")
      .lean();
    if (updated?.invoiceNumber) return updated.invoiceNumber;
    const existing = await EventCenterBooking.findById(rawId).select("invoiceNumber").lean();
    return existing?.invoiceNumber || allocated;
  }

  if (eventCenterId && rawId) {
    const BookingOperations = require("../models/client/bookingOperations.schema");
    const { paymentSummary } = require("./bookingOperations.service");
    const openingPaidMinor = booking ? paymentSummary(booking, {}).paidMinor : 0;
    const opId = `${eventCenterId}:${rawId}`;
    const updated = await BookingOperations.findOneAndUpdate(
      {
        _id: opId,
        $or: [
          { invoiceNumber: null },
          { invoiceNumber: "" },
          { invoiceNumber: { $exists: false } },
        ],
      },
      {
        $set: { invoiceNumber: allocated },
        $setOnInsert: {
          eventCenter: eventCenterId,
          bookingId: rawId,
          openingPaidMinor,
        },
      },
      { upsert: true, new: true }
    )
      .select("invoiceNumber")
      .lean();
    if (updated?.invoiceNumber) return updated.invoiceNumber;
    const existing = await BookingOperations.findById(opId).select("invoiceNumber").lean();
    return existing?.invoiceNumber || allocated;
  }

  return allocated;
}

module.exports = {
  formatSequenceNumber,
  nextSequentialNumber,
  ensureVenueBookingInvoiceNumber,
};
