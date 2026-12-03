const { randomUUID } = require("crypto");
const Outbox = require("../models/client/notificationOutbox.schema");
const Notification = require("../models/client/notification.schema");
const User = require("../models/client/user.schema");
const { sendEmail } = require("./email.service");
const { generalNotificationTemplate } = require("./notification/emailTemplates");
const { TYPE_CONFIG, NOTIFICATION_CATEGORIES, isChannelEnabled, resolveNotificationRole } = require("../constants/notificationTypes");

let drainTimer = null;
let drainInFlight = false;

function scheduleImmediateDrain(hasSession) {
  if (
    typeof process === "undefined" ||
    process.env.NODE_ENV === "test" ||
    process.env.DISABLE_IMMEDIATE_OUTBOX_DRAIN === "true"
  ) {
    return;
  }
  if (drainInFlight || drainTimer) return;
  drainTimer = setTimeout(async () => {
    drainTimer = null;
    drainInFlight = true;
    try {
      await processRefundNotices({ limit: 25, delayMs: 200 });
    } catch (err) {
      console.error("[OUTBOX DRAIN]", err?.message || err);
    } finally {
      drainInFlight = false;
    }
  }, hasSession ? 1000 : 50);
  if (typeof drainTimer?.unref === "function") drainTimer.unref();
}

async function queueNotices(notices, session) {
  if (!notices.length) return;
  await Outbox.bulkWrite(notices.map(notice => ({
    updateOne: { filter: { key: notice.key }, update: { $setOnInsert: {
      ...notice, completedAt: null, attempts: 0, nextAttemptAt: new Date(), lockedUntil: new Date(0),
    } }, upsert: true },
  })), { session });
  scheduleImmediateDrain(Boolean(session));
}

function cancellationNotices(event, recipients) {
  return [...new Set(recipients.map(String))].map(recipient => ({
    key: `event-cancelled:${event._id}:${recipient}`,
    recipient, sender: event.createdBy, type: "EVENT_CANCELLED",
    title: `Event cancelled: ${event.title}`,
    message: `"${event.title}" has been cancelled. Entry is closed. ${event.lifecycle?.cancellationMessage || ""} Open your ticket to see any refund owed to its current holder.`,
    data: { eventId: String(event._id), screen: "Tickets" },
  }));
}

