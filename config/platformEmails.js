const DEFAULT_EMAIL_DOMAIN = "munasabahub.com";
const SIMPLE_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOMAIN_REGEX = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/;

function isValidEmailAddress(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 200 && SIMPLE_EMAIL_REGEX.test(trimmed);
}

function normalizeEmailDomain(value) {
  if (typeof value !== "string") return DEFAULT_EMAIL_DOMAIN;
  let cleaned = value.trim().toLowerCase();
  if (!cleaned) return DEFAULT_EMAIL_DOMAIN;
  cleaned = cleaned.replace(/^https?:\/\//, "").replace(/^@+/, "");
  cleaned = cleaned.split(/[/?#]/)[0].trim();
  return DOMAIN_REGEX.test(cleaned) ? cleaned : DEFAULT_EMAIL_DOMAIN;
}

function pickEmail(candidate, fallback) {
  if (isValidEmailAddress(candidate)) {
    return candidate.trim().toLowerCase();
  }
  return fallback;
}

function getPlatformEmailDefaults(env = process.env) {
  const domain = normalizeEmailDomain(env.PLATFORM_EMAIL_DOMAIN);
  const supportEmail = pickEmail(env.SUPPORT_EMAIL, `support@${domain}`);
  const safetyEmail = pickEmail(env.SAFETY_EMAIL, `safety@${domain}`);
  const feedbackEmail = pickEmail(env.FEEDBACK_EMAIL, `feedback@${domain}`);
  const legalEmail = pickEmail(env.LEGAL_EMAIL, `legal@${domain}`);
  const privacyEmail = pickEmail(env.PRIVACY_EMAIL, `privacy@${domain}`);
  const replyToEmail = pickEmail(env.EMAIL_REPLY_TO, supportEmail);

  return {
    domain,
    supportEmail,
    safetyEmail,
    feedbackEmail,
    legalEmail,
    privacyEmail,
    replyToEmail,
  };
}

module.exports = {
  DEFAULT_EMAIL_DOMAIN,
  SIMPLE_EMAIL_REGEX,
  isValidEmailAddress,
  normalizeEmailDomain,
  pickEmail,
  getPlatformEmailDefaults,
};
