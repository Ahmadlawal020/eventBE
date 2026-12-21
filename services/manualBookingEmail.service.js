const crypto = require("crypto");
const Operations = require("../models/client/bookingOperations.schema");

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const hash = value => crypto.createHash("sha256").update(value).digest("hex");

const escape = value =>
  String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[char]));

const normalizeClientEmail = email => String(email || "").trim();

const isValidEmail = email => {
  const address = normalizeClientEmail(email);
  return Boolean(address && address.length <= 254 && EMAIL_PATTERN.test(address));
};

function assertValidOptionalEmail(email) {
  const address = normalizeClientEmail(email);
  if (!address) return "";
  if (!isValidEmail(address)) {
    throw Object.assign(
      new Error("Enter a valid customer email address to receive the booking code."),
      { status: 400 },
    );
  }
  return address;
}

const formatMinorMoney = (minor, currency = "NGN") =>
  `${currency || "NGN"} ${(Number(minor || 0) / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

const formatVenueAddress = venue => {
  const loc = venue?.location || {};
  if (loc.addressString && String(loc.addressString).trim()) {
    return String(loc.addressString).trim();
  }
  return [loc.street, loc.area || loc.locality || loc.district, loc.city, loc.state, loc.country]
    .map(part => String(part || "").trim())
    .filter(Boolean)
    .join(", ");
};

const formatDateShort = value => {
  if (!value) return "";
  const iso =
    value instanceof Date
      ? value.toISOString().slice(0, 10)
      : String(value).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return String(value);
  const parsed = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleDateString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
};

const formatSchedule = (dates = [], unit = "day") => {
  if (!Array.isArray(dates) || !dates.length) return [];
  return dates
    .map(item => {
      const dateText = formatDateShort(item?.date);
      if (!dateText) return "";
      if (item?.startTime && item?.endTime) {
        return `${dateText} · ${item.startTime} – ${item.endTime}`;
      }
      if (unit === "hour" && item?.startTime) {
        return `${dateText} · ${item.startTime}`;
      }
      return `${dateText} (All day)`;
    })
    .filter(Boolean);
};

const formatPaymentMethod = method => ({
  BANK_TRANSFER: "Bank transfer",
  CASH: "Cash",
  POS: "POS",
  OTHER: "Other",
}[method] || "");

const formatPaymentStatus = status => ({
  paid: "Paid in full",
  COMPLETED: "Paid in full",
  partially_paid: "Partially paid",
  PARTIALLY_PAID: "Partially paid",
  pending: "Pending",
  PENDING: "Pending",
}[status] || "");

const maskAccountNumber = accountNumber => {
  const clean = String(accountNumber || "").trim();
  if (!clean) return "";
  return clean.length >= 4 ? `••••${clean.slice(-4)}` : clean;
};

function renderManualEmailHtml({
  subject,
  heading,
  recipientName,
  intro,
  venueName,
  details = [],
  sections = [],
  note = "",
  claimBlock = null,
}) {
  const safeTitle = escape(subject || heading || "Booking update");
  const safeVenue = escape(venueName || "Venue");
  const visibleDetails = (details || []).filter(
    row => row && row.label && row.value !== undefined && row.value !== null && String(row.value).trim() !== "",
  );

  const detailRowsHtml = visibleDetails
    .map(
      (row, idx) => `
      <tr>
        <td style="padding:9px 0;${idx < visibleDetails.length - 1 ? "border-bottom:1px solid #23232A;" : ""}color:#94A3B8;font-size:14px;vertical-align:top;width:42%;">${escape(row.label)}</td>
        <td style="padding:9px 0;${idx < visibleDetails.length - 1 ? "border-bottom:1px solid #23232A;" : ""}color:#FFFFFF;font-size:14px;font-weight:600;text-align:right;vertical-align:top;word-break:break-word;">${escape(row.value)}</td>
      </tr>`,
    )
    .join("");

  const detailsCardHtml = visibleDetails.length
    ? `<div style="background-color:#121215;border:1px solid #2D2D35;border-radius:14px;padding:16px 20px;margin:20px 0;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
          ${detailRowsHtml}
        </table>
      </div>`
    : "";

  const sectionsHtml = (sections || [])
    .filter(section => section && section.title && Array.isArray(section.items) && section.items.length > 0)
    .map(
      section => `<div style="background-color:#121215;border:1px solid #2D2D35;border-radius:14px;padding:16px 20px;margin:16px 0;">
        <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.6px;color:#94A3B8;margin-bottom:10px;">${escape(section.title)}</div>
        <ul style="margin:0;padding-left:18px;color:#E2E8F0;font-size:14px;line-height:1.7;">
          ${section.items.map(item => `<li>${escape(item)}</li>`).join("")}
        </ul>
      </div>`,
    )
    .join("");

  const noteHtml = note
    ? `<div style="background-color:#23232A;border-left:3px solid #6366F1;border-radius:8px;padding:14px 16px;margin:18px 0;color:#E2E8F0;font-size:14px;line-height:1.5;">
        ${escape(note)}
      </div>`
    : "";

  const claimHtml = claimBlock?.token
    ? `<div style="background-color:#121215;border:1px solid #2D2D35;border-radius:14px;padding:18px 20px;margin:22px 0;">
        <div style="font-size:14px;font-weight:700;color:#FFFFFF;margin-bottom:8px;">Optional: View your booking in Munasaba</div>
        <p style="margin:0 0 10px 0;font-size:14px;line-height:1.55;color:#94A3B8;">
          No Munasaba account is required — we will continue sending all updates about this booking directly to your email address.
        </p>
        <p style="margin:0 0 12px 0;font-size:14px;line-height:1.55;color:#94A3B8;">
          If you have or create a Munasaba account and want to view your booking inside the app, open <strong style="color:#FFFFFF;">Profile &rarr; Direct venue bookings</strong>, paste this code, and tap <strong style="color:#FFFFFF;">Link my booking</strong>:
        </p>
        <div style="background-color:#0F0F11;border:1px solid #2D2D35;border-radius:10px;padding:12px 14px;font-family:monospace;font-size:13px;color:#FFFFFF;overflow-wrap:anywhere;word-break:break-all;">
          ${escape(claimBlock.token)}
        </div>
        <p style="margin:10px 0 0 0;font-size:12px;line-height:1.5;color:#64748B;">
          This code can be used once and expires on ${escape(new Date(claimBlock.expiresAt).toUTCString())}. Keep it private. If it expires, ask your organiser for a new code.
        </p>
      </div>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeTitle}</title>
