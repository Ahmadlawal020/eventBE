const { Resend } = require("resend");
const { getPlatformEmailDefaults, isValidEmailAddress, pickEmail } = require("../config/platformEmails");
const platformSettingsService = require("./platformSettings.service");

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

async function resolveReplyToEmail(replyTo) {
  if (replyTo === null) {
    return undefined;
  }
  if (isValidEmailAddress(replyTo)) {
    return replyTo.trim().toLowerCase();
  }
  const settings = await platformSettingsService.getPlatformSettings();
  const fallbackDefaults = getPlatformEmailDefaults(process.env);
  return pickEmail(settings?.replyToEmail || settings?.supportEmail, fallbackDefaults.replyToEmail);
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
  const resolvedReplyTo = await resolveReplyToEmail(replyTo);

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

module.exports = { sendEmail, resolveReplyToEmail, getResendClient };
