const { Resend } = require("resend");
const { getPlatformEmailDefaults, isValidEmailAddress } = require("../config/platformEmails");

let resendInstance = null;

function getResendClient() {
  if (!resendInstance) {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      console.warn("[EMAIL SERVICE] RESEND_API_KEY is not configured in environment.");
      return null;
    }
    resendInstance = new Resend(apiKey);
  }
  return resendInstance;
}

/**
 * Send an email via Resend
 * @param {Object} options
 * @param {string} options.to - Recipient email
 * @param {string} options.subject - Email subject
 * @param {string} options.html - HTML body
 * @param {string|null} [options.replyTo] - Optional Reply-To override (pass null to omit)
 * @param {string} [options.idempotencyKey] - Optional Resend idempotency key
 * @returns {Promise<Object>} Resend API response or null
 */
async function sendEmail({ to, subject, html, replyTo, idempotencyKey }) {
  if (process.env.NODE_ENV === "test") {
    return { id: "test-email-id", to, subject };
  }

  const client = getResendClient();
  if (!client) {
    console.warn(`[EMAIL SERVICE] Skipping email to ${to}: Resend client not initialized.`);
    return null;
  }

  const fromEmail = (process.env.EMAIL_FROM || "").trim() || "Munasaba <onboarding@resend.dev>";
  const hasReplyToEnv = Boolean(
    process.env.EMAIL_REPLY_TO || process.env.SUPPORT_EMAIL || process.env.PLATFORM_EMAIL_DOMAIN
  );
  let resolvedReplyTo;
  if (replyTo === null) {
    resolvedReplyTo = undefined;
  } else if (isValidEmailAddress(replyTo)) {
    resolvedReplyTo = replyTo.trim().toLowerCase();
  } else if (hasReplyToEnv) {
    resolvedReplyTo = getPlatformEmailDefaults(process.env).replyToEmail;
  }

  const { data, error } = await client.emails.send({
    from: fromEmail,
    to,
    subject,
    html,
    ...(resolvedReplyTo ? { replyTo: resolvedReplyTo } : {}),
  }, idempotencyKey ? { idempotencyKey } : undefined);

  if (error) {
    throw new Error(`Resend email error: ${error.message}`);
  }

  return data;
}

module.exports = { sendEmail };