</head>
<body style="margin:0;padding:0;background-color:#0F0F11;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#E2E8F0;">
  <div style="width:100%;background-color:#0F0F11;padding:36px 16px;box-sizing:border-box;">
    <div style="max-width:560px;margin:0 auto;background-color:#1A1A1E;border:1px solid #2D2D35;border-radius:20px;overflow:hidden;">
      <div style="padding:28px 32px 22px 32px;text-align:center;border-bottom:1px solid #2D2D35;background-color:#23232A;">
        <span style="font-size:24px;font-weight:800;color:#FFFFFF;letter-spacing:-0.5px;">Munasaba</span>
        <div style="font-size:12px;color:#94A3B8;margin-top:4px;">${safeVenue}</div>
      </div>
      <div style="padding:30px 28px;">
        <h1 style="font-size:22px;font-weight:700;color:#FFFFFF;margin:0 0 14px 0;line-height:1.3;">${escape(heading)}</h1>
        <p style="font-size:15px;line-height:1.6;color:#94A3B8;margin:0 0 14px 0;">Hello ${escape(recipientName || "there")},</p>
        <p style="font-size:15px;line-height:1.6;color:#CBD5E1;margin:0 0 18px 0;">${escape(intro)}</p>
        ${detailsCardHtml}
        ${sectionsHtml}
        ${noteHtml}
        ${claimHtml}
      </div>
      <div style="padding:22px 28px;text-align:center;border-top:1px solid #23232A;font-size:12px;line-height:1.5;color:#64748B;">
        <p style="margin:0 0 6px 0;">&copy; ${new Date().getFullYear()} Munasaba. All rights reserved.</p>
        <p style="margin:0;">You received this transactional email because your email address is listed on a booking with ${safeVenue}. No Munasaba account is required.</p>
      </div>
    </div>
  </div>