// Each channel is persisted separately. Retrying email cannot duplicate the in-app notice.
async function deliverNotice(notice, token) {
  const filter = { _id: notice._id, lockToken: token };
  const user = await User.findById(notice.recipient).select("firstName email pushTokens notificationPreferences").lean();
  if (!user) throw Object.assign(new Error("Notification recipient no longer exists"), { permanent: true });
  const targetRole = resolveNotificationRole({
    type: notice.type,
    title: notice.title,
    data: notice.data,
    targetRole: notice.targetRole,
  });
  const category = TYPE_CONFIG[notice.type]?.category || NOTIFICATION_CATEGORIES.SYSTEM;
  const priority = TYPE_CONFIG[notice.type]?.priority || "urgent";
  const configuredChannels = notice.channels || TYPE_CONFIG[notice.type]?.defaultChannels || ["in_app", "push", "email"];
  const enabled = channel => configuredChannels.includes(channel) && isChannelEnabled(user.notificationPreferences, category, channel, notice.type);
  if (!notice.inAppSentAt) {
    await Notification.updateOne({ _id: notice._id }, { $setOnInsert: {
      recipient: notice.recipient, sender: notice.sender, type: notice.type,
      category,
      targetRole,
      title: notice.title, message: notice.message, priority,
      data: { ...notice.data, type: notice.type, ...(targetRole ? { targetRole } : {}) },
    } }, { upsert: true, runValidators: true });
    await Outbox.updateOne(filter, { $set: { inAppSentAt: new Date() } });
  }
  let pushFailure = false;
  if (!notice.pushSentAt) {
    const uniqueTokens = [...new Set((user.pushTokens || []).map(t => t.token).filter(Boolean))];
    if (enabled("push") && uniqueTokens.length > 0) {
      const { sendPushNotifications } = require("./notification/push.service");
      for (const tokenValue of uniqueTokens) {
        const tokenHash = require("crypto").createHash("sha256").update(tokenValue).digest("hex");
        if (notice.pushDelivered?.includes(tokenHash)) continue;
        const result = await sendPushNotifications({
          tokens: [tokenValue],
          title: notice.title,
          body: notice.message,
          data: { ...notice.data, type: notice.type, ...(targetRole ? { targetRole } : {}), notificationId: String(notice._id) },
        });
        if (result.invalidTokens?.includes(tokenValue)) {
          await User.updateOne({ _id: notice.recipient }, { $pull: { pushTokens: { token: tokenValue } } });
        }
        if (result.successCount || result.invalidTokens?.includes(tokenValue)) {
          await Outbox.updateOne(filter, { $addToSet: { pushDelivered: tokenHash } });
        } else {
          pushFailure = true;
        }
      }
    }
    if (!pushFailure) await Outbox.updateOne(filter, { $set: { pushSentAt: new Date() } });
  }
  if (!notice.emailSentAt && !enabled("email")) {
    await Outbox.updateOne(filter, { $set: { emailSentAt: new Date() } });
  }
  if (!notice.emailSentAt && enabled("email")) {
    if (!user.email) throw Object.assign(new Error("Notification recipient has no email address"), { permanent: true });
    const result = await sendEmail({
      to: user.email, subject: notice.title,
      html: notice.receipt
        ? generalNotificationTemplate({ recipientName: user.firstName, title: notice.title,
            message: notice.message + " Date: " + (notice.receipt.eventDate ? new Date(notice.receipt.eventDate).toISOString() : "See ticket") +
              ". Total: " + notice.receipt.currency + " " + (notice.receipt.totalAmount / 100).toFixed(2) +
              ". Venue: " + (notice.receipt.venueName || "See ticket") })
        : generalNotificationTemplate({ recipientName: user.firstName, title: notice.title, message: notice.message }),
      idempotencyKey: `refund-notice/${notice._id}`,
    });
    if (!result?.id) throw new Error("Email provider is not configured or did not accept the email");
    await Outbox.updateOne(filter, { $set: { emailSentAt: new Date() } });
  }
  if (pushFailure) throw new Error("Push delivery needs retry");
  await Outbox.updateOne(filter, { $set: { completedAt: new Date(), lastError: null, lockedUntil: new Date(0) } });
}

async function processRefundNotices({ limit = 25, delayMs = 600 } = {}) {
  let processed = 0;
  for (let i = 0; i < limit; i++) {
    const now = new Date();
    const token = randomUUID();
    const notice = await Outbox.findOneAndUpdate({
      completedAt: null, failedAt: null, nextAttemptAt: { $lte: now }, lockedUntil: { $lte: now },
    }, { $set: { lockToken: token, lockedUntil: new Date(Date.now() + 5 * 60000) }, $inc: { attempts: 1 } },
    { new: true, sort: { nextAttemptAt: 1 } });
    if (!notice) break;
    try { await deliverNotice(notice, token); }
    catch (error) {
      await Outbox.updateOne({ _id: notice._id, lockToken: token }, { $set: {
        failedAt: error.permanent || notice.attempts >= 12 ? new Date() : null,
        lastError: String(error.message).slice(0, 500), lockedUntil: new Date(0),
        nextAttemptAt: new Date(Date.now() + Math.min(86400000, 60000 * 2 ** Math.min(notice.attempts, 10))),
      } });
      console.error("[REFUND NOTICE RETRY]", String(notice._id), error.message);
    }
    processed++;
    if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
  }
  return processed;
}
module.exports = { queueNotices, cancellationNotices, processRefundNotices, deliverNotice };
