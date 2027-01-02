const User = require("../models/client/user.schema");
const ReferralEarning = require("../models/client/referralEarning.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const { ensureUserReferralCode, processReferralCommission } = require("./referral.service");

// Bounded round-robin scans recover missed commissions, reflect refunds and backfill old users.
// Checkpoints only optimize scans; restarting or running multiple workers is safe.
const reconcileReferrals = async (limit = 100) => {
  let failed = 0;

  // Fast sweep for pending earnings that may now be ready to vest (event ended or venue checked in).
  try {
    const duePending = await ReferralEarning.find({
      status: "PENDING",
      $or: [
        { sourceType: "EVENT_CENTER_BOOKING" },
        { vestsAt: null },
        { vestsAt: { $lte: new Date() } },
      ],
    })
      .select("sourceType bookingId")
      .sort({ vestsAt: 1, _id: 1 })
      .limit(limit)
      .lean();
    for (const pending of duePending || []) {
      try {
        await processReferralCommission({
          sourceType: pending.sourceType,
          bookingId: pending.bookingId,
          notify: true,
        });
      } catch (error) {
        failed++;
        console.error(
          "[REFERRAL VESTING SWEEP]",
          pending.sourceType,
          String(pending.bookingId),
          error.message,
        );
      }
    }
  } catch (error) {
    failed++;
    console.error("[REFERRAL VESTING SWEEP]", error.message);
  }

  const users = await User.find({ $or: [{ referralCode: { $exists: false } }, { referralCode: null }, { referralCode: "" }] })
    .select("_id").limit(limit).lean();
  for (const user of users) await ensureUserReferralCode(user._id);
  for (const [sourceType, Model] of [["EVENT_TICKET", EventBooking], ["EVENT_CENTER_BOOKING", EventCenterBooking]]) {
    const checkpoints = require("mongoose").connection.collection("worker_scan_checkpoints");
    const cursor = (await checkpoints.findOne({ _id: "referral:" + sourceType }))?.cursor;
    const query = cursor ? { _id: { $gt: cursor } } : {};
    const bookings = await Model.find(query).select("_id").sort({ _id: 1 }).limit(limit).lean();
    for (const booking of bookings) {
      try {
        await processReferralCommission({ sourceType, bookingId: booking._id, notify: false });
      } catch (error) {
        // Failed bookings are retried on the next full scan without blocking other bookings.
        failed++; console.error("[REFERRAL RECONCILIATION]", sourceType, String(booking._id), error.message);
      }
    }
    await checkpoints.updateOne({ _id: "referral:" + sourceType }, { $set: { cursor: bookings.length === limit ? bookings[bookings.length - 1]._id : null } }, { upsert: true });
  }
  return { failed };
};
module.exports = { reconcileReferrals };