</body>
</html>`;
}

async function queueBookingCode(
  {
    venue,
    bookingId,
    email,
    name,
    bookingUnit,
    dates,
    totalMinor,
    paidMinor,
    balanceMinor,
    currency,
    paymentStatus,
  },
  session,
) {
  const address = assertValidOptionalEmail(email);
  if (!address) return false;
  const token = crypto.randomBytes(24).toString("hex");
  const expiresAt = new Date(Date.now() + 7 * 86400000);
  const operationsId = `${venue._id}:${bookingId}`;
  const result = await Operations.updateOne(
    { _id: operationsId, customerId: null },
    { $set: { claimHash: hash(token), claimExpiresAt: expiresAt } },
    { session },
  );
  if (!result.matchedCount) return false;
  await require("./eventCenterRefundNotifications.service").queueNotices(
    [
      {
        key: `manual-booking-code:${operationsId}`,
        type: "SYSTEM",
        title: `Booking confirmed — ${venue.venueName || "Venue"}`,
        message: "Your venue booking has been confirmed.",
        manualBookingClaim: {
          email: address,
          name,
          venueName: venue.venueName,
          bookingId,
          operationsId,
          token,
          expiresAt,
          bookingDetails: {
            venueAddress: formatVenueAddress(venue),
            bookingUnit: bookingUnit || "day",
            dates: Array.isArray(dates) ? dates : [],
            totalMinor: Number.isFinite(totalMinor) ? totalMinor : null,
            paidMinor: Number.isFinite(paidMinor) ? paidMinor : null,
            balanceMinor: Number.isFinite(balanceMinor) ? balanceMinor : null,
            currency: currency || venue.basePrice?.currency || "NGN",
            paymentStatus: paymentStatus || "",
          },
        },
      },
    ],
    session,
  );
  return true;
}

async function deliverBookingCode(notice) {
  const claim = notice.manualBookingClaim;
  const record = await Operations.findOne({
    _id: claim.operationsId,
    customerId: null,
    claimHash: hash(claim.token),
    claimExpiresAt: { $gt: new Date() },
  }).lean();
  // A redeemed, replaced or expired code must not be emailed by a delayed retry.
  if (!record) return false;

  const bd = claim.bookingDetails || {};
  const curr = bd.currency || "NGN";
  const scheduleItems = formatSchedule(bd.dates, bd.bookingUnit);
  const details = [
    { label: "Booking reference", value: claim.bookingId },
    { label: "Venue", value: claim.venueName || "Venue" },
    ...(bd.venueAddress ? [{ label: "Location", value: bd.venueAddress }] : []),
    ...(Number.isFinite(bd.totalMinor)
      ? [{ label: "Agreed price", value: formatMinorMoney(bd.totalMinor, curr) }]
      : []),
    ...(Number.isFinite(bd.paidMinor)
      ? [{ label: "Amount paid", value: formatMinorMoney(bd.paidMinor, curr) }]
      : []),
    ...(Number.isFinite(bd.balanceMinor)
      ? [{ label: "Balance due", value: formatMinorMoney(bd.balanceMinor, curr) }]
      : []),
    ...(formatPaymentStatus(bd.paymentStatus)
      ? [{ label: "Payment status", value: formatPaymentStatus(bd.paymentStatus) }]
      : []),
  ];

  const subject = `Booking confirmed — ${claim.venueName || "Venue"}`;
  const html = renderManualEmailHtml({
    subject,
    heading: "Booking Confirmed",
    recipientName: claim.name || "there",
    intro: `Your booking at ${claim.venueName || "the venue"} has been confirmed. Here are your booking details:`,
    venueName: claim.venueName || "Venue",
    details,
    sections: scheduleItems.length
      ? [{ title: "Booked dates & times", items: scheduleItems }]
      : [],
    note: "We will automatically send any future booking updates (schedule changes, payment receipts, check-ins, or refunds) to this email address.",
    claimBlock: { token: claim.token, expiresAt: claim.expiresAt },
  });

  const result = await require("./email.service").sendEmail({
    to: claim.email,
    subject,
    html,
    idempotencyKey: `manual-booking-code/${notice._id}`,
  });
  if (!result?.id) throw new Error("Booking code email was not accepted by the email provider");
  return true;
}

async function queueManualBookingEmail(
  { key, email, name, venue, bookingId, subject, heading, intro, details = [], sections = [], note = "" },
  session,
) {
  const address = normalizeClientEmail(email);
  if (!isValidEmail(address)) return false;
  await require("./eventCenterRefundNotifications.service").queueNotices(
    [
      {
        key,
        type: "SYSTEM",
        title: subject,
        message: intro,
        manualBookingEmail: {
          email: address,
          name: name || "Guest",
          venueName: venue?.venueName || "Venue",
          venueAddress: formatVenueAddress(venue),
          bookingId,
          subject,
          heading: heading || subject,
          intro,
          details,
          sections,
          note,
        },
      },
    ],
    session,
  );
  return true;
}

async function deliverActivityEmail(notice) {
  const payload = notice.manualBookingEmail;
  if (!payload?.email) return false;
  const html = renderManualEmailHtml(payload);
  const result = await require("./email.service").sendEmail({
    to: payload.email,
    subject: payload.subject || "Booking update",
    html,
    idempotencyKey: `manual-booking-activity/${notice._id}`,
  });
  if (!result?.id) throw new Error("Manual booking activity email was not accepted by the email provider");
  return true;
}

module.exports = {
  queueBookingCode,
  deliverBookingCode,
  queueManualBookingEmail,
  deliverActivityEmail,
  assertValidOptionalEmail,
  isValidEmail,
  normalizeClientEmail,
  formatMinorMoney,
  formatVenueAddress,
  formatSchedule,
  formatDateShort,
  formatPaymentMethod,
  formatPaymentStatus,
  maskAccountNumber,
};
