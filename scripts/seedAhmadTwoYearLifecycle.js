/* eslint-disable no-console */
/**
 * Idempotent OTS 2-year lifecycle seed script for ahmadlawal020@gmail.com
 *
 * Provisions:
 *  - 1,050 alphabetic client/team User accounts: a@a.com, b@b.com, ..., z@z.com,
 *    aa@aa.com, ..., anj@anj.com (password: Test@1234, bcrypt-hashed once)
 *      - a@a.com, b@b.com       : Co-Organisers (accepted CoOrganiserInvitation)
 *      - c@c.com .. f@f.com     : Gate Scanner & Check-In Staff (accepted StaffInvitation)
 *      - g@g.com, h@h.com       : Verified Merchants (unique merchantCode, ACTIVE)
 *      - i@i.com .. o@o.com     : Event 2 (SPLIT) Direct Manual Refund stages 1-7
 *      - p@p.com .. v@v.com     : Venue 2 & 4 (SPLIT) Direct Manual Refund stages 1-7
 *      - w@w.com .. z@z.com     : Transfer senders/recipients (x@x.com escrow refund holder)
 *      - aa@aa.com .. anj@anj.com (1,024 clients): Buyers across 2025-2027
 *  - 4 Event Centers (2 unit="day" [1 KYC/ESCROW, 1 Munasaba Verified/SPLIT],
 *                     2 unit="hour" [1 KYC/ESCROW, 1 Munasaba Verified/SPLIT])
 *  - 2 Events (1 KYC/ESCROW, 1 Munasaba Verified/SPLIT), each with
 *      PAID, FREE, and DONATION ticket categories
 *  - Full 2-year operational history (Jan 2025 -> early 2027):
 *      ~1,280+ event bookings/tickets, ~160+ venue bookings, check-ins,
 *      attendance, StaffActivity scan logs, reviews, payouts, reschedules,
 *      manual/offline bookings, merchant sales, ticket transfers, platform
 *      escrow refund batches, and all 7 pinpoint stages of direct manual
 *      refunds (with real authenticated Cloudinary receipt images).
 *
 * Never touches pre-existing non-OTS2Y records (real @gmail.com accounts,
 * management settings/staff, Muhammad Dikko Stadium, Eid 2027 Festival).
 */
require("dotenv").config({ path: require("path").resolve(__dirname, "../.env") });
const crypto = require("crypto");
const bcrypt = require("bcrypt");
const mongoose = require("mongoose");
const connectDB = require("../config/dbConn");
const cloudinary = require("../utils/cloudinary");
const { generateTicketNumber, generateQRPayload, verifyQRPayload } = require("../utils/qr");
const { codeForUser } = require("../utils/referralCode");
const { bookingSessions } = require("../services/bookingAttendance.service");
const { isListingMunasabaVerified } = require("../services/munasabaVerification.service");
const { getSignedReceiptUrl } = require("../services/management/settlementReceipt.service");

const User = require("../models/client/user.schema");
const Staff = require("../models/management/staff.schema");
const StaffInvitation = require("../models/client/staffInvitation.schema");
const CoOrganiserInvitation = require("../models/client/coOrganiserInvitation.schema");
const StaffActivity = require("../models/client/staffActivity.schema");

const EventCenter = require("../models/client/eventCenter.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const VenuePayout = require("../models/client/venuePayout.schema");
const VenueRescheduleCheckout = require("../models/client/venueRescheduleCheckout.schema");
const VenueReview = require("../models/client/venueReview.schema");
const VenueActivity = require("../models/client/venueActivity.schema");
const BookingAttendance = require("../models/client/bookingAttendance.schema");
const BookingOperations = require("../models/client/bookingOperations.schema");
const EventCenterRefund = require("../models/client/eventCenterRefund.schema");

const Event = require("../models/client/event.schema");
const EventTicketType = require("../models/client/eventTicketType.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const UserEventTicket = require("../models/client/userEventTicket.schema");
const TicketTransferRequest = require("../models/client/ticketTransferRequest.schema");
const EventPayout = require("../models/client/eventPayout.schema");
const EventRefund = require("../models/client/eventRefund.schema");
const EventRefundBatch = require("../models/client/eventRefundBatch.schema");
const EventActivity = require("../models/client/eventActivity.schema");

const OrganiserExpense = require("../models/client/organiserExpense.schema");
const ReferralEarning = require("../models/client/referralEarning.schema");
const FinancialLedgerEntry = require("../models/management/financialLedgerEntry.schema");

const TARGET_EMAIL = "ahmadlawal020@gmail.com";
const TAG = "OTS2Y";
const TOTAL_ALPHA_USERS = 1050;
const CLIENT_PASSWORD_PLAIN = "Test@1234";

// Bijective base-26 token: 1->a, 26->z, 27->aa, ..., 702->zz, 703->aaa, 1050->anj
function indexToAlpha(n) {
  let num = n;
  let out = "";
  while (num > 0) {
    num -= 1;
    out = String.fromCharCode(97 + (num % 26)) + out;
    num = Math.floor(num / 26);
  }
  return out;
}

// Deterministic ObjectId from seed key so re-runs stay predictable
function detId(key) {
  const hash = crypto.createHash("sha256").update(`${TAG}:${key}`).digest("hex").slice(0, 24);
  return new mongoose.Types.ObjectId(hash);
}

// Chunked insert helper for fast Atlas execution while preserving explicit timestamps
async function chunkInsert(Model, docs, size = 500, useRawCollection = false) {
  if (!docs || docs.length === 0) return;
  for (let i = 0; i < docs.length; i += size) {
    const chunk = docs.slice(i, i + size);
    if (useRawCollection) {
      await Model.collection.insertMany(chunk, { ordered: true });
    } else {
      await Model.insertMany(chunk, { ordered: true });
    }
  }
}

const FIRST_NAMES = [
  "Amina", "Ibrahim", "Fatima", "Yusuf", "Zainab", "Sadiq", "Hauwa", "Musa",
  "Aisha", "Usman", "Maryam", "Bello", "Khadija", "Abubakar", "Halima", "Sani",
  "Safiya", "Umar", "Bilkisu", "Kabir", "Rukayya", "Tunde", "Chidinma", "Emeka",
  "Ngozi", "Oluwaseun", "Folake", "Segun", "Kemi", "Bashir", "Asmau", "Faruk",
  "Habiba", "Idris", "Jamila", "Lawan", "Maimuna", "Nura", "Rabi", "Salisu",
];
const SURNAMES = [
  "Lawal", "Bello", "Musa", "Ibrahim", "Sani", "Yusuf", "Abubakar", "Danjuma",
  "Garba", "Aliyu", "Adamu", "Shehu", "Abdullahi", "Mohammed", "Haruna", "Sulaiman",
  "Katsina", "Daura", "Funtua", "Okafor", "Adeyemi", "Balogun", "Olatunji", "Okonkwo",
  "Eze", "Nwosu", "Adewale", "Ogunleye", "Dikko", "Malam", "Umar", "Salihu",
];
const REVIEW_COMMENTS = [
  "Spotless hall, strong AC, and seamless QR check-in from start to finish!",
  "Excellent parking, reliable standby power, and very responsive event team.",
  "Our guests loved the ambiance. Smooth handover and great acoustic clarity.",
  "Very organized security and clean restrooms. Would definitely rebook next year.",
  "Top-tier hospitality in Katsina. Everything ran exactly on schedule.",
  "Lighting rig and stage setup exceeded expectations. Worth every naira.",
  "Fast gate verification with Munasaba QR passes — zero queue bottlenecks.",
  "Spacious layout with comfortable VIP lounge. Highly recommended venue.",
];

const RECEIPT_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const VENUE_IMAGES = [
  {
    publicId: "event-media/6b3295364f196a0dabb48328/e3605191-ed9a-438a-aad2-741f328f4525",
    url: "https://res.cloudinary.com/djpyy3s9u/image/upload/v1798482005/event-media/6b3295364f196a0dabb48328/e3605191-ed9a-438a-aad2-741f328f4525.jpg",
    position: 0,
  },
  {
    publicId: "event-media/6b3295364f196a0dabb48328/f0d195b0-ed0c-4547-a188-a898d290c0e4",
    url: "https://res.cloudinary.com/djpyy3s9u/image/upload/v1798482012/event-media/6b3295364f196a0dabb48328/f0d195b0-ed0c-4547-a188-a898d290c0e4.jpg",
    position: 1,
  },
  {
    publicId: "event-media/6b3295364f196a0dabb48328/3edacf0f-887e-4452-8ad2-1f0a2ee547f1",
    url: "https://res.cloudinary.com/djpyy3s9u/image/upload/v1798482018/event-media/6b3295364f196a0dabb48328/3edacf0f-887e-4452-8ad2-1f0a2ee547f1.jpg",
    position: 2,
  },
];

const EVENT_IMAGES = [
  {
    publicId: "event-media/6b3295364f196a0dabb48328/0fdc4f11-d50c-477a-9e7d-e8b2cb9e9c84",
    url: "https://res.cloudinary.com/djpyy3s9u/image/upload/v1798549546/event-media/6b3295364f196a0dabb48328/0fdc4f11-d50c-477a-9e7d-e8b2cb9e9c84.jpg",
    position: 0,
  },
  {
    publicId: "event-media/6b3295364f196a0dabb48328/77286a21-61dd-4100-a571-89acef0fa00f",
    url: "https://res.cloudinary.com/djpyy3s9u/image/upload/v1798549535/event-media/6b3295364f196a0dabb48328/77286a21-61dd-4100-a571-89acef0fa00f.jpg",
    position: 1,
  },
];

function d(iso) {
  return new Date(iso);
}

function addDays(date, days) {
  return new Date(date.getTime() + days * 86400000);
}

function isoDateOnly(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function fullName(u) {
  return `${u.firstName || ""} ${u.surname || ""}`.trim() || u.email;
}

function guestObj(u) {
  return {
    fullName: fullName(u),
    email: u.email,
    phoneNumber: u.phoneNumber || "+2348030000001",
  };
}

function actorSnap(u, role = "ORGANISER") {
  return { name: fullName(u), email: u.email, role };
}

function paystackFeeMinor(grossMinor) {
  if (grossMinor <= 0) return 0;
  const flat = grossMinor < 250000 ? 0 : 10000;
  return Math.min(200000, Math.round(grossMinor * 0.015) + flat);
}

function roundUp100(minor) {
  if (minor <= 0) return 0;
  return Math.ceil(minor / 100) * 100;
}

function sampleCustomerBank(idx, holder) {
  return {
    accountName: fullName(holder).toUpperCase(),
    accountNumber: `0123${String(450000 + idx).padStart(6, "0")}`,
    bankCode: ["058", "044", "057", "011", "033", "214", "070"][idx % 7],
    bankName: ["Guaranty Trust Bank", "Access Bank", "Zenith Bank", "First Bank", "UBA", "FCMB", "Fidelity Bank"][idx % 7],
  };
}

function verifiedBlock(staffId, verifiedAt, isEvent = false, verifiedOccurrence = null, businessName = "Ahmad Lawal Hospitality & Events Ltd") {
  return {
    status: "VERIFIED",
    requestedAt: new Date(verifiedAt.getTime() - 10 * 86400000),
    requestedBy: staffId,
    requestNotes: "Submitted business registration, venue safety docs, and tax ID for Munasaba Verification.",
    meeting: {
      scheduledAt: new Date(verifiedAt.getTime() - 5 * 86400000),
      completedAt: new Date(verifiedAt.getTime() - 4 * 86400000),
      mode: "SITE_VISIT",
      location: "Katsina, Nigeria",
      conductedBy: staffId,
      summary: "Physical inspection completed: emergency exits, CCTV, power backup, and sound compliance verified.",
    },
    dossier: {
      businessName,
      businessRegistrationNumber: "RC-1984220",
      eventPermitRef: isEvent ? "KTS-EVT-2025-0412" : "KTS-VEN-2025-0188",
      venueOwnershipProof: "Certificate of Occupancy & Lease Deed Verified",
      emergencyContact: "+2348034426430",
      additionalNotes: "All compliance checks cleared for Munasaba Verified direct Paystack Split settlement.",
      attachments: [],
    },
    verifiedAt,
    verifiedBy: staffId,
    verifiedOccurrence: isEvent ? verifiedOccurrence : null,
    rejectedAt: null,
    rejectedBy: null,
    revokedAt: null,
    revokedBy: null,
    history: [
      {
        action: "VERIFICATION_REQUESTED",
        previousStatus: "NONE",
        nextStatus: "REQUESTED",
        reason: "Organiser applied for Munasaba Verification",
        actor: staffId,
        actorModel: "Staff",
        createdAt: new Date(verifiedAt.getTime() - 10 * 86400000),
      },
      {
        action: "MEETING_SCHEDULED",
        previousStatus: "REQUESTED",
        nextStatus: "MEETING_SCHEDULED",
        reason: "Site visit booked with regional compliance lead",
        actor: staffId,
        actorModel: "Staff",
        createdAt: new Date(verifiedAt.getTime() - 7 * 86400000),
      },
      {
        action: "VERIFICATION_APPROVED",
        previousStatus: "UNDER_REVIEW",
        nextStatus: "VERIFIED",
        reason: "All KYC, safety, and ownership checks passed; split payout tier enabled.",
        actor: staffId,
        actorModel: "Staff",
        createdAt: verifiedAt,
      },
    ],
  };
}

function noneVerification() {
  return {
    status: "NONE",
    requestedAt: null,
    requestedBy: null,
    verifiedAt: null,
    verifiedBy: null,
    verifiedOccurrence: null,
    rejectedAt: null,
    rejectedBy: null,
    revokedAt: null,
    revokedBy: null,
    history: [],
  };
}

async function uploadSampleReceipt(label) {
  const publicId = `refund-receipts/ots2y-${label}`;
  const dataUri = `data:image/png;base64,${RECEIPT_PNG_BASE64}`;
  const uploaded = await cloudinary.uploader.upload(dataUri, {
    public_id: publicId,
    type: "authenticated",
    resource_type: "image",
    overwrite: true,
    allowed_formats: ["jpg", "jpeg", "png", "webp"],
  });
  return {
    publicId: uploaded.public_id || publicId,
    format: uploaded.format || "png",
    uploadedAt: new Date(),
  };
}

async function setTimestamps(Model, id, createdAt, updatedAt) {
  await Model.collection.updateOne(
    { _id: id },
    { $set: { createdAt, updatedAt: updatedAt || createdAt } },
  );
}

// Spread order timestamp across last 45d (denser in last 7d & 24h) relative to `now`
function spreadRecentOrderTime(idx, total, now) {
  const frac = idx / Math.max(1, total);
  if (frac < 0.12) {
    // Last 24h
    const minsAgo = 15 + Math.floor((idx / Math.max(1, Math.floor(total * 0.12))) * 1380);
    return new Date(now.getTime() - minsAgo * 60000);
  }
  if (frac < 0.38) {
    // 1d..7d ago
    const hrsAgo = 25 + Math.floor(((frac - 0.12) / 0.26) * 140);
    return new Date(now.getTime() - hrsAgo * 3600000);
  }
  // 7d..45d ago
  const hrsAgo = 168 + Math.floor(((frac - 0.38) / 0.62) * 900);
  return new Date(now.getTime() - hrsAgo * 3600000);
}

async function cleanupPreviousSeed(venueIds, eventIds, clientIds) {
  console.log("Cleaning up any previous OTS2Y records (leaving real @gmail.com accounts untouched)...");
  const existingVenueBookingIds = (await EventCenterBooking.find({ eventCenter: { $in: venueIds } }).select("_id").lean()).map((b) => b._id);
  const existingTicketIds = (await UserEventTicket.find({ eventId: { $in: eventIds } }).select("_id").lean()).map((t) => t._id);

  await Promise.all([
    VenueActivity.collection.deleteMany({ eventCenter: { $in: venueIds } }),
    VenueReview.collection.deleteMany({ venue: { $in: venueIds } }),
    BookingAttendance.collection.deleteMany({ eventCenter: { $in: venueIds } }),
    BookingOperations.collection.deleteMany({ eventCenter: { $in: venueIds } }),
    EventCenterRefund.collection.deleteMany({ eventCenterId: { $in: venueIds } }),
    VenueRescheduleCheckout.collection.deleteMany({ eventCenter: { $in: venueIds } }),
    VenuePayout.collection.deleteMany({ booking: { $in: existingVenueBookingIds } }),
    EventCenterBooking.collection.deleteMany({ eventCenter: { $in: venueIds } }),
    EventCenter.collection.deleteMany({ _id: { $in: venueIds } }),

    EventActivity.collection.deleteMany({ event: { $in: eventIds } }),
    EventRefund.collection.deleteMany({ eventId: { $in: eventIds } }),
    EventRefundBatch.collection.deleteMany({ eventId: { $in: eventIds } }),
    EventPayout.collection.deleteMany({ event: { $in: eventIds } }),
    TicketTransferRequest.collection.deleteMany({ ticketId: { $in: existingTicketIds } }),
    UserEventTicket.collection.deleteMany({ eventId: { $in: eventIds } }),
    EventBooking.collection.deleteMany({ eventId: { $in: eventIds } }),
    EventTicketType.collection.deleteMany({ eventId: { $in: eventIds } }),
    Event.collection.deleteMany({ _id: { $in: eventIds } }),

    StaffActivity.collection.deleteMany({
      $or: [{ listingId: { $in: [...venueIds, ...eventIds] } }, { staff: { $in: clientIds } }],
    }),
    StaffInvitation.collection.deleteMany({
      $or: [{ staff: { $in: clientIds } }, { "listings.listingId": { $in: [...venueIds, ...eventIds] } }],
    }),
    CoOrganiserInvitation.collection.deleteMany({
      $or: [{ coOrganiser: { $in: clientIds } }, { "listings.listingId": { $in: [...venueIds, ...eventIds] } }],
    }),

    OrganiserExpense.collection.deleteMany({
      $or: [{ listingId: { $in: [...venueIds, ...eventIds] } }, { reference: /^OTS2Y-/ }],
    }),
    FinancialLedgerEntry.collection.deleteMany({ idempotencyKey: /^OTS2Y:/ }),
    User.collection.deleteMany({ _id: { $in: clientIds } }),
  ]);
}

async function main() {
  const startedAt = Date.now();
  const NOW = new Date();
  await connectDB();

  console.log("Syncing VenuePayout and ReferralEarning indexes to match current schemas...");
  await VenuePayout.syncIndexes();
  await ReferralEarning.syncIndexes();

  const target = await User.findOne({ email: TARGET_EMAIL }).lean();
  if (!target) throw new Error(`Target user ${TARGET_EMAIL} not found`);

  const staff = (await Staff.findOne({ email: TARGET_EMAIL }).lean()) || (await Staff.findOne({}).lean());
  if (!staff) throw new Error("No Staff record found for verification/audit attribution");

  // Deterministic listing IDs
  const V_DAY_KYC = detId("venue:day:kyc");
  const V_DAY_VER = detId("venue:day:verified");
  const V_HR_KYC = detId("venue:hour:kyc");
  const V_HR_VER = detId("venue:hour:verified");
  const venueIds = [V_DAY_KYC, V_DAY_VER, V_HR_KYC, V_HR_VER];

  const E_KYC = detId("event:kyc");
  const E_VER = detId("event:verified");
  const eventIds = [E_KYC, E_VER];

  // Precompute all 1,050 deterministic client IDs for safe targeted cleanup
  const alphaTokens = Array.from({ length: TOTAL_ALPHA_USERS }, (_, i) => indexToAlpha(i + 1));
  const clientIds = alphaTokens.map((tok) => detId(`client:${tok}`));

  await cleanupPreviousSeed(venueIds, eventIds, clientIds);

  // =========================================================================
  // 0. PROVISION 1,050 ALPHABETIC USERS (a@a.com .. anj@anj.com)
  // =========================================================================
  console.log(`Creating ${TOTAL_ALPHA_USERS} alphabetic users (${alphaTokens[0]}@${alphaTokens[0]}.com .. ${alphaTokens[alphaTokens.length - 1]}@${alphaTokens[alphaTokens.length - 1]}.com)...`);
  const existingCodes = new Set(
    (await User.find({ referralCode: { $exists: true, $ne: null } }).select("referralCode").lean())
      .map((u) => String(u.referralCode).toUpperCase()),
  );
  const passwordHash = await bcrypt.hash(CLIENT_PASSWORD_PLAIN, 10);

  const alphaUsers = [];
  for (let i = 0; i < TOTAL_ALPHA_USERS; i++) {
    const tok = alphaTokens[i];
    const _id = clientIds[i];
    const email = `${tok}@${tok}.com`;
    const firstName = FIRST_NAMES[i % FIRST_NAMES.length];
    const surname = SURNAMES[(Math.floor(i / FIRST_NAMES.length) + i * 3) % SURNAMES.length];
    const phoneNumber = `+234803${String(1000000 + i).padStart(7, "0")}`;

    let referralCode = codeForUser(_id, 0);
    let attempt = 1;
    while (existingCodes.has(referralCode)) {
      referralCode = codeForUser(_id, attempt++);
    }
    existingCodes.add(referralCode);

    let roles = ["user"];
    if (i <= 1) roles = ["user", "organiser"]; // a, b = Co-Organisers
    else if (i >= 2 && i <= 5) roles = ["user", "staff"]; // c..f = Gate Staff
    else if (i >= 6 && i <= 7) roles = ["user", "merchant"]; // g, h = Merchants

    const createdAt = new Date(d("2025-01-02T08:00:00.000Z").getTime() + i * 3600000);
    const userDoc = {
      _id,
      firstName,
      surname,
      preferredFirstName: firstName,
      phoneNumber,
      email,
      password: passwordHash,
      dob: new Date(Date.UTC(1988 + (i % 15), i % 12, 1 + (i % 27))),
      authProvider: "local",
      roles,
      isEmailVerified: true,
      emailVerifiedAt: createdAt,
      isPhoneVerified: i < 200,
      phoneVerifiedAt: i < 200 ? createdAt : null,
      isIdentityVerified: i < 20,
      isActive: true,
      preferredLanguage: "en",
      referralCode,
      referredBy: null,
      referredAt: null,
      referralEarnings: 0,
      lastLoginAt: new Date(NOW.getTime() - (i % 60) * 86400000),
      sessionVersion: 0,
      createdAt,
      updatedAt: createdAt,
    };

    // Only set merchantProfile on g@g.com and h@h.com (omit on all others for sparse unique index!)
    if (i === 6 || i === 7) {
      userDoc.merchantProfile = {
        businessName: i === 6 ? "Katsina Central Box Office" : "Arewa Ticket Hub Outlet",
        outletAddress: i === 6 ? "Ibrahim Babangida Way, Katsina" : "GRA Ring Road, Katsina",
        merchantCode: i === 6 ? "MCH-OTSG01" : "MCH-OTSH02",
        status: "ACTIVE",
        activatedAt: d("2025-02-01T10:00:00.000Z"),
      };
    }

    alphaUsers.push(userDoc);
  }

  // Raw collection insert omits undefined sparse fields cleanly and avoids 1,050 pre-validate round-trips
  await chunkInsert(User, alphaUsers, 500, true);

  // Named role aliases
  const coOrgA = alphaUsers[0]; // a@a.com
  const coOrgB = alphaUsers[1]; // b@b.com
  const staffC = alphaUsers[2]; // c@c.com
  const staffD = alphaUsers[3]; // d@d.com
  const staffE = alphaUsers[4]; // e@e.com
  const staffF = alphaUsers[5]; // f@f.com
  const merchantG = alphaUsers[6]; // g@g.com
  const merchantH = alphaUsers[7]; // h@h.com
  const eventRefundHolders = alphaUsers.slice(8, 15); // i..o (7 distinct Event 2 SPLIT refund holders)
  const venueRefundHolders = alphaUsers.slice(15, 22); // p..v (7 distinct Venue 2/4 SPLIT refund holders)
  const xferW = alphaUsers[22]; // w@w.com
  const xferX = alphaUsers[23]; // x@x.com (transferred ticket escrow refund holder)
  const xferY = alphaUsers[24]; // y@y.com
  const xferZ = alphaUsers[25]; // z@z.com
  const generalClients = alphaUsers.slice(26); // aa..anj (1,024 distinct buyers!)

  const pickClient = (cursor) => generalClients[cursor % generalClients.length];

  console.log("Uploading sample authenticated receipts to Cloudinary...");
  const [rcptVenueReady, rcptVenueSent, rcptVenueConfirmed, rcptVenueDisputed, rcptEventReady, rcptEventSent, rcptEventConfirmed, rcptEventDisputed] =
    await Promise.all([
      uploadSampleReceipt("venue-ready"),
      uploadSampleReceipt("venue-sent"),
      uploadSampleReceipt("venue-confirmed"),
      uploadSampleReceipt("venue-disputed"),
      uploadSampleReceipt("event-ready"),
      uploadSampleReceipt("event-sent"),
      uploadSampleReceipt("event-confirmed"),
      uploadSampleReceipt("event-disputed"),
    ]);

  const bankDest = {
    bankName: target.bankDetails?.bankName || "Guaranty Trust Bank",
    bankCode: target.bankDetails?.bankCode || "058",
    accountName: target.bankDetails?.accountName || "LAWAL AHMAD SAULAWA",
    accountNumber: target.bankDetails?.accountNumber || "0272984348",
  };

  // In-memory bulk collectors
  const ledgerDocs = [];
  const staffActivityDocs = [];
  const venueBookingsBatch = [];
  const venuePayoutsBatch = [];
  const venueAttendanceBatch = [];
  const venueReviewsBatch = [];
  const venueRefundsBatch = [];
  const venueCalendarDates = new Map(venueIds.map((id) => [String(id), []]));
  const venueCalendarSlots = new Map(venueIds.map((id) => [String(id), []]));

  const eventBookingsBatch = [];
  const userTicketsBatch = [];
  const transferRequestsBatch = [];
  const eventRefundsBatch = [];

  function pushLedger({ key, eventType, reference, sourceType, sourceId, settlementModel, occurredAt, description, lines }) {
    ledgerDocs.push({
      idempotencyKey: `OTS2Y:${key}`,
      eventType,
      currency: "NGN",
      reference,
      sourceType,
      sourceId,
      settlementModel,
      actorId: staff._id,
      occurredAt,
      description,
      metadata: { seeded: TAG },
      lines,
      createdAt: occurredAt,
      updatedAt: occurredAt,
    });
  }

  function pushStaffActivity({ staffUser, actorRole, listingId, listingType, action, title, description, metadata, createdAt }) {
    staffActivityDocs.push({
      staff: staffUser._id,
      organiser: target._id,
      listingId,
      listingType,
      actorRole,
      actorSnapshot: actorSnap(staffUser, actorRole),
      action,
      title,
      description,
      metadata,
      createdAt,
    });
  }

  const allListingRefs = [
    ...venueIds.map((id) => ({ listingId: id, listingType: "EventCenter" })),
    ...eventIds.map((id) => ({ listingId: id, listingType: "Event" })),
  ];

  // =========================================================================
  // 1. CREATE 4 EVENT CENTERS + TEAM INVITATIONS
  // =========================================================================
  console.log("Creating 4 Event Centers (2 day, 2 hour) & team invitations...");

  const baseLocation = (building, street, lat, lng) => ({
    countryCode: "NG",
    country: "Nigeria",
    area: "Katsina",
    city: "Katsina",
    district: "Katsina",
    street,
    building,
    addressString: `${building}, ${street}, Katsina, Nigeria`,
    coordinates: { latitude: lat, longitude: lng },
  });

  const venueDefs = [
    {
      _id: V_DAY_KYC,
      venueName: "Royal Emirate Grand Banquet Hall",
      venueType: "BANQUET_HALL",
      hallType: "Indoor Grand Hall",
      venueSetting: "INDOOR",
      shortDescription: "Flagship full-day banquet venue for weddings, summits, and galas (Standard KYC / Escrow).",
      description: "Active since Jan 2025. Seats 1,200 banquet-style with standby generators, bridal suites, VIP lounge, and secure parking.",
      capacity: { max: 1200 },
      basePrice: { amount: 250000, currency: "NGN", unit: "day", feeMode: "addon", minDuration: 1 },
      weekendPrice: { amount: 300000, currency: "NGN", unit: "day", feeMode: "addon", minDuration: 1 },
      bookingSettings: "INSTANT",
      location: baseLocation("Royal Emirate Grand Banquet Hall", "Ibrahim Babangida Way", 12.9895, 7.6012),
      images: [VENUE_IMAGES[0], VENUE_IMAGES[1], VENUE_IMAGES[2]],
      munasabaVerification: noneVerification(),
      isVerified: false,
      createdAt: d("2025-01-05T09:00:00.000Z"),
      priceHistory: [{ effectiveUntil: d("2025-12-31T23:59:59.000Z"), basePrice: 200000, weekendPrice: 240000, currency: "NGN", updatedBy: target._id }],
      stats: { views: 24820, clicks: 5410, wishlists: 890, reach: 42500, engagement: 3890, messages: 314, pendingInquiries: 2, responseRate: 96, shares: 420 },
    },
    {
      _id: V_DAY_VER,
      venueName: "Katsina Heritage Convention & Gardens",
      venueType: "CONVENTION_CENTER",
      hallType: "Indoor & Garden",
      venueSetting: "MIXED",
      shortDescription: "Munasaba Verified full-day convention & garden complex with direct split settlement.",
      description: "Active since Jan 2025 and Munasaba Verified after site inspection. Hosts exhibitions, corporate retreats, and luxury weddings.",
      capacity: { max: 2000 },
      basePrice: { amount: 400000, currency: "NGN", unit: "day", feeMode: "addon", minDuration: 1 },
      weekendPrice: { amount: 480000, currency: "NGN", unit: "day", feeMode: "addon", minDuration: 1 },
      bookingSettings: "REVIEW",
      location: baseLocation("Katsina Heritage Convention & Gardens", "Yahaya Madawaki Way", 12.9961, 7.6134),
      images: [VENUE_IMAGES[1], VENUE_IMAGES[2], VENUE_IMAGES[0]],
      munasabaVerification: verifiedBlock(staff._id, d("2025-01-20T14:00:00.000Z"), false, null, "Katsina Heritage Venues Ltd"),
      isVerified: true,
      createdAt: d("2025-01-08T09:00:00.000Z"),
      priceHistory: [{ effectiveUntil: d("2025-12-31T23:59:59.000Z"), basePrice: 350000, weekendPrice: 420000, currency: "NGN", updatedBy: target._id }],
      stats: { views: 38650, clicks: 8910, wishlists: 1520, reach: 61200, engagement: 6740, messages: 489, pendingInquiries: 1, responseRate: 98, shares: 690 },
    },
    {
      _id: V_HR_KYC,
      venueName: "Arewa Executive Conference & Studio",
      venueType: "CONFERENCE_HALL",
      hallType: "Modular Boardroom & Hall",
      venueSetting: "INDOOR",
      shortDescription: "Hourly executive conference and media studio booked via Munasaba Escrow (Standard KYC).",
      description: "Active since Jan 2025. Ideal for workshops, press briefings, training sessions, and podcasts billed per hour.",
      capacity: { max: 220 },
      basePrice: { amount: 45000, currency: "NGN", unit: "hour", feeMode: "addon", minDuration: 2 },
      weekendPrice: { amount: 55000, currency: "NGN", unit: "hour", feeMode: "addon", minDuration: 2 },
      bookingSettings: "INSTANT",
      location: baseLocation("Arewa Executive Conference & Studio", "Kofar Kaura Layout", 12.9812, 7.6205),
      images: [VENUE_IMAGES[2], VENUE_IMAGES[0], VENUE_IMAGES[1]],
      munasabaVerification: noneVerification(),
      isVerified: false,
      createdAt: d("2025-01-10T09:00:00.000Z"),
      priceHistory: [{ effectiveUntil: d("2025-12-31T23:59:59.000Z"), basePrice: 38000, weekendPrice: 46000, currency: "NGN", updatedBy: target._id }],
      stats: { views: 19200, clicks: 4160, wishlists: 620, reach: 31000, engagement: 2850, messages: 252, pendingInquiries: 0, responseRate: 95, shares: 280 },
    },
    {
      _id: V_HR_VER,
      venueName: "Savannah Premier Theater & Lounge",
      venueType: "THEATER_AUDITORIUM",
      hallType: "Tiered Auditorium",
      venueSetting: "INDOOR",
      shortDescription: "Munasaba Verified hourly auditorium for concerts, comedy shows, and launches (Split).",
      description: "Active since Jan 2025 and Munasaba Verified. Features acoustic treatment, LED wall, stage lighting, and green rooms.",
      capacity: { max: 650 },
      basePrice: { amount: 75000, currency: "NGN", unit: "hour", feeMode: "deduct", minDuration: 2 },
      weekendPrice: { amount: 90000, currency: "NGN", unit: "hour", feeMode: "deduct", minDuration: 2 },
      bookingSettings: "INSTANT",
      location: baseLocation("Savannah Premier Theater & Lounge", "GRA Ring Road", 12.9742, 7.6301),
      images: [VENUE_IMAGES[0], VENUE_IMAGES[2], VENUE_IMAGES[1]],
      munasabaVerification: verifiedBlock(staff._id, d("2025-01-25T11:30:00.000Z"), false, null, "Savannah Premier Spaces Ltd"),
      isVerified: true,
      createdAt: d("2025-01-12T09:00:00.000Z"),
      priceHistory: [{ effectiveUntil: d("2025-12-31T23:59:59.000Z"), basePrice: 65000, weekendPrice: 80000, currency: "NGN", updatedBy: target._id }],
      stats: { views: 31100, clicks: 7240, wishlists: 1290, reach: 49400, engagement: 5420, messages: 374, pendingInquiries: 1, responseRate: 97, shares: 520 },
    },
  ];

  const coOrgIds = [coOrgA._id, coOrgB._id];
  const staffMemberIds = [staffC._id, staffD._id, staffE._id, staffF._id];

  for (const v of venueDefs) {
    const doc = await EventCenter.create({
      _id: v._id,
      venueName: v.venueName,
      venueType: v.venueType,
      hallType: v.hallType,
      venueSetting: v.venueSetting,
      shortDescription: v.shortDescription,
      description: v.description,
      capacity: v.capacity,
      basePrice: v.basePrice,
      weekendPrice: v.weekendPrice,
      bookingSettings: v.bookingSettings,
      location: v.location,
      timeZone: "Africa/Lagos",
      supportedEvents: ["CONFERENCES_SEMINARS", "MUSIC_CONCERTS", "ARTS_CULTURE", "COMMUNITY_LOCAL", "BUSINESS_NETWORKING"],
      images: v.images,
      amenities: ["PARKING", "RESTROOMS", "WIFI", "SEATING", "VIP_AREA", "ACCESSIBILITY"],
      venueRules: ["NO_SMOKING", "SECURITY_REQUIRED", "CATERING_OUTSIDE_ALLOWED"],
      safety: ["FIRE_EXTINGUISHER", "EMERGENCY_EXIT", "CCTV", "FIRST_AID_KIT", "SECURITY_STATION"],
      safetyConsiderations: ["FIRE_SAFETY_COMPLIANCE", "EMERGENCY_PLAN", "CROWD_MANAGEMENT"],
      checkIn: { isFlexible: false, start: "08:00", end: "10:00" },
      checkOut: { time: "22:00" },
      handoverDetails: "Keys and AV desk briefing issued by on-site manager 30 mins prior.",
      availability: {
        minDuration: v.basePrice.minDuration,
        maxDuration: v.basePrice.unit === "day" ? 14 : 16,
        bookingWindow: 24,
        operationalHours: { open: "08:00", close: "22:00" },
        unavailableDates: [],
        unavailableSlots: [],
        customPrices: [],
        advanceNotice: { days: 1 },
        preparationTime: 1,
      },
      cancellationPolicy: {
        tiers: [{ daysBefore: 14, refundPercent: 100 }, { daysBefore: 7, refundPercent: 50 }],
        maxReschedules: 2,
      },
      priceHistory: v.priceHistory,
      status: "LISTED",
      createdBy: target._id,
      coOrganisers: coOrgIds,
      staff: staffMemberIds,
      performance: { ...v.stats, bookings: 0, revenue: 0 },
      munasabaVerification: v.munasabaVerification,
    });
    await setTimestamps(EventCenter, doc._id, v.createdAt, NOW);
  }

  // Accepted Co-Organiser Invitations (a@a.com, b@b.com)
  const coOrgPerms = ["ALL_ACCESS", "MANAGE_LISTING", "MANAGE_CALENDAR", "MANAGE_BOOKINGS", "MANAGE_TICKETS", "VIEW_FINANCES", "MANAGE_STAFF", "SCAN_TICKET"];
  await CoOrganiserInvitation.insertMany([coOrgA, coOrgB].map((u) => ({
    host: target._id,
    coOrganiserEmail: u.email,
    coOrganiser: u._id,
    listings: allListingRefs,
    permissions: coOrgPerms,
    status: "ACCEPTED",
    acceptedAt: d("2025-01-15T10:00:00.000Z"),
    permissionHistory: [
      { action: "INVITED", permissions: coOrgPerms, listings: allListingRefs, actor: target._id, actorRole: "ORGANISER", actorSnapshot: { name: fullName(target), email: target.email }, reason: "Co-organiser onboarded for 2025-2027 operations", at: d("2025-01-14T09:00:00.000Z") },
      { action: "ACCEPTED", permissions: coOrgPerms, listings: allListingRefs, actor: u._id, actorRole: "CO_ORGANISER", actorSnapshot: { name: fullName(u), email: u.email }, reason: "Accepted invitation", at: d("2025-01-15T10:00:00.000Z") },
    ],
  })));

  // Accepted Staff Invitations (c@c.com..f@f.com)
  const staffPerms = ["SCAN_TICKET", "MANAGE_BOOKINGS", "MANAGE_TICKETS", "CUSTOMER_CARE"];
  await StaffInvitation.insertMany([staffC, staffD, staffE, staffF].map((u) => ({
    organiser: target._id,
    staffEmail: u.email,
    staff: u._id,
    listings: allListingRefs,
    permissions: staffPerms,
    status: "ACCEPTED",
    acceptedAt: d("2025-01-16T10:00:00.000Z"),
    expiresAt: d("2025-01-23T10:00:00.000Z"),
    permissionHistory: [
      { action: "INVITED", permissions: staffPerms, listings: allListingRefs, actor: target._id, actorRole: "ORGANISER", actorSnapshot: { name: fullName(target), email: target.email }, reason: "Gate scanner & check-in staff onboarded", at: d("2025-01-15T12:00:00.000Z") },
      { action: "ACCEPTED", permissions: staffPerms, listings: allListingRefs, actor: u._id, actorRole: "STAFF", actorSnapshot: { name: fullName(u), email: u.email }, reason: "Accepted invitation", at: d("2025-01-16T10:00:00.000Z") },
    ],
  })));

  // Venue booking builder (pushes into bulk arrays)
  const venueStats = new Map(venueIds.map((id) => [String(id), { count: 0, revenueMajor: 0 }]));

  function queueVenueBooking(opts) {
    const {
      key,
      venue,
      buyer,
      unit,
      selectedDates,
      duration,
      subtotalMajor,
      status,
      paymentStatus = "COMPLETED",
      saleChannel = "ONLINE",
      issuedBy = null,
      bookingMode = venue.bookingSettings,
      createdAt,
      checkedIn = false,
      checkInMethod = "QR",
      checkedInAt = null,
      checkedInBy = target,
      checkedInRole = "ORGANISER",
      refundState = null,
      payoutStatus = null,
      freezeReason = "",
      holdReason = null,
      rescheduledFrom = null,
      cancellation = null,
      review = null,
    } = opts;

    const bookingId = detId(`vb:${key}`);
    const ref = `${TAG}_VB_${key.toUpperCase()}`;
    const subtotalMinor = Math.round(subtotalMajor * 100);
    const platformFeeMajor = Math.round(subtotalMajor * 0.15);
    const feeMode = venue.basePrice.feeMode === "deduct" ? "ABSORB_BY_ORGANISER" : "PASS_TO_BUYER";
    const buyerFeeMajor = feeMode === "PASS_TO_BUYER" ? platformFeeMajor : 0;
    const orgFeeMajor = feeMode === "ABSORB_BY_ORGANISER" ? platformFeeMajor : 0;
    const orgPayoutMajor = subtotalMajor - orgFeeMajor;
    const orgPayoutMinor = Math.round(orgPayoutMajor * 100);
    const totalMinor = roundUp100(subtotalMinor + Math.round(buyerFeeMajor * 100));
    const totalMajor = totalMinor / 100;
    const gwFeeMinor = saleChannel === "MERCHANT" ? 0 : paystackFeeMinor(totalMinor);
    const tn = generateTicketNumber("MNS");
    const qrPayload = generateQRPayload(tn, venue._id, "EVENT_CENTER");
    const settlementModel = venue.isVerified ? "SPLIT" : "ESCROW";

    const doc = {
      _id: bookingId,
      buyer: buyer._id,
      guestDetails: guestObj(buyer),
      venueSnapshot: {
        venueName: venue.venueName,
        venueType: venue.venueType,
        hallType: venue.hallType,
        venueSetting: venue.venueSetting,
        capacity: venue.capacity,
        coverImage: venue.images[0]?.url,
        images: venue.images.map((i) => ({ url: i.url, position: i.position })),
        location: venue.location,
        timeZone: "Africa/Lagos",
        snapshotAt: createdAt,
      },
      bookingTimeZone: "Africa/Lagos",
      organiser: target._id,
      eventCenter: venue._id,
      selectedDates,
      bookingUnit: unit,
      duration,
      totalPrice: { amount: totalMajor, currency: "NGN" },
      subtotalPrice: { amount: subtotalMajor, currency: "NGN" },
      platformFeeAmount: platformFeeMajor,
      gatewayFeeMinor: gwFeeMinor,
      buyerGatewayFeeAmount: feeMode === "PASS_TO_BUYER" ? gwFeeMinor : 0,
      paymentChannel: saleChannel === "MERCHANT" ? "cash" : "card",
      buyerFeeAmount: buyerFeeMajor,
      organiserFeeAmount: orgFeeMajor,
      organiserPayoutAmount: orgPayoutMajor,
      feePercentage: 15,
      feeMode,
      referralQualifiedAt: paymentStatus === "COMPLETED" && saleChannel === "ONLINE" ? createdAt : null,
      referralPaymentAt: paymentStatus === "COMPLETED" && saleChannel === "ONLINE" ? createdAt : null,
      paymentStatus,
      saleChannel,
      issuedBy: issuedBy ? issuedBy._id : null,
      settlementSource: "GATEWAY",
      cancellation: cancellation || undefined,
      refund: refundState
        ? {
            state: refundState,
            requestedAt: addDays(createdAt, 2),
            amountMinor: subtotalMinor,
            providerId: refundState === "PROCESSED" ? `rf_${key}` : undefined,
            attempts: refundState === "PROCESSED" ? 1 : 0,
          }
        : undefined,
      payoutDestination: bankDest,
      checkoutSubaccount: venue.isVerified ? target.vendorAccountCode : undefined,
      settlementModel,
      verificationTierSnapshot: venue.isVerified ? "MUNASABA_VERIFIED" : "STANDARD_KYC",
      paymentReference: ref,
      invoiceNumber: `INV-${TAG}-${key.toUpperCase()}`,
      status,
      bookingMode,
      reviewedAt: bookingMode === "REVIEW" && status !== "PENDING_REVIEW" ? new Date(createdAt.getTime() + 3600000) : undefined,
      ticketNumber: tn,
      qrPayload,
      checkIn: checkedIn
        ? { isCheckedIn: true, proofVerified: true, checkedInAt: checkedInAt || createdAt, checkedInBy: checkedInBy._id, method: checkInMethod }
        : { isCheckedIn: false },
      cancellationPolicy: { tiers: [{ daysBefore: 14, refundPercent: 100 }, { daysBefore: 7, refundPercent: 50 }], maxReschedules: 2 },
      rescheduleCount: rescheduledFrom ? 1 : 0,
      rescheduledPrice: rescheduledFrom ? { amount: rescheduledFrom.newTotalMajor, currency: "NGN" } : undefined,
      createdAt,
      updatedAt: checkedInAt || createdAt,
    };
    venueBookingsBatch.push(doc);

    if (status !== "CANCELLED") {
      const st = venueStats.get(String(venue._id));
      st.count += 1;
      st.revenueMajor += subtotalMajor;
    }

    if (["ACTIVE", "CONFIRMED", "PENDING_REVIEW"].includes(status)) {
      if (unit === "day") {
        venueCalendarDates.get(String(venue._id)).push(
          ...selectedDates.map((sd) => ({ date: sd.date, type: "BOOKED", bookingId: String(bookingId), bookingUnit: "day", currency: "NGN" })),
        );
      } else {
        venueCalendarSlots.get(String(venue._id)).push(
          ...selectedDates.map((sd) => ({ date: sd.date, startTime: sd.startTime, endTime: sd.endTime, type: "BOOKED", bookingId: String(bookingId), bookingUnit: "hour", currency: "NGN" })),
        );
      }
    }

    if (checkedIn) {
      const sessions = bookingSessions({ selectedDates, bookingUnit: unit, bookingTimeZone: "Africa/Lagos" });
      for (const s of sessions) {
        const attAt = checkedInAt || new Date(s.startsAt);
        venueAttendanceBatch.push({
          _id: `${venue._id}:${bookingId}:${s.sessionId}`,
          eventCenter: venue._id,
          bookingId: String(bookingId),
          sessionId: s.sessionId,
          status: "ATTENDED",
          revision: 1,
          audit: [
            {
              status: "ATTENDED",
              previousStatus: null,
              actor: checkedInBy._id,
              actorRole: checkedInRole,
              actorSnapshot: actorSnap(checkedInBy, checkedInRole),
              at: attAt,
              reason: checkInMethod === "QR" ? "QR pass scanned at gate" : "Manual arrival check-in",
              method: checkInMethod,
              proofVerified: true,
            },
          ],
          createdAt: attAt,
          updatedAt: attAt,
        });
      }
      pushStaffActivity({
        staffUser: checkedInBy,
        actorRole: checkedInRole,
        listingId: venue._id,
        listingType: "EventCenter",
        action: checkInMethod === "QR" ? "SCAN" : "CHECK_IN",
        title: `Checked in guest at ${venue.venueName}`,
        description: `${fullName(buyer)} (${tn}) verified via ${checkInMethod}.`,
        metadata: { bookingId, ticketNumber: tn, method: checkInMethod },
        createdAt: checkedInAt || createdAt,
      });
    }

    if (review) {
      venueReviewsBatch.push({
        booking: bookingId,
        venue: venue._id,
        author: buyer._id,
        authorName: fullName(buyer),
        rating: review.rating,
        reviewText: review.text,
        status: "APPROVED",
        createdAt: addDays(checkedInAt || createdAt, 2),
        updatedAt: addDays(checkedInAt || createdAt, 2),
      });
    }

    if (saleChannel === "ONLINE" && (paymentStatus === "COMPLETED" || paymentStatus === "REFUNDED")) {
      const isSplit = settlementModel === "SPLIT";
      pushLedger({
        key: `vb_cap:${key}`,
        eventType: "CLIENT_CAPTURE",
        reference: ref,
        sourceType: "EVENT_CENTER_BOOKING",
        sourceId: bookingId,
        settlementModel,
        occurredAt: createdAt,
        description: `${venue.venueName} (${unit}) ${settlementModel} booking capture`,
        lines: [
          { account: "PAYSTACK_CLEARING", direction: "DEBIT", amountMinor: totalMinor, entityType: "EventCenterBooking", entityId: bookingId },
          {
            account: isSplit ? "SPLIT_SUBACCOUNT_PASS_THROUGH" : "ORGANISER_ESCROW_PAYABLE",
            direction: "CREDIT",
            amountMinor: orgPayoutMinor,
            entityType: "User",
            entityId: target._id,
          },
          { account: "PLATFORM_FEE_REVENUE", direction: "CREDIT", amountMinor: totalMinor - orgPayoutMinor, entityType: "Platform", entityId: null },
        ],
      });
    }

    if (!venue.isVerified && payoutStatus && saleChannel === "ONLINE") {
      const vpId = detId(`vp:${key}`);
      const settledAtVal = payoutStatus === "SUCCESS" ? addDays(checkedInAt || createdAt, 2) : undefined;
      const vpDoc = {
        _id: vpId,
        booking: bookingId,
        payoutSequence: 0,
        isSupplemental: false,
        organiser: target._id,
        reference: `${TAG}_VP_${key.toUpperCase()}`,
        amountMinor: orgPayoutMinor,
        currency: "NGN",
        destination: bankDest,
        recipientCode: "RCP_ots2y_ahmad",
        status: payoutStatus,
        holdReason: payoutStatus === "HOLDING" ? (holdReason || "AWAITING_CHECKIN") : null,
        checkedInAt: checkedIn ? (checkedInAt || createdAt) : null,
        releaseEligibleAt: payoutStatus === "HOLDING" ? d("2027-02-20T12:00:00.000Z") : (checkedInAt || createdAt),
        fallbackReleaseAt: payoutStatus === "HOLDING" ? d("2027-02-23T12:00:00.000Z") : null,
        createdAt,
        updatedAt: settledAtVal || createdAt,
      };
      if (payoutStatus === "FROZEN") {
        vpDoc.frozenAt = d("2026-12-20T10:00:00.000Z");
        vpDoc.frozenBy = staff._id;
        vpDoc.freezeReason = freezeReason || "Guest raised audio equipment complaint under review.";
      }
      if (payoutStatus === "SUCCESS") {
        vpDoc.settlementReference = `NIP_${TAG}_VP_${key.toUpperCase()}`;
        vpDoc.settledAt = settledAtVal;
        vpDoc.settledBy = staff._id;
        vpDoc.receipt = rcptVenueConfirmed;
        pushLedger({
          key: `vp_pay:${key}`,
          eventType: "ORGANISER_PAYOUT",
          reference: vpDoc.reference,
          sourceType: "VenuePayout",
          sourceId: vpId,
          settlementModel: "ESCROW",
          occurredAt: settledAtVal,
          description: `Escrow payout settled for ${venue.venueName}`,
          lines: [
            { account: "ORGANISER_ESCROW_PAYABLE", direction: "DEBIT", amountMinor: orgPayoutMinor, entityType: "User", entityId: target._id },
            { account: "PLATFORM_BANK_SETTLED", direction: "CREDIT", amountMinor: orgPayoutMinor, entityType: "Platform", entityId: null },
          ],
        });
      }
      venuePayoutsBatch.push(vpDoc);
    }

    if (!venue.isVerified && refundState === "PROCESSED") {
      pushLedger({
        key: `vb_ref:${key}`,
        eventType: "CLIENT_REFUND",
        reference: `rf_${key}`,
        sourceType: "EVENT_CENTER_BOOKING",
        sourceId: bookingId,
        settlementModel: "ESCROW",
        occurredAt: addDays(createdAt, 4),
        description: `Escrow refund processed for ${venue.venueName}`,
        lines: [
          { account: "ORGANISER_ESCROW_PAYABLE", direction: "DEBIT", amountMinor: subtotalMinor, entityType: "User", entityId: target._id },
          { account: "PAYSTACK_CLEARING", direction: "CREDIT", amountMinor: subtotalMinor, entityType: "User", entityId: buyer._id },
        ],
      });
    }

    return { bookingId, subtotalMinor, orgPayoutMinor, ref };
  }

  function queueDirectVenueRefund({ key, venue, bookingId, buyer, amountMinor, stage, idx, receipt }) {
    const dueAt = stage === "DISPUTED" ? d("2026-11-15T12:00:00.000Z") : d("2027-01-12T12:00:00.000Z");
    const settlementId = `stl_${TAG}_${key}`;
    const hasDetails = stage !== "AWAITING_BUYER_DETAILS";
    const hasSettlement = ["PREPARED", "READY_TO_SEND", "MARKED_PAID", "CONFIRMED_BY_BUYER", "DISPUTED"].includes(stage);
    const hasReceipt = ["READY_TO_SEND", "MARKED_PAID", "CONFIRMED_BY_BUYER", "DISPUTED"].includes(stage);
    const isPaid = ["MARKED_PAID", "CONFIRMED_BY_BUYER", "DISPUTED"].includes(stage);
    const dbStatus =
      stage === "AWAITING_BUYER_DETAILS"
        ? "AWAITING_BUYER_DETAILS"
        : ["DUE_READY", "PREPARED", "READY_TO_SEND"].includes(stage)
          ? "DUE_FROM_ORGANISER"
          : stage;

    const doc = {
      _id: detId(`vref:${key}`),
      resourceTitle: venue.venueName,
      eventCenterId: venue._id,
      bookingId,
      ticketId: bookingId,
      originalBuyer: buyer._id,
      buyer: buyer._id,
      organiser: target._id,
      amountMinor,
      sentMinor: isPaid ? amountMinor : 0,
      confirmedMinor: stage === "CONFIRMED_BY_BUYER" ? amountMinor : 0,
      currency: "NGN",
      bankDetails: hasDetails ? sampleCustomerBank(idx, buyer) : undefined,
      bankDetailsVersion: hasDetails ? 1 : 0,
      bankDetailsSubmittedAt: hasDetails ? d("2026-12-26T10:00:00.000Z") : undefined,
      settlement: hasSettlement ? { id: settlementId, bankDetailsVersion: 1, preparedAt: d("2026-12-27T11:00:00.000Z"), preparedBy: target._id } : undefined,
      receipt: hasReceipt ? { ...receipt, settlementId } : undefined,
      paidSettlementId: isPaid ? settlementId : undefined,
      organiserReference: isPaid ? `NIP-REF-${TAG}-${key.toUpperCase()}` : undefined,
      markedPaidAt: isPaid ? d("2026-12-28T15:00:00.000Z") : undefined,
      confirmationDueAt: isPaid ? d("2027-01-04T15:00:00.000Z") : undefined,
      confirmedAt: stage === "CONFIRMED_BY_BUYER" ? d("2026-12-29T09:00:00.000Z") : undefined,
      disputeReason: stage === "DISPUTED" ? "Transfer alert not yet reflected in my bank statement after 48 hours." : undefined,
      supportRequest: stage === "DISPUTED" ? { reason: "Customer escalated missing transfer alert", requestedAt: d("2026-12-30T10:00:00.000Z"), status: "OPEN" } : undefined,
      managementCase:
        stage === "DISPUTED"
          ? {
              status: "IN_REVIEW",
              assignedTo: staff._id,
              notes: [{ author: staff._id, body: "Requested NIP session ID trace from organiser GTBank desk.", createdAt: d("2026-12-31T10:00:00.000Z") }],
            }
          : { status: "OPEN", notes: [] },
      status: dbStatus,
      dueAt,
      createdAt: d("2026-12-20T12:00:00.000Z"),
      updatedAt: d("2026-12-30T12:00:00.000Z"),
    };
    venueRefundsBatch.push(doc);
  }

  async function createManualVenueBooking({ key, venue, buyer, unit, selectedDates, totalMajor, depositMajor, cancelled = false, createdAt }) {
    const manualId = `manual-${TAG.toLowerCase()}-${key}`;
    const totalMinor = Math.round(totalMajor * 100);
    const depositMinor = Math.round(depositMajor * 100);
    const balanceMinor = totalMinor - depositMinor;

    if (unit === "day") {
      venueCalendarDates.get(String(venue._id)).push(
        ...selectedDates.map((sd) => ({
          date: sd.date,
          type: "MANUAL",
          bookingId: manualId,
          bookingUnit: "day",
          currency: "NGN",
          clientName: fullName(buyer),
          clientPhone: buyer.phoneNumber || "+2348031112233",
          clientEmail: buyer.email,
          totalPrice: totalMajor,
          depositAmount: depositMajor,
          paymentStatus: balanceMinor === 0 ? "paid" : "partially_paid",
        })),
      );
    } else {
      venueCalendarSlots.get(String(venue._id)).push(
        ...selectedDates.map((sd) => ({
          date: sd.date,
          startTime: sd.startTime,
          endTime: sd.endTime,
          type: "MANUAL",
          bookingId: manualId,
          bookingUnit: "hour",
          currency: "NGN",
          clientName: fullName(buyer),
          clientPhone: buyer.phoneNumber || "+2348031112233",
          clientEmail: buyer.email,
          totalPrice: totalMajor,
          depositAmount: depositMajor,
          paymentStatus: balanceMinor === 0 ? "paid" : "partially_paid",
        })),
      );
    }

    const payments = [
      {
        id: `${TAG}-pay-sec-${key}`,
        kind: "SECURITY_DEPOSIT",
        amountMinor: 5000000,
        method: "BANK_TRANSFER",
        reference: `SEC-${key.toUpperCase()}`,
        reason: "Refundable hall damage deposit",
        at: createdAt,
        actor: target._id,
        actorRole: "ORGANISER",
        actorSnapshot: actorSnap(target),
      },
    ];
    if (!cancelled && balanceMinor > 0) {
      payments.push(
        {
          id: `${TAG}-pay-bal-${key}`,
          kind: "PAYMENT",
          amountMinor: balanceMinor,
          method: "BANK_TRANSFER",
          reference: `BAL-${key.toUpperCase()}`,
          reason: "Final installment settled prior to handover",
          at: addDays(createdAt, 3),
          actor: target._id,
          actorRole: "ORGANISER",
          actorSnapshot: actorSnap(target),
        },
        {
          id: `${TAG}-pay-ret-${key}`,
          kind: "SECURITY_RETURN",
          amountMinor: 5000000,
          method: "BANK_TRANSFER",
          reference: `RET-${key.toUpperCase()}`,
          reason: "Hall inspected clean — deposit returned in full",
          at: addDays(createdAt, 10),
          actor: target._id,
          actorRole: "ORGANISER",
          actorSnapshot: actorSnap(target),
        },
      );
    }

    const opsDoc = await BookingOperations.create({
      _id: `${venue._id}:${manualId}`,
      eventCenter: venue._id,
      bookingId: manualId,
      invoiceNumber: `MAN-${TAG}-${key.toUpperCase()}`,
      revision: 2,
      customerId: buyer._id,
      bookingSnapshot: {
        bookingId: manualId,
        venueName: venue.venueName,
        bookingUnit: unit,
        selectedDates,
        clientName: fullName(buyer),
        clientEmail: buyer.email,
        status: cancelled ? "CANCELLED" : "COMPLETED",
      },
      openingPaidMinor: depositMinor,
      agreedPrice: { amount: totalMajor, currency: "NGN" },
      eventPurpose: cancelled ? "Corporate Annual Retreat (Cancelled)" : "Traditional Wedding Reception",
      guestCount: 350,
      seating: "Banquet round tables",
      clientRequests: "Needs stage backdrop + standby lighting rig",
      privateNotes: "Offline walk-in contract recorded in Munasaba Operations Ledger.",
      refundAccount: cancelled ? { ...sampleCustomerBank(2, buyer), updatedBy: buyer._id, updatedAt: createdAt } : undefined,
      refunds: cancelled
        ? [{ id: `${TAG}-mref-${key}`, amountMinor: depositMinor - 2500000, reason: "Client cancelled 10 days before event; ₦25,000 admin fee retained.", status: "APPROVED", approvedAt: addDays(createdAt, 4), approvedBy: target._id }]
        : [],
      cancellationFeeMinor: cancelled ? 2500000 : 0,
      cancellationFeeReason: cancelled ? "Retained administrative date-hold fee" : undefined,
      payments,
      handovers: cancelled
        ? []
        : [{ sessionId: "manual-handover-1", checkedOutAt: addDays(createdAt, 9), cleaned: true, damageNotes: "Zero damage reported.", overtimeMinutes: 0, actor: target._id, actorRole: "ORGANISER", actorSnapshot: actorSnap(target) }],
      audit: [
        { action: "MANUAL_BOOKING_CREATED", at: createdAt, reason: "Walk-in contract signed", actor: target._id, actorRole: "ORGANISER", actorSnapshot: actorSnap(target) },
        cancelled
          ? { action: "MANUAL_BOOKING_CANCELLED", at: addDays(createdAt, 4), reason: "Client cancellation", actor: target._id, actorRole: "ORGANISER", actorSnapshot: actorSnap(target) }
          : { action: "HANDOVER_RECORDED", at: addDays(createdAt, 9), reason: "Clean post-event handover", actor: target._id, actorRole: "ORGANISER", actorSnapshot: actorSnap(target) },
      ],
    });
    await setTimestamps(BookingOperations, opsDoc._id, createdAt, addDays(createdAt, 5));
  }

  // ---- Populate 35 historical 2025-2026 completed bookings per venue (140 total) ----
  console.log("Seeding 140 historical + active/special venue bookings across all 4 Event Centers...");
  const vCheckInTeamByVenue = [
    [
      { user: staffC, role: "STAFF" },
      { user: staffF, role: "STAFF" },
      { user: coOrgB, role: "CO_ORGANISER" },
      { user: target, role: "ORGANISER" },
    ],
    [
      { user: staffE, role: "STAFF" },
      { user: staffF, role: "STAFF" },
      { user: coOrgA, role: "CO_ORGANISER" },
      { user: target, role: "ORGANISER" },
    ],
    [
      { user: staffC, role: "STAFF" },
      { user: staffF, role: "STAFF" },
      { user: coOrgB, role: "CO_ORGANISER" },
      { user: target, role: "ORGANISER" },
    ],
    [
      { user: staffE, role: "STAFF" },
      { user: staffF, role: "STAFF" },
      { user: coOrgA, role: "CO_ORGANISER" },
      { user: target, role: "ORGANISER" },
    ],
  ];

  const histStart = d("2025-01-28T00:00:00.000Z");
  const reviewTargets = [13, 13, 12, 12]; // 50 VenueReviews total
  let clientCursor = 0;

  for (let vi = 0; vi < venueDefs.length; vi++) {
    const venue = venueDefs[vi];
    const team = vCheckInTeamByVenue[vi];
    for (let i = 0; i < 35; i++) {
      const bookingDay = isoDateOnly(addDays(histStart, i * 18 + vi * 2)); // strictly non-overlapping, spans Jan 2025 -> Oct 2026
      const createdAt = addDays(bookingDay, -12);
      const isWeekend = bookingDay.getUTCDay() === 0 || bookingDay.getUTCDay() === 6;
      const buyer = pickClient(clientCursor++);
      const actor = team[i % team.length];
      const unit = venue.basePrice.unit;
      const duration = unit === "day" ? 1 : 3 + (i % 4);
      const unitRate = isWeekend ? venue.weekendPrice.amount : venue.basePrice.amount;
      const subtotalMajor = unitRate * duration;
      const selectedDates =
        unit === "day"
          ? [{ date: bookingDay }]
          : [{ date: bookingDay, startTime: i % 2 === 0 ? "09:00" : "14:00", endTime: i % 2 === 0 ? `${String(9 + duration).padStart(2, "0")}:00` : `${String(14 + duration).padStart(2, "0")}:00` }];

      queueVenueBooking({
        key: `v${vi + 1}_h_${String(i).padStart(2, "0")}`,
        venue,
        buyer,
        unit,
        selectedDates,
        duration,
        subtotalMajor,
        status: "COMPLETED",
        createdAt,
        checkedIn: true,
        checkInMethod: i % 4 === 0 ? "MANUAL" : "QR",
        checkedInAt: new Date(bookingDay.getTime() + (unit === "day" ? 8.5 : i % 2 === 0 ? 9 : 14) * 3600000),
        checkedInBy: actor.user,
        checkedInRole: actor.role,
        payoutStatus: venue.isVerified ? null : "SUCCESS",
        review: i < reviewTargets[vi] ? { rating: i % 5 === 0 ? 4 : 5, text: REVIEW_COMMENTS[(i + vi) % REVIEW_COMMENTS.length] } : null,
      });
    }
  }

  // ---- Venue 1 special lifecycles (DAY, Standard KYC / ESCROW) ----
  queueVenueBooking({ key: "v1_2026_ready", venue: venueDefs[0], buyer: pickClient(clientCursor++), unit: "day", selectedDates: [{ date: d("2026-12-27T00:00:00.000Z") }], duration: 1, subtotalMajor: 250000, status: "CONFIRMED", createdAt: d("2026-12-10T10:00:00.000Z"), checkedIn: true, checkInMethod: "QR", checkedInAt: d("2026-12-27T08:45:00.000Z"), checkedInBy: staffC, checkedInRole: "STAFF", payoutStatus: "READY" });
  queueVenueBooking({ key: "v1_2027_hold", venue: venueDefs[0], buyer: pickClient(clientCursor++), unit: "day", selectedDates: [{ date: d("2027-02-14T00:00:00.000Z") }], duration: 1, subtotalMajor: 300000, status: "CONFIRMED", createdAt: d("2026-12-29T16:00:00.000Z"), checkedIn: false, payoutStatus: "HOLDING", holdReason: "AWAITING_CHECKIN" });
  queueVenueBooking({ key: "v1_2026_frozen", venue: venueDefs[0], buyer: pickClient(clientCursor++), unit: "day", selectedDates: [{ date: d("2026-12-15T00:00:00.000Z") }], duration: 1, subtotalMajor: 250000, status: "COMPLETED", createdAt: d("2026-11-30T11:00:00.000Z"), checkedIn: true, checkedInAt: d("2026-12-15T09:00:00.000Z"), checkedInBy: coOrgB, checkedInRole: "CO_ORGANISER", payoutStatus: "FROZEN", freezeReason: "Guest escalated cooling outage; awaiting final resolution." });

  const v1ReschBuyer = pickClient(clientCursor++);
  const v1Resch = queueVenueBooking({ key: "v1_resch", venue: venueDefs[0], buyer: v1ReschBuyer, unit: "day", selectedDates: [{ date: d("2027-03-06T00:00:00.000Z") }], duration: 1, subtotalMajor: 250000, status: "CONFIRMED", createdAt: d("2026-11-05T10:00:00.000Z"), payoutStatus: "HOLDING", rescheduledFrom: { newTotalMajor: 300000 } });
  const v1ReschCo = await VenueRescheduleCheckout.create({
    _id: detId("vrch:v1"),
    booking: v1Resch.bookingId,
    buyer: v1ReschBuyer._id,
    organiser: target._id,
    eventCenter: V_DAY_KYC,
    paymentReference: `${TAG}_VRCH_V1`,
    status: "COMPLETED",
    paymentStatus: "COMPLETED",
    totalPrice: { amount: 57500, currency: "NGN" },
    platformFeeAmount: 7500,
    gatewayFeeMinor: paystackFeeMinor(5750000),
    paymentChannel: "card",
    guestDetails: { email: v1ReschBuyer.email },
    settlementModel: "ESCROW",
    verificationTierSnapshot: "STANDARD_KYC",
    payoutDestination: bankDest,
    reason: "Moved from weekday to Saturday peak rate",
    originalCount: 1,
    ledgerRevision: 1,
  });
  venuePayoutsBatch.push({
    _id: detId("vp:v1_resch_sup1"),
    booking: v1Resch.bookingId,
    payoutSequence: 1,
    isSupplemental: true,
    rescheduleAttempt: v1ReschCo._id,
    organiser: target._id,
    reference: `${TAG}_VP_V1_SUP1`,
    amountMinor: 5000000,
    currency: "NGN",
    destination: bankDest,
    status: "HOLDING",
    holdReason: "AWAITING_CHECKIN",
    releaseEligibleAt: d("2027-03-08T12:00:00.000Z"),
    createdAt: d("2026-11-05T12:00:00.000Z"),
    updatedAt: d("2026-11-05T12:00:00.000Z"),
  });

  const v1RfDoneBuyer = pickClient(clientCursor++);
  const v1RfPendBuyer = pickClient(clientCursor++);
  queueVenueBooking({ key: "v1_esc_rf_done", venue: venueDefs[0], buyer: v1RfDoneBuyer, unit: "day", selectedDates: [{ date: d("2026-12-08T00:00:00.000Z") }], duration: 1, subtotalMajor: 250000, status: "CANCELLED", paymentStatus: "REFUNDED", createdAt: d("2026-11-12T10:00:00.000Z"), refundState: "PROCESSED", cancellation: { at: d("2026-11-22T12:00:00.000Z"), actor: v1RfDoneBuyer._id, mode: "cancel", reason: "Event postponed" } });
  queueVenueBooking({ key: "v1_esc_rf_pend", venue: venueDefs[0], buyer: v1RfPendBuyer, unit: "day", selectedDates: [{ date: d("2027-04-10T00:00:00.000Z") }], duration: 1, subtotalMajor: 250000, status: "CANCELLED", paymentStatus: "COMPLETED", createdAt: d("2026-12-20T10:00:00.000Z"), refundState: "PENDING_APPROVAL", cancellation: { at: d("2026-12-30T14:00:00.000Z"), actor: v1RfPendBuyer._id, mode: "cancel", reason: "Family travel emergency" } });

  await createManualVenueBooking({ key: "v1_m_done", venue: venueDefs[0], buyer: pickClient(clientCursor++), unit: "day", selectedDates: [{ date: d("2026-12-03T00:00:00.000Z") }], totalMajor: 280000, depositMajor: 100000, createdAt: d("2026-11-01T10:00:00.000Z") });
  await createManualVenueBooking({ key: "v1_m_canc", venue: venueDefs[0], buyer: pickClient(clientCursor++), unit: "day", selectedDates: [{ date: d("2027-01-25T00:00:00.000Z") }], totalMajor: 250000, depositMajor: 100000, cancelled: true, createdAt: d("2026-12-18T10:00:00.000Z") });

  // ---- Venue 2 special lifecycles (DAY, Munasaba Verified / SPLIT + all 7 pinpoint direct refund stages on p..v) ----
  queueVenueBooking({ key: "v2_2027_conf", venue: venueDefs[1], buyer: pickClient(clientCursor++), unit: "day", selectedDates: [{ date: d("2027-02-28T00:00:00.000Z") }], duration: 1, subtotalMajor: 400000, status: "CONFIRMED", createdAt: d("2026-12-22T10:00:00.000Z") });
  queueVenueBooking({ key: "v2_2027_merch", venue: venueDefs[1], buyer: pickClient(clientCursor++), unit: "day", selectedDates: [{ date: d("2027-03-10T00:00:00.000Z") }], duration: 1, subtotalMajor: 400000, status: "CONFIRMED", saleChannel: "MERCHANT", issuedBy: merchantG, createdAt: d("2026-12-26T10:00:00.000Z") });
  queueVenueBooking({ key: "v2_2027_pendrev", venue: venueDefs[1], buyer: pickClient(clientCursor++), unit: "day", selectedDates: [{ date: d("2027-03-20T00:00:00.000Z") }], duration: 1, subtotalMajor: 480000, status: "PENDING_REVIEW", createdAt: d("2026-12-31T10:00:00.000Z"), bookingMode: "REVIEW" });
  queueVenueBooking({ key: "v2_2026_declined", venue: venueDefs[1], buyer: pickClient(clientCursor++), unit: "day", selectedDates: [{ date: d("2026-11-28T00:00:00.000Z") }], duration: 1, subtotalMajor: 400000, status: "CANCELLED", createdAt: d("2026-11-01T10:00:00.000Z"), cancellation: { at: d("2026-11-02T10:00:00.000Z"), actor: target._id, mode: "decline", reason: "Schedule conflicted with maintenance", refundMode: "DIRECT" } });

  const splitStages = [
    { suffix: "await", stage: "AWAITING_BUYER_DETAILS", receipt: null },
    { suffix: "due", stage: "DUE_READY", receipt: null },
    { suffix: "prep", stage: "PREPARED", receipt: null },
    { suffix: "rcpt", stage: "READY_TO_SEND", receipt: rcptVenueReady },
    { suffix: "sent", stage: "MARKED_PAID", receipt: rcptVenueSent },
    { suffix: "conf", stage: "CONFIRMED_BY_BUYER", receipt: rcptVenueConfirmed },
    { suffix: "disp", stage: "DISPUTED", receipt: rcptVenueDisputed },
  ];
  for (let i = 0; i < splitStages.length; i++) {
    const s = splitStages[i];
    const holder = venueRefundHolders[i]; // p..v
    const res = queueVenueBooking({
      key: `v2_rf_${s.suffix}`,
      venue: venueDefs[1],
      buyer: holder,
      unit: "day",
      selectedDates: [{ date: d(`2027-01-${String(18 + i).padStart(2, "0")}T00:00:00.000Z`) }],
      duration: 1,
      subtotalMajor: 400000,
      status: "CANCELLED",
      createdAt: d("2026-12-01T10:00:00.000Z"),
      cancellation: { at: d("2026-12-20T12:00:00.000Z"), actor: holder._id, mode: "cancel", reason: `Direct refund test (${s.stage})`, refundMode: "DIRECT" },
    });
    queueDirectVenueRefund({ key: `v2_rf_${s.suffix}`, venue: venueDefs[1], bookingId: res.bookingId, buyer: holder, amountMinor: res.subtotalMinor, stage: s.stage, idx: i, receipt: s.receipt });
  }
  for (let i = 0; i < 3; i++) {
    const holder = pickClient(clientCursor++);
    const res = queueVenueBooking({
      key: `v2_rf_hist_${i}`,
      venue: venueDefs[1],
      buyer: holder,
      unit: "day",
      selectedDates: [{ date: d(`2026-12-${String(5 + i).padStart(2, "0")}T00:00:00.000Z`) }],
      duration: 1,
      subtotalMajor: 400000,
      status: "CANCELLED",
      createdAt: d("2026-11-10T10:00:00.000Z"),
      cancellation: { at: d("2026-11-20T12:00:00.000Z"), actor: holder._id, mode: "cancel", reason: "Historical completed direct refund", refundMode: "DIRECT" },
    });
    queueDirectVenueRefund({ key: `v2_rf_hist_${i}`, venue: venueDefs[1], bookingId: res.bookingId, buyer: holder, amountMinor: res.subtotalMinor, stage: "CONFIRMED_BY_BUYER", idx: i + 10, receipt: rcptVenueConfirmed });
  }

  // ---- Venue 3 special lifecycles (HOUR, Standard KYC / ESCROW) ----
  queueVenueBooking({ key: "v3_2026_ready", venue: venueDefs[2], buyer: pickClient(clientCursor++), unit: "hour", selectedDates: [{ date: d("2026-12-28T00:00:00.000Z"), startTime: "10:00", endTime: "14:00" }], duration: 4, subtotalMajor: 180000, status: "CONFIRMED", createdAt: d("2026-12-11T10:00:00.000Z"), checkedIn: true, checkInMethod: "QR", checkedInAt: d("2026-12-28T09:50:00.000Z"), checkedInBy: staffF, checkedInRole: "STAFF", payoutStatus: "READY" });
  queueVenueBooking({ key: "v3_2027_hold", venue: venueDefs[2], buyer: pickClient(clientCursor++), unit: "hour", selectedDates: [{ date: d("2027-02-05T00:00:00.000Z"), startTime: "10:00", endTime: "14:00" }], duration: 4, subtotalMajor: 180000, status: "CONFIRMED", createdAt: d("2026-12-28T10:00:00.000Z"), payoutStatus: "HOLDING", holdReason: "AWAITING_CHECKIN" });
  const v3RfPendBuyer = pickClient(clientCursor++);
  queueVenueBooking({ key: "v3_esc_rf_pend", venue: venueDefs[2], buyer: v3RfPendBuyer, unit: "hour", selectedDates: [{ date: d("2027-02-12T00:00:00.000Z"), startTime: "09:00", endTime: "12:00" }], duration: 3, subtotalMajor: 135000, status: "CANCELLED", createdAt: d("2026-12-21T10:00:00.000Z"), refundState: "PENDING_APPROVAL", cancellation: { at: d("2026-12-29T10:00:00.000Z"), actor: v3RfPendBuyer._id, mode: "cancel", reason: "Board meeting moved online" } });
  await createManualVenueBooking({ key: "v3_m_done", venue: venueDefs[2], buyer: pickClient(clientCursor++), unit: "hour", selectedDates: [{ date: d("2026-11-11T00:00:00.000Z"), startTime: "10:00", endTime: "14:00" }], totalMajor: 180000, depositMajor: 90000, createdAt: d("2026-11-01T10:00:00.000Z") });
  await createManualVenueBooking({ key: "v3_m_canc", venue: venueDefs[2], buyer: pickClient(clientCursor++), unit: "hour", selectedDates: [{ date: d("2027-01-29T00:00:00.000Z"), startTime: "13:00", endTime: "16:00" }], totalMajor: 135000, depositMajor: 70000, cancelled: true, createdAt: d("2026-12-19T10:00:00.000Z") });

  // ---- Venue 4 special lifecycles (HOUR, Munasaba Verified / SPLIT + all 7 pinpoint direct refund stages on p..v) ----
  queueVenueBooking({ key: "v4_2027_conf", venue: venueDefs[3], buyer: pickClient(clientCursor++), unit: "hour", selectedDates: [{ date: d("2027-02-19T00:00:00.000Z"), startTime: "18:00", endTime: "22:00" }], duration: 4, subtotalMajor: 360000, status: "CONFIRMED", createdAt: d("2026-12-27T10:00:00.000Z") });
  queueVenueBooking({ key: "v4_2027_merch", venue: venueDefs[3], buyer: pickClient(clientCursor++), unit: "hour", selectedDates: [{ date: d("2027-03-05T00:00:00.000Z"), startTime: "16:00", endTime: "20:00" }], duration: 4, subtotalMajor: 300000, status: "CONFIRMED", saleChannel: "MERCHANT", issuedBy: merchantG, createdAt: d("2026-12-29T10:00:00.000Z") });

  for (let i = 0; i < splitStages.length; i++) {
    const s = splitStages[i];
    const holder = venueRefundHolders[i]; // p..v
    const res = queueVenueBooking({
      key: `v4_rf_${s.suffix}`,
      venue: venueDefs[3],
      buyer: holder,
      unit: "hour",
      selectedDates: [{ date: d(`2027-01-${String(19 + i).padStart(2, "0")}T00:00:00.000Z`), startTime: "15:00", endTime: "19:00" }],
      duration: 4,
      subtotalMajor: 300000,
      status: "CANCELLED",
      createdAt: d("2026-12-02T10:00:00.000Z"),
      cancellation: { at: d("2026-12-20T12:00:00.000Z"), actor: holder._id, mode: "cancel", reason: `Hourly venue cancellation (${s.stage})`, refundMode: "DIRECT" },
    });
    queueDirectVenueRefund({ key: `v4_rf_${s.suffix}`, venue: venueDefs[3], bookingId: res.bookingId, buyer: holder, amountMinor: res.subtotalMinor, stage: s.stage, idx: i + 7, receipt: s.receipt });
  }
  for (let i = 0; i < 3; i++) {
    const holder = pickClient(clientCursor++);
    const res = queueVenueBooking({
      key: `v4_rf_hist_${i}`,
      venue: venueDefs[3],
      buyer: holder,
      unit: "hour",
      selectedDates: [{ date: d(`2026-12-${String(9 + i).padStart(2, "0")}T00:00:00.000Z`), startTime: "14:00", endTime: "18:00" }],
      duration: 4,
      subtotalMajor: 300000,
      status: "CANCELLED",
      createdAt: d("2026-11-12T10:00:00.000Z"),
      cancellation: { at: d("2026-11-22T12:00:00.000Z"), actor: holder._id, mode: "cancel", reason: "Historical completed hourly refund", refundMode: "DIRECT" },
    });
    queueDirectVenueRefund({ key: `v4_rf_hist_${i}`, venue: venueDefs[3], bookingId: res.bookingId, buyer: holder, amountMinor: res.subtotalMinor, stage: "CONFIRMED_BY_BUYER", idx: i + 14, receipt: rcptVenueConfirmed });
  }

  // Flush venue calendar, performance, activities & expenses
  for (const v of venueDefs) {
    const st = venueStats.get(String(v._id));
    const datesArr = venueCalendarDates.get(String(v._id));
    const slotsArr = venueCalendarSlots.get(String(v._id));
    await EventCenter.updateOne(
      { _id: v._id },
      {
        $set: {
          "availability.unavailableDates": datesArr,
          "availability.unavailableSlots": slotsArr,
          "performance.bookings": st.count,
          "performance.revenue": st.revenueMajor,
        },
      },
    );
    await VenueActivity.insertMany([
      { eventCenter: v._id, organiser: target._id, action: "VENUE_CREATED", performedBy: target._id, actorRole: "ORGANISER", actorSnapshot: actorSnap(target), summary: `Created venue "${v.venueName}"`, createdAt: v.createdAt },
      { eventCenter: v._id, organiser: target._id, action: "VENUE_PUBLISHED", performedBy: target._id, actorRole: "ORGANISER", actorSnapshot: actorSnap(target), summary: `Published "${v.venueName}" (${v.basePrice.unit}-based booking)`, createdAt: addDays(v.createdAt, 1) },
      { eventCenter: v._id, organiser: target._id, action: "VENUE_PRICE_UPDATED", performedBy: target._id, actorRole: "ORGANISER", actorSnapshot: actorSnap(target), summary: `Annual 2026 tariff updated to NGN ${v.basePrice.amount.toLocaleString()}/${v.basePrice.unit}`, createdAt: d("2026-01-02T10:00:00.000Z") },
      { eventCenter: v._id, organiser: target._id, action: "BOOKING_CHECKED_IN", performedBy: staffC._id, actorRole: "STAFF", actorSnapshot: actorSnap(staffC, "STAFF"), summary: "Verified guest arrival via QR pass scan", createdAt: d("2026-12-27T08:45:00.000Z") },
      { eventCenter: v._id, organiser: target._id, action: "REFUND_PAID", performedBy: target._id, actorRole: "ORGANISER", actorSnapshot: actorSnap(target), summary: `Refund lifecycle processed (${v.isVerified ? "direct transfer w/ receipt" : "escrow batch"})`, createdAt: d("2026-12-28T15:00:00.000Z") },
    ]);
    await OrganiserExpense.create({
      organiser: target._id,
      listingType: "EventCenter",
      listingId: v._id,
      listingTitle: v.venueName,
      title: "2026 Generator Diesel & Electrical Maintenance",
      category: "GENERATOR_FUEL",
      amountMinor: 18500000,
      currency: "NGN",
      paymentMethod: "BANK_TRANSFER",
      vendorName: "Katsina Power Services Ltd",
      reference: `${TAG}-EXP-${String(v._id).slice(-6).toUpperCase()}`,
      incurredAt: d("2026-10-01T10:00:00.000Z"),
      recordedBy: target._id,
      audit: [{ action: "CREATED", actor: target._id, at: d("2026-10-01T10:00:00.000Z"), note: "Routine upkeep" }],
    });
  }

  // =========================================================================
  // 2. CREATE 2 EVENTS (1 KYC/ESCROW, 1 Munasaba Verified/SPLIT)
  // =========================================================================
  console.log("Creating 2 Events (PAID/FREE/DONATION tiers, capacities 600/300/200)...");

  const eventDefs = [
    {
      _id: E_KYC,
      title: "Northern Tech & Creators Summit",
      eventType: "TECHNOLOGY_INNOVATION",
      shortDescription: "Annual 2-year flagship tech summit with Paid, Free, and Donation passes (Standard KYC / Escrow).",
      description: "Active across 2025, 2026, and 2027 editions. Funds held in Munasaba Escrow with Paystack refunds on cancellations.",
      isVerified: false,
      createdAt: d("2025-02-01T09:00:00.000Z"),
      schedule: { timeZone: "Africa/Lagos", from: d("2027-02-20T09:00:00.000Z"), to: d("2027-02-20T18:00:00.000Z") },
      location: baseLocation("Arewa Executive Conference & Studio", "Kofar Kaura Layout", 12.9812, 7.6205),
      images: [EVENT_IMAGES[0], EVENT_IMAGES[1]],
      munasabaVerification: noneVerification(),
      performers: [
        { name: "Dr. Yusuf Danjuma", role: "Keynote Speaker", bio: "AI systems lead & founder.", socialLinks: [{ platform: "twitter", url: "https://x.com/yusufdanjuma" }, { platform: "linkedin", url: "https://linkedin.com/in/yusufdanjuma" }] },
        { name: "Zainab Musa", role: "Product Design Lead", bio: "Design systems architect.", socialLinks: [{ platform: "instagram", url: "https://instagram.com/zainabdesigns" }] },
      ],
      tiers: [
        { _id: detId("tt:e1:paid"), name: "Standard Summit Pass", ticketType: "PAID", priceCents: 1500000, commType: "ADD_ON", totalQuantity: 600 },
        { _id: detId("tt:e1:free"), name: "Community Student Pass", ticketType: "FREE", priceCents: 0, commType: "ADD_ON", totalQuantity: 300 },
        { _id: detId("tt:e1:don"), name: "Scholarship Donation Pass", ticketType: "DONATION", minCents: 200000, maxCents: 5000000, commType: "DEDUCT_FROM_PRICE", totalQuantity: 200 },
      ],
    },
    {
      _id: E_VER,
      title: "Katsina Grand Cultural & Music Gala",
      eventType: "MUSIC_CONCERTS",
      shortDescription: "Munasaba Verified annual gala with Paid, Free, and Donation passes (Direct Split Settlement).",
      description: "Munasaba Verified across 2025–2027 editions. Uses Paystack Split settlement and full organiser-managed direct refund lifecycle.",
      isVerified: true,
      createdAt: d("2025-02-10T09:00:00.000Z"),
      schedule: { timeZone: "Africa/Lagos", from: d("2027-03-14T15:00:00.000Z"), to: d("2027-03-14T23:00:00.000Z") },
      location: baseLocation("Savannah Premier Theater & Lounge", "GRA Ring Road", 12.9742, 7.6301),
      images: [EVENT_IMAGES[1], EVENT_IMAGES[0]],
      munasabaVerification: verifiedBlock(staff._id, d("2025-02-18T12:00:00.000Z"), true, 2, "Katsina Cultural Gala Ltd"),
      performers: [
        { name: "Sani Danja Ensemble", role: "Headliner", bio: "Renowned Hausa live band & cultural troupe.", socialLinks: [{ platform: "instagram", url: "https://instagram.com/sanidanja" }, { platform: "youtube", url: "https://youtube.com/@sanidanja" }] },
        { name: "Hauwa Bello", role: "Spoken Word Poet", bio: "Award-winning Northern storyteller.", socialLinks: [{ platform: "twitter", url: "https://x.com/hauwabello" }] },
      ],
      tiers: [
        { _id: detId("tt:e2:paid"), name: "VIP Gala Table Pass", ticketType: "PAID", priceCents: 2500000, commType: "ADD_ON", totalQuantity: 600 },
        { _id: detId("tt:e2:free"), name: "Youth Heritage Pass", ticketType: "FREE", priceCents: 0, commType: "ADD_ON", totalQuantity: 300 },
        { _id: detId("tt:e2:don"), name: "Arts Endowment Donation Pass", ticketType: "DONATION", minCents: 500000, maxCents: 10000000, commType: "ADD_ON", totalQuantity: 200 },
      ],
    },
  ];

  for (const ev of eventDefs) {
    const evDoc = await Event.create({
      _id: ev._id,
      occurrence: 2,
      title: ev.title,
      shortDescription: ev.shortDescription,
      description: ev.description,
      images: ev.images,
      highlights: ["Live Q&A & Stage Shows", "QR Fast-Track Check-In", "VIP Lounge Access"],
      amenities: ["PARKING", "RESTROOMS", "WIFI", "SEATING", "VIP_AREA", "FOOD_STALLS"],
      performers: ev.performers,
      eventType: ev.eventType,
      ageRestriction: { minAge: 16, maxAge: 90 },
      schedule: ev.schedule,
      location: ev.location,
      capacity: 1100,
      safety: ["FIRE_EXTINGUISHER", "EMERGENCY_EXIT", "CCTV", "FIRST_AID_KIT", "SECURITY_STATION"],
      safetyConsiderations: ["FIRE_SAFETY_COMPLIANCE", "EMERGENCY_PLAN", "CROWD_MANAGEMENT"],
      entry: { ticketRequired: true, onSiteTickets: true, idRequired: false, requireProfilePhoto: false },
      ticketGuide: {
        refundPolicy: "Refunds processed per event cancellation policy and Munasaba verification tier.",
        platformPolicyAcknowledged: true,
        refundPolicyType: "REFUNDS_BEFORE_EVENT",
        refundWindowDays: 7,
        refundAmountType: "FULL",
        cancellationRefundMinDays: 3,
        cancellationRefundDays: 7,
        includeFees: false,
      },
      cancellationRefundMinDays: 3,
      cancellationRefundDays: 7,
      arrivalGuide: {
        notes: "Doors open 60 minutes prior to start time.",
        parking: "Secure gated parking on-site.",
        checkInInstructions: "Present QR code ticket in the Munasaba app.",
      },
      status: "LISTED",
      createdBy: target._id,
      coOrganisers: coOrgIds,
      staff: staffMemberIds,
      performance: { views: ev.isVerified ? 58400 : 41800, clicks: ev.isVerified ? 14200 : 10900, wishlists: ev.isVerified ? 3100 : 2400, reach: ev.isVerified ? 98000 : 74000, engagement: ev.isVerified ? 12100 : 9400, messages: 495, pendingInquiries: 2, responseRate: 97, shares: 1680, ticketSales: 0, revenue: 0 },
      munasabaVerification: ev.munasabaVerification,
    });
    await setTimestamps(Event, evDoc._id, ev.createdAt, NOW);

    for (const t of ev.tiers) {
      await EventTicketType.create({
        _id: t._id,
        eventId: ev._id,
        name: t.name,
        description: `${t.ticketType} access tier for ${ev.title}.`,
        additionalInstruction: "Carry valid digital QR pass on your phone.",
        ticketType: t.ticketType,
        totalQuantity: t.totalQuantity,
        soldQuantity: 0, // updated dynamically after ticket generation
        perTransactionLimit: { min: 1, max: 10 },
        salesStartAt: d("2026-11-01T00:00:00.000Z"),
        salesEndAt: new Date(ev.schedule.to.getTime() - 3600000),
        currency: { code: "NGN", symbol: "₦" },
        commission: { percentage: t.ticketType === "FREE" ? 0 : 15, type: t.commType },
        price: t.ticketType === "PAID" ? { amountCents: t.priceCents } : { amountCents: 0 },
        donationRange: t.ticketType === "DONATION" ? { minCents: t.minCents, maxCents: t.maxCents } : undefined,
        occurrence: 2,
        occurrenceHistory: [
          { occurrence: 0, schedule: { from: d("2025-05-10T09:00:00.000Z"), to: d("2025-05-10T18:00:00.000Z") }, soldQuantity: 0, totalQuantity: t.totalQuantity, rolledAt: d("2026-01-10T00:00:00.000Z") },
          { occurrence: 1, schedule: { from: d("2026-06-15T09:00:00.000Z"), to: d("2026-06-15T18:00:00.000Z") }, soldQuantity: 0, totalQuantity: t.totalQuantity, rolledAt: d("2026-10-20T00:00:00.000Z") },
        ],
      });
    }
  }

  // Track exact tier sold counts & payout sums
  const tierSold = { 0: new Map(), 1: new Map(), 2: new Map() };
  const bumpTier = (occ, tierId) => {
    const m = tierSold[occ];
    const k = String(tierId);
    m.set(k, (m.get(k) || 0) + 1);
  };

  function queueTicketOrder({
    key,
    ev,
    tier,
    buyer,
    holder = buyer,
    occurrence,
    subtotalCents,
    saleChannel = "ONLINE",
    issuedBy = target,
    paymentMethod = "CARD",
    paymentStatus = "COMPLETED",
    bookingStatus = "ACTIVE",
    ticketStatus = "UNREDEEMED",
    createdAt,
    redeemedAt = null,
    redeemedBy = target,
    redeemedRole = "ORGANISER",
    checkInMethod = "QR",
    uncheckInHistory = false,
    refundState = null,
    transferredFrom = null,
    transferStatus = "ACCEPTED",
    escrowRefund = null,
    validSchedule = null,
    logStaffScan = false,
  }) {
    const bookingId = detId(`eb:${key}`);
    const ticketId = detId(`uet:${key}`);
    const isFree = tier.ticketType === "FREE" || saleChannel === "COMP";
    const feeCents = isFree ? 0 : Math.round(subtotalCents * 0.15);
    const feeMode = isFree ? "ABSORB_BY_ORGANISER" : tier.commType === "ADD_ON" ? "PASS_TO_BUYER" : "ABSORB_BY_ORGANISER";
    const buyerFeeCents = feeMode === "PASS_TO_BUYER" ? feeCents : 0;
    const orgFeeCents = feeMode === "ABSORB_BY_ORGANISER" ? feeCents : 0;
    const orgPayoutCents = subtotalCents - orgFeeCents;
    const totalCents = roundUp100(subtotalCents + buyerFeeCents);
    const gwFeeMinor = isFree || ["CASH", "POS"].includes(paymentMethod) || saleChannel === "MERCHANT" ? 0 : paystackFeeMinor(totalCents);
    const ref = `${TAG}_EB_${key.toUpperCase()}`;
    const tn = generateTicketNumber("MNB");
    const qrPayload = generateQRPayload(tn, ev._id, "EVENT");
    const sched = validSchedule || ev.schedule;
    const settlementModel = isFree ? "NONE" : ev.isVerified ? "SPLIT" : "ESCROW";

    eventBookingsBatch.push({
      _id: bookingId,
      occurrence,
      eventId: ev._id,
      buyer: buyer._id,
      guestDetails: guestObj(buyer),
      items: [
        {
          ticketId: tier._id,
          name: tier.name,
          quantity: 1,
          pricePerUnit: subtotalCents,
          totalPrice: subtotalCents,
          subtotalAmount: subtotalCents,
          feeMode,
          feeAmount: feeCents,
          buyerFeeAmount: buyerFeeCents,
          organiserFeeAmount: orgFeeCents,
        },
      ],
      subtotalAmount: subtotalCents,
      platformFeeAmount: feeCents,
      gatewayFeeMinor: gwFeeMinor,
      buyerGatewayFeeAmount: buyerFeeCents > 0 ? gwFeeMinor : 0,
      buyerFeeAmount: buyerFeeCents,
      organiserFeeAmount: orgFeeCents,
      organiserPayoutAmount: orgPayoutCents,
      feePercentage: isFree ? 0 : 15,
      feeMode,
      fixedFeeAmount: 0,
      totalAmount: totalCents,
      currency: "NGN",
      referralQualifiedAt: paymentStatus === "COMPLETED" && !isFree && saleChannel === "ONLINE" ? createdAt : null,
      referralPaymentAt: paymentStatus === "COMPLETED" && !isFree && saleChannel === "ONLINE" ? createdAt : null,
      paymentStatus,
      paymentMethod: isFree ? "FREE" : paymentMethod,
      paymentChannel: isFree ? null : paymentMethod === "CARD" ? "card" : "bank_transfer",
      saleChannel,
      walkInBuyer: saleChannel === "MANUAL",
      issuedBy: ["MANUAL", "COMP", "MERCHANT"].includes(saleChannel) ? issuedBy._id : null,
      recipientUser: transferredFrom && transferStatus === "ACCEPTED" ? holder._id : null,
      settlementSource: isFree ? "FREE" : "GATEWAY",
      settlementModel,
      verificationTierSnapshot: isFree ? undefined : ev.isVerified ? "MUNASABA_VERIFIED" : "STANDARD_KYC",
      checkoutSubaccount: !isFree && ev.isVerified ? target.vendorAccountCode : undefined,
      payoutDestination: !isFree ? bankDest : undefined,
      refund: refundState
        ? {
            state: refundState,
            requestedAt: d("2026-06-20T10:00:00.000Z"),
            amountMinor: subtotalCents,
            providerId: refundState === "PROCESSED" ? `rf_${key}` : undefined,
            attempts: refundState === "PROCESSED" ? 1 : 0,
            batchId: detId("erb:e1:occ1"),
          }
        : undefined,
      paymentReference: ref,
      invoiceNumber: `INV-${TAG}-${key.toUpperCase()}`,
      status: bookingStatus,
      createdAt,
      updatedAt: createdAt,
    });

    const checkInHistory = [];
    if (uncheckInHistory) {
      const scanAt = new Date(createdAt.getTime() + 3600000);
      const revertAt = new Date(createdAt.getTime() + 4200000);
      const rejAt = new Date(createdAt.getTime() + 4800000);
      checkInHistory.push(
        { action: "CHECKED_IN", actor: redeemedBy._id, actorRole: redeemedRole, actorSnapshot: actorSnap(redeemedBy, redeemedRole), method: "QR", reason: "Initial gate scan", at: scanAt },
        { action: "UNCHECKED_IN", actor: redeemedBy._id, actorRole: redeemedRole, actorSnapshot: actorSnap(redeemedBy, redeemedRole), method: "MANUAL", reason: "Scanned wrong attendee pass; reverted", previousCheckedInAt: scanAt, previousCheckedInBy: redeemedBy._id, at: revertAt },
        { action: "SCAN_REJECTED", actor: redeemedBy._id, actorRole: redeemedRole, actorSnapshot: actorSnap(redeemedBy, redeemedRole), method: "QR", reason: "Duplicate attempt logged", at: rejAt },
      );
      pushStaffActivity({
        staffUser: redeemedBy,
        actorRole: redeemedRole,
        listingId: ev._id,
        listingType: "Event",
        action: "UNCHECK_IN",
        title: `Reverted check-in at ${ev.title}`,
        description: `Pass ${tn} reverted after gate verification check.`,
        metadata: { ticketId, ticketNumber: tn },
        createdAt: revertAt,
      });
      pushStaffActivity({
        staffUser: redeemedBy,
        actorRole: redeemedRole,
        listingId: ev._id,
        listingType: "Event",
        action: "SCAN_REJECTED",
        title: `Rejected duplicate scan at ${ev.title}`,
        description: `Duplicate QR scan blocked for ${tn}.`,
        metadata: { ticketId, ticketNumber: tn },
        createdAt: rejAt,
      });
    }
    if (ticketStatus === "REDEEMED") {
      checkInHistory.push({
        action: "CHECKED_IN",
        actor: redeemedBy._id,
        actorRole: redeemedRole,
        actorSnapshot: actorSnap(redeemedBy, redeemedRole),
        method: checkInMethod,
        reason: checkInMethod === "QR" ? "QR ticket verified at entry" : "Manual guest lookup check-in",
        at: redeemedAt || createdAt,
      });
      if (logStaffScan) {
        pushStaffActivity({
          staffUser: redeemedBy,
          actorRole: redeemedRole,
          listingId: ev._id,
          listingType: "Event",
          action: checkInMethod === "QR" ? "SCAN" : "CHECK_IN",
          title: `Scanned ticket at ${ev.title}`,
          description: `${fullName(holder)} (${tn}) admitted via ${checkInMethod}.`,
          metadata: { ticketId, ticketNumber: tn, method: checkInMethod },
          createdAt: redeemedAt || createdAt,
        });
      }
    }

    const effectiveOwner = transferredFrom && transferStatus === "PENDING" ? transferredFrom : holder;
    userTicketsBatch.push({
      _id: ticketId,
      occurrence,
      bookingId,
      eventId: ev._id,
      ticketTypeId: tier._id,
      owner: effectiveOwner._id,
      guestDetails: guestObj(effectiveOwner),
      saleChannel,
      walkInBuyer: saleChannel === "MANUAL",
      issuedBy: ["MANUAL", "COMP", "MERCHANT"].includes(saleChannel) ? issuedBy._id : null,
      ticketName: tier.name,
      ticketNumber: tn,
      qrPayload,
      status: ticketStatus,
      invalidatedReason: ticketStatus === "CANCELLED" ? "EVENT_CANCELLED" : null,
      invalidatedAt: ticketStatus === "CANCELLED" ? d("2026-06-18T10:00:00.000Z") : null,
      refundHold: Boolean(escrowRefund),
      validSchedule: { from: sched.from, to: sched.to },
      redeemedAt: ticketStatus === "REDEEMED" ? (redeemedAt || createdAt) : undefined,
      redeemedBy: ticketStatus === "REDEEMED" ? redeemedBy._id : undefined,
      checkIn:
        ticketStatus === "REDEEMED"
          ? { isCheckedIn: true, checkedInAt: redeemedAt || createdAt, checkedInBy: redeemedBy._id, method: checkInMethod }
          : { isCheckedIn: false },
      checkInHistory,
      eventSnapshot: {
        title: ev.title,
        shortDescription: ev.shortDescription,
        coverImage: ev.images[0]?.url,
        eventType: ev.eventType,
        organiser: { name: fullName(target), email: target.email, phoneNumber: target.phoneNumber || "+2348034426430" },
        location: ev.location,
        performers: ev.performers.map((p) => ({ name: p.name, role: p.role })),
        schedule: { startDate: sched.from, endDate: sched.to },
        arrivalGuide: ev.arrivalGuide,
      },
      ticketSnapshot: {
        name: tier.name,
        description: `${tier.ticketType} ticket`,
        ticketType: tier.ticketType,
        price: { amount: subtotalCents / 100, currency: "NGN", symbol: "₦" },
      },
      transferHistory:
        transferredFrom && transferStatus === "ACCEPTED"
          ? [{ fromUser: transferredFrom._id, toUser: holder._id, transferredAt: new Date(createdAt.getTime() + 86400000), previousTicketNumber: `MNB-OLD-${String(ticketId).slice(-6).toUpperCase()}`, previousQrHash: "prev-hash-ots2y" }]
          : [],
      escrowRefund: escrowRefund || undefined,
      createdAt,
      updatedAt: redeemedAt || createdAt,
    });

    if (transferredFrom) {
      transferRequestsBatch.push({
        sender: transferredFrom._id,
        recipient: holder._id,
        ticketId,
        ticketCategory: "USER_EVENT",
        status: transferStatus,
        respondedAt: transferStatus === "ACCEPTED" ? new Date(createdAt.getTime() + 86400000) : null,
        createdAt: new Date(createdAt.getTime() + 3600000),
        updatedAt: new Date(createdAt.getTime() + (transferStatus === "ACCEPTED" ? 86400000 : 3600000)),
      });
    }

    if (ticketStatus !== "CANCELLED") {
      bumpTier(occurrence, tier._id);
    } else if (occurrence === 1) {
      // Track historical occurrence 1 cancelled sales for occurrenceHistory visibility
      bumpTier(occurrence, tier._id);
    }

    if (!isFree && saleChannel === "ONLINE" && (paymentStatus === "COMPLETED" || paymentStatus === "REFUNDED")) {
      const isSplit = settlementModel === "SPLIT";
      pushLedger({
        key: `eb_cap:${key}`,
        eventType: "CLIENT_CAPTURE",
        reference: ref,
        sourceType: "EVENT_BOOKING",
        sourceId: bookingId,
        settlementModel,
        occurredAt: createdAt,
        description: `${ev.title} (${tier.ticketType}) ${settlementModel} ticket capture`,
        lines: [
          { account: "PAYSTACK_CLEARING", direction: "DEBIT", amountMinor: totalCents, entityType: "EventBooking", entityId: bookingId },
          {
            account: isSplit ? "SPLIT_SUBACCOUNT_PASS_THROUGH" : "ORGANISER_ESCROW_PAYABLE",
            direction: "CREDIT",
            amountMinor: orgPayoutCents,
            entityType: "User",
            entityId: target._id,
          },
          { account: "PLATFORM_FEE_REVENUE", direction: "CREDIT", amountMinor: totalCents - orgPayoutCents, entityType: "Platform", entityId: null },
        ],
      });
    }

    return { bookingId, ticketId, subtotalCents, orgPayoutCents, feeCents, isFree, saleChannel };
  }

  // ---- EVENT 1: Northern Tech & Creators Summit (Standard KYC / ESCROW) ----
  console.log("Seeding Event 1 (630 orders across occ 0 [220], occ 1 [30], occ 2 [380])...");
  const [e1Paid, e1Free, e1Don] = eventDefs[0].tiers;
  const e1Occ0Sched = { from: d("2025-05-10T09:00:00.000Z"), to: d("2025-05-10T18:00:00.000Z") };
  const e1Occ1Sched = { from: d("2026-06-15T09:00:00.000Z"), to: d("2026-06-15T18:00:00.000Z") };
  const e1Team = [
    { user: staffC, role: "STAFF" },
    { user: staffD, role: "STAFF" },
    { user: coOrgA, role: "CO_ORGANISER" },
    { user: target, role: "ORGANISER" },
  ];

  // occ 0 (May 2025 Completed): 220 orders (130 PAID, 50 FREE, 40 DONATION), 195 redeemed
  let e1o0NetMinor = 0;
  let e1o0GrossMinor = 0;
  let e1o0FeeMinor = 0;
  const e1o0BookingIds = [];
  for (let i = 0; i < 220; i++) {
    const tier = i < 130 ? e1Paid : i < 180 ? e1Free : e1Don;
    const subtotalCents = tier.ticketType === "PAID" ? 1500000 : tier.ticketType === "FREE" ? 0 : (2 + (i % 8)) * 200000;
    const redeemed = i < 195;
    const actor = e1Team[i % e1Team.length];
    const order = queueTicketOrder({
      key: `e1o0_${String(i).padStart(3, "0")}`,
      ev: eventDefs[0],
      tier,
      buyer: pickClient(i),
      occurrence: 0,
      subtotalCents,
      bookingStatus: "COMPLETED",
      ticketStatus: redeemed ? "REDEEMED" : "UNREDEEMED",
      createdAt: new Date(d("2025-04-01T09:00:00.000Z").getTime() + i * 14400000),
      redeemedAt: redeemed ? new Date(d("2025-05-10T09:05:00.000Z").getTime() + i * 90000) : null,
      redeemedBy: actor.user,
      redeemedRole: actor.role,
      checkInMethod: i % 8 === 0 ? "MANUAL" : "QR",
      validSchedule: e1Occ0Sched,
      logStaffScan: redeemed && i < 60,
    });
    if (!order.isFree) {
      e1o0NetMinor += order.orgPayoutCents;
      e1o0GrossMinor += order.subtotalCents;
      e1o0FeeMinor += order.feeCents;
      e1o0BookingIds.push(order.bookingId);
    }
  }
  const e1Payout0 = await EventPayout.create({
    event: E_KYC,
    occurrence: 0,
    organiser: target._id,
    reference: `${TAG}_EP_E1_OCC0`,
    amountMinor: e1o0NetMinor,
    grossMinor: e1o0GrossMinor,
    platformFeeMinor: e1o0FeeMinor,
    bookingCount: e1o0BookingIds.length,
    bookingIds: e1o0BookingIds,
    currency: "NGN",
    destination: bankDest,
    recipientCode: "RCP_ots2y_ahmad",
    status: "SUCCESS",
    releaseEligibleAt: d("2025-05-12T10:00:00.000Z"),
    settlementReference: `NIP_${TAG}_EP_E1_OCC0`,
    settledAt: d("2025-05-12T14:00:00.000Z"),
    settledBy: staff._id,
    receipt: rcptEventConfirmed,
  });
  pushLedger({
    key: "ep_pay:e1_occ0",
    eventType: "ORGANISER_PAYOUT",
    reference: e1Payout0.reference,
    sourceType: "EventPayout",
    sourceId: e1Payout0._id,
    settlementModel: "ESCROW",
    occurredAt: e1Payout0.settledAt,
    description: "Settled EventPayout for Northern Tech Summit 2025",
    lines: [
      { account: "ORGANISER_ESCROW_PAYABLE", direction: "DEBIT", amountMinor: e1o0NetMinor, entityType: "User", entityId: target._id },
      { account: "PLATFORM_BANK_SETTLED", direction: "CREDIT", amountMinor: e1o0NetMinor, entityType: "Platform", entityId: null },
    ],
  });

  // occ 1 (Jun 2026 Cancelled Escrow Batch): 30 orders (15 PROCESSED, 14 PENDING_APPROVAL, 1 transferred holder x@x.com)
  let e1o1RefundMinor = 0;
  for (let i = 0; i < 30; i++) {
    const isXfer = i === 29;
    const isProcessed = i < 15;
    const tier = isXfer ? e1Paid : i % 3 === 2 ? e1Don : e1Paid;
    const subtotalCents = tier.ticketType === "PAID" ? 1500000 : 1000000;
    e1o1RefundMinor += subtotalCents;
    queueTicketOrder({
      key: `e1o1_rf_${String(i).padStart(2, "0")}`,
      ev: eventDefs[0],
      tier,
      buyer: isXfer ? xferW : pickClient(220 + i),
      holder: isXfer ? xferX : pickClient(220 + i),
      transferredFrom: isXfer ? xferW : null,
      occurrence: 1,
      subtotalCents,
      paymentStatus: isProcessed ? "REFUNDED" : "COMPLETED",
      bookingStatus: "CANCELLED",
      ticketStatus: "CANCELLED",
      createdAt: addDays(d("2026-04-20T10:00:00.000Z"), i),
      refundState: isXfer ? null : isProcessed ? "PROCESSED" : "PENDING_APPROVAL",
      validSchedule: e1Occ1Sched,
      escrowRefund: isXfer
        ? {
            required: true,
            batchId: detId("erb:e1:occ1"),
            originalBuyer: xferW._id,
            amountMinor: subtotalCents,
            currency: "NGN",
            status: "PENDING_MANAGEMENT_TRANSFER",
            bankDetails: { ...sampleCustomerBank(3, xferX), submittedAt: d("2026-12-22T10:00:00.000Z") },
          }
        : null,
    });
  }
  await EventRefundBatch.create({
    _id: detId("erb:e1:occ1"),
    eventId: E_KYC,
    occurrence: 1,
    organiser: target._id,
    status: "PENDING_APPROVAL",
    currency: "NGN",
    totalBookings: 30,
    totalTickets: 30,
    totalRefundMinor: e1o1RefundMinor,
    transferredTicketsCount: 1,
    transferredRefundMinor: 1500000,
    transferredSettledCount: 0,
    processedCount: 15,
    needsAttentionCount: 0,
    notes: "2026 occurrence cancelled — 15 processed, 14 pending approval, 1 transferred holder (x@x.com) escrow payout.",
  });

  // occ 2 (Feb 2027 Active): 380 orders (210 PAID, 90 FREE, 50 DONATION, 18 MANUAL, 12 COMP)
  let e1o2NetMinor = 0;
  let e1o2GrossMinor = 0;
  let e1o2FeeMinor = 0;
  let e1o2SalesCount = 0;
  let e1o2RevenueMajor = 0;
  const e1o2BookingIds = [];
  for (let i = 0; i < 380; i++) {
    let tier = e1Paid;
    let saleChannel = "ONLINE";
    let paymentMethod = "CARD";
    let subtotalCents = 1500000;

    if (i < 210) {
      tier = e1Paid;
      subtotalCents = 1500000;
    } else if (i < 300) {
      tier = e1Free;
      subtotalCents = 0;
      paymentMethod = "FREE";
    } else if (i < 350) {
      tier = e1Don;
      subtotalCents = (2 + (i % 9)) * 250000;
    } else if (i < 368) {
      tier = e1Paid;
      saleChannel = "MANUAL";
      paymentMethod = i % 2 === 0 ? "CASH" : "POS";
      subtotalCents = 1500000;
    } else {
      tier = e1Paid;
      saleChannel = "COMP";
      paymentMethod = "FREE";
      subtotalCents = 0;
    }

    const isXfer = i >= 10 && i < 25; // 15 transfer requests (10 ACCEPTED, 5 PENDING)
    const xferStatus = i < 20 ? "ACCEPTED" : "PENDING";
    const buyer = i === 10 ? xferW : pickClient(260 + i);
    const holder = i === 10 ? xferY : isXfer ? pickClient(760 + i) : buyer;
    const redeemed = i < 45; // 45 early VIP check-ins
    const actor = e1Team[i % e1Team.length];
    const createdAt = spreadRecentOrderTime(i, 380, NOW);
    const order = queueTicketOrder({
      key: `e1o2_${String(i).padStart(3, "0")}`,
      ev: eventDefs[0],
      tier,
      buyer,
      holder,
      transferredFrom: isXfer ? buyer : null,
      transferStatus: xferStatus,
      occurrence: 2,
      subtotalCents,
      saleChannel,
      paymentMethod,
      ticketStatus: redeemed ? "REDEEMED" : "UNREDEEMED",
      createdAt,
      redeemedAt: redeemed ? new Date(Math.min(NOW.getTime() - 600000, createdAt.getTime() + 7200000)) : null,
      redeemedBy: actor.user,
      redeemedRole: actor.role,
      checkInMethod: i % 5 === 0 ? "MANUAL" : "QR",
      uncheckInHistory: i < 4, // 4 tickets with uncheck-in + scan-rejected audit trail
      logStaffScan: redeemed,
    });
    e1o2SalesCount += 1;
    e1o2RevenueMajor += subtotalCents / 100;
    if (!order.isFree && order.saleChannel === "ONLINE") {
      e1o2NetMinor += order.orgPayoutCents;
      e1o2GrossMinor += order.subtotalCents;
      e1o2FeeMinor += order.feeCents;
      e1o2BookingIds.push(order.bookingId);
    }
  }
  await EventPayout.create({
    event: E_KYC,
    occurrence: 2,
    organiser: target._id,
    reference: `${TAG}_EP_E1_OCC2`,
    amountMinor: e1o2NetMinor,
    grossMinor: e1o2GrossMinor,
    platformFeeMinor: e1o2FeeMinor,
    bookingCount: e1o2BookingIds.length,
    bookingIds: e1o2BookingIds,
    currency: "NGN",
    destination: bankDest,
    status: "HOLDING",
    releaseEligibleAt: d("2027-02-22T18:00:00.000Z"),
  });

  // ---- EVENT 2: Katsina Grand Cultural & Music Gala (Munasaba Verified / SPLIT) ----
  console.log("Seeding Event 2 (650 orders across occ 0 [230], occ 1 [20], occ 2 [400])...");
  const [e2Paid, e2Free, e2Don] = eventDefs[1].tiers;
  const e2Occ0Sched = { from: d("2025-06-10T15:00:00.000Z"), to: d("2025-06-10T23:00:00.000Z") };
  const e2Occ1Sched = { from: d("2026-07-12T15:00:00.000Z"), to: d("2026-07-12T23:00:00.000Z") };
  const e2Team = [
    { user: staffD, role: "STAFF" },
    { user: staffE, role: "STAFF" },
    { user: coOrgB, role: "CO_ORGANISER" },
    { user: target, role: "ORGANISER" },
  ];

  // occ 0 (Jun 2025 Completed Split): 230 orders (140 PAID, 50 FREE, 40 DONATION), 205 redeemed
  for (let i = 0; i < 230; i++) {
    const tier = i < 140 ? e2Paid : i < 190 ? e2Free : e2Don;
    const subtotalCents = tier.ticketType === "PAID" ? 2500000 : tier.ticketType === "FREE" ? 0 : (1 + (i % 6)) * 500000;
    const redeemed = i < 205;
    const actor = e2Team[i % e2Team.length];
    queueTicketOrder({
      key: `e2o0_${String(i).padStart(3, "0")}`,
      ev: eventDefs[1],
      tier,
      buyer: pickClient(400 + i),
      occurrence: 0,
      subtotalCents,
      bookingStatus: "COMPLETED",
      ticketStatus: redeemed ? "REDEEMED" : "UNREDEEMED",
      createdAt: new Date(d("2025-05-01T10:00:00.000Z").getTime() + i * 14400000),
      redeemedAt: redeemed ? new Date(d("2025-06-10T15:05:00.000Z").getTime() + i * 90000) : null,
      redeemedBy: actor.user,
      redeemedRole: actor.role,
      checkInMethod: i % 7 === 0 ? "MANUAL" : "QR",
      validSchedule: e2Occ0Sched,
      logStaffScan: redeemed && i < 60,
    });
  }

  // occ 1 (Jul 2026 Direct Manual Refund Lifecycle): all 7 pinpoint stages on i..o + 13 additional CONFIRMED_BY_BUYER
  const e2Pinpoint = [
    { suffix: "await", tier: e2Paid, amt: 2500000, stage: "AWAITING_BUYER_DETAILS", receipt: null },
    { suffix: "due", tier: e2Paid, amt: 2500000, stage: "DUE_READY", receipt: null },
    { suffix: "prep", tier: e2Paid, amt: 2500000, stage: "PREPARED", receipt: null },
    { suffix: "rcpt", tier: e2Don, amt: 1500000, stage: "READY_TO_SEND", receipt: rcptEventReady },
    { suffix: "sent", tier: e2Paid, amt: 2500000, stage: "MARKED_PAID", receipt: rcptEventSent },
    { suffix: "conf", tier: e2Don, amt: 2000000, stage: "CONFIRMED_BY_BUYER", receipt: rcptEventConfirmed },
    { suffix: "disp", tier: e2Paid, amt: 2500000, stage: "DISPUTED", receipt: rcptEventDisputed },
  ];
  for (let i = 0; i < 20; i++) {
    const isPinpoint = i < 7;
    const p = isPinpoint ? e2Pinpoint[i] : { suffix: `hist_${i - 7}`, tier: i % 2 === 0 ? e2Paid : e2Don, amt: i % 2 === 0 ? 2500000 : 1500000, stage: "CONFIRMED_BY_BUYER", receipt: rcptEventConfirmed };
    const holder = isPinpoint ? eventRefundHolders[i] : pickClient(650 + i);
    const order = queueTicketOrder({
      key: `e2_rf_${p.suffix}`,
      ev: eventDefs[1],
      tier: p.tier,
      buyer: holder,
      occurrence: 1,
      subtotalCents: p.amt,
      bookingStatus: "CANCELLED",
      ticketStatus: "CANCELLED",
      createdAt: addDays(d("2026-06-01T10:00:00.000Z"), i),
      validSchedule: e2Occ1Sched,
    });
    const settlementId = `stl_${TAG}_e2_rf_${p.suffix}`;
    const hasDetails = p.stage !== "AWAITING_BUYER_DETAILS";
    const hasSettlement = ["PREPARED", "READY_TO_SEND", "MARKED_PAID", "CONFIRMED_BY_BUYER", "DISPUTED"].includes(p.stage);
    const hasReceipt = ["READY_TO_SEND", "MARKED_PAID", "CONFIRMED_BY_BUYER", "DISPUTED"].includes(p.stage);
    const isPaid = ["MARKED_PAID", "CONFIRMED_BY_BUYER", "DISPUTED"].includes(p.stage);
    const dbStatus =
      p.stage === "AWAITING_BUYER_DETAILS"
        ? "AWAITING_BUYER_DETAILS"
        : ["DUE_READY", "PREPARED", "READY_TO_SEND"].includes(p.stage)
          ? "DUE_FROM_ORGANISER"
          : p.stage;

    eventRefundsBatch.push({
      _id: detId(`eref:e2_rf_${p.suffix}`),
      eventId: E_VER,
      bookingId: order.bookingId,
      ticketId: order.ticketId,
      originalBuyer: holder._id,
      buyer: holder._id,
      organiser: target._id,
      amountMinor: order.subtotalCents,
      currency: "NGN",
      bankDetails: hasDetails ? sampleCustomerBank(i, holder) : undefined,
      bankDetailsVersion: hasDetails ? 1 : 0,
      bankDetailsSubmittedAt: hasDetails ? d("2026-12-25T10:00:00.000Z") : undefined,
      settlement: hasSettlement ? { id: settlementId, bankDetailsVersion: 1, preparedAt: d("2026-12-26T12:00:00.000Z"), preparedBy: target._id } : undefined,
      receipt: hasReceipt ? { ...p.receipt, settlementId } : undefined,
      paidSettlementId: isPaid ? settlementId : undefined,
      organiserReference: isPaid ? `NIP-REF-${TAG}-E2-${p.suffix.toUpperCase()}` : undefined,
      markedPaidAt: isPaid ? d("2026-12-27T14:00:00.000Z") : undefined,
      confirmationDueAt: isPaid ? d("2027-01-03T14:00:00.000Z") : undefined,
      confirmedAt: p.stage === "CONFIRMED_BY_BUYER" ? d("2026-12-28T16:00:00.000Z") : undefined,
      disputeReason: p.stage === "DISPUTED" ? "Transfer alert missing from bank statement after 48 hours." : undefined,
      supportRequest: p.stage === "DISPUTED" ? { reason: "Customer requested proof verification", requestedAt: d("2026-12-29T10:00:00.000Z"), status: "OPEN" } : undefined,
      managementCase:
        p.stage === "DISPUTED"
          ? {
              status: "IN_REVIEW",
              assignedTo: staff._id,
              notes: [{ author: staff._id, body: "Verifying organiser NIP reference with Fidelity Bank trace.", createdAt: d("2026-12-30T11:00:00.000Z") }],
            }
          : { status: "OPEN", notes: [] },
      status: dbStatus,
      dueAt: p.stage === "DISPUTED" ? d("2026-12-20T12:00:00.000Z") : d("2027-01-10T12:00:00.000Z"),
      createdAt: d("2026-12-20T12:00:00.000Z"),
      updatedAt: d("2026-12-29T12:00:00.000Z"),
    });
  }

  // occ 2 (Mar 2027 Active): 400 orders (210 PAID, 85 FREE, 55 DONATION, 25 MERCHANT, 15 MANUAL POS, 10 COMP)
  let e2o2SalesCount = 0;
  let e2o2RevenueMajor = 0;
  for (let i = 0; i < 400; i++) {
    let tier = e2Paid;
    let saleChannel = "ONLINE";
    let issuedBy = target;
    let paymentMethod = "CARD";
    let subtotalCents = 2500000;

    if (i < 210) {
      tier = e2Paid;
      subtotalCents = 2500000;
    } else if (i < 295) {
      tier = e2Free;
      subtotalCents = 0;
      paymentMethod = "FREE";
    } else if (i < 350) {
      tier = e2Don;
      subtotalCents = (1 + (i % 7)) * 500000;
    } else if (i < 375) {
      tier = e2Paid;
      saleChannel = "MERCHANT";
      issuedBy = i % 2 === 0 ? merchantG : merchantH;
      paymentMethod = "CASH";
      subtotalCents = 2500000;
    } else if (i < 390) {
      tier = e2Paid;
      saleChannel = "MANUAL";
      paymentMethod = "POS";
      subtotalCents = 2500000;
    } else {
      tier = e2Paid;
      saleChannel = "COMP";
      paymentMethod = "FREE";
      subtotalCents = 0;
    }

    const isXfer = i >= 15 && i < 30; // 15 transfer requests (10 ACCEPTED, 5 PENDING)
    const xferStatus = i < 25 ? "ACCEPTED" : "PENDING";
    const buyer = i === 15 ? xferY : pickClient(620 + i);
    const holder = i === 15 ? xferZ : isXfer ? pickClient(100 + i) : buyer;
    const redeemed = i < 50; // 50 early VIP check-ins
    const actor = e2Team[i % e2Team.length];
    const createdAt = spreadRecentOrderTime(i, 400, NOW);
    queueTicketOrder({
      key: `e2o2_${String(i).padStart(3, "0")}`,
      ev: eventDefs[1],
      tier,
      buyer,
      holder,
      transferredFrom: isXfer ? buyer : null,
      transferStatus: xferStatus,
      occurrence: 2,
      subtotalCents,
      saleChannel,
      issuedBy,
      paymentMethod,
      ticketStatus: redeemed ? "REDEEMED" : "UNREDEEMED",
      createdAt,
      redeemedAt: redeemed ? new Date(Math.min(NOW.getTime() - 600000, createdAt.getTime() + 7200000)) : null,
      redeemedBy: actor.user,
      redeemedRole: actor.role,
      checkInMethod: i % 6 === 0 ? "MANUAL" : "QR",
      uncheckInHistory: i < 4, // uncheck-in + scan-rejected logs by d/e/b/target
      logStaffScan: redeemed,
    });
    e2o2SalesCount += 1;
    e2o2RevenueMajor += subtotalCents / 100;
  }

  // Update dynamic Event.performance & EventTicketType.soldQuantity + occurrenceHistory
  await Event.updateOne({ _id: E_KYC }, { $set: { "performance.ticketSales": e1o2SalesCount, "performance.revenue": e1o2RevenueMajor } });
  await Event.updateOne({ _id: E_VER }, { $set: { "performance.ticketSales": e2o2SalesCount, "performance.revenue": e2o2RevenueMajor } });

  for (const ev of eventDefs) {
    for (const t of ev.tiers) {
      const k = String(t._id);
      await EventTicketType.updateOne(
        { _id: t._id },
        {
          $set: {
            soldQuantity: tierSold[2].get(k) || 0,
            "occurrenceHistory.0.soldQuantity": tierSold[0].get(k) || 0,
            "occurrenceHistory.1.soldQuantity": tierSold[1].get(k) || 0,
          },
        },
      );
    }
  }

  // EventActivity & OrganiserExpense across both events
  for (const ev of eventDefs) {
    await EventActivity.insertMany([
      { event: ev._id, organiser: target._id, action: "EVENT_CREATED", performedBy: target._id, actorRole: "ORGANISER", actorSnapshot: actorSnap(target), summary: `Created event "${ev.title}"`, createdAt: ev.createdAt },
      { event: ev._id, organiser: target._id, action: "EVENT_PUBLISHED", performedBy: target._id, actorRole: "ORGANISER", actorSnapshot: actorSnap(target), summary: "Published Paid, Free, and Donation ticket tiers", createdAt: addDays(ev.createdAt, 1) },
      { event: ev._id, organiser: target._id, action: "TICKET_CHECKED_IN", performedBy: staffC._id, actorRole: "STAFF", actorSnapshot: actorSnap(staffC, "STAFF"), summary: "QR check-in scan verified at main gate", createdAt: d("2025-05-10T09:15:00.000Z") },
      { event: ev._id, organiser: target._id, action: "EVENT_RESCHEDULED", performedBy: coOrgA._id, actorRole: "CO_ORGANISER", actorSnapshot: actorSnap(coOrgA, "CO_ORGANISER"), summary: "Rolled event forward to Occurrence 2 (2027 edition)", createdAt: d("2026-10-20T10:00:00.000Z") },
      { event: ev._id, organiser: target._id, action: "TICKET_UNCHECKED_IN", performedBy: staffD._id, actorRole: "STAFF", actorSnapshot: actorSnap(staffD, "STAFF"), summary: "Reverted mistaken scan and re-audited gate log", createdAt: d("2026-12-30T10:15:00.000Z") },
      { event: ev._id, organiser: target._id, action: "REFUND_PAID", performedBy: target._id, actorRole: "ORGANISER", actorSnapshot: actorSnap(target), summary: `Processed refund workflow (${ev.isVerified ? "direct split w/ receipts" : "escrow batch"})`, createdAt: d("2026-12-27T14:00:00.000Z") },
    ]);
    await OrganiserExpense.create({
      organiser: target._id,
      listingType: "Event",
      listingId: ev._id,
      listingTitle: ev.title,
      title: "Sound, Stage Lighting & Security Crew",
      category: "SOUND_LIGHTING",
      amountMinor: 35000000,
      currency: "NGN",
      paymentMethod: "BANK_TRANSFER",
      vendorName: "Northern Sound & Stage Co.",
      reference: `${TAG}-EXP-${String(ev._id).slice(-6).toUpperCase()}`,
      incurredAt: d("2026-12-15T10:00:00.000Z"),
      recordedBy: target._id,
      audit: [{ action: "CREATED", actor: target._id, at: d("2026-12-15T10:00:00.000Z"), note: "Production retainer" }],
    });
  }

  // =========================================================================
  // 3. BULK FLUSH ALL COLLECTIONS IN BATCHES OF 500
  // =========================================================================
  console.log("Bulk inserting venue, event, attendance, review, transfer, refund, staff-activity & ledger batches...");
  await chunkInsert(EventCenterBooking, venueBookingsBatch, 500, true);
  await chunkInsert(VenuePayout, venuePayoutsBatch, 500, true);
  await chunkInsert(BookingAttendance, venueAttendanceBatch, 500, true);
  await chunkInsert(VenueReview, venueReviewsBatch, 500, true);
  await chunkInsert(EventCenterRefund, venueRefundsBatch, 500, true);

  await chunkInsert(EventBooking, eventBookingsBatch, 500, true);
  await chunkInsert(UserEventTicket, userTicketsBatch, 500, true);
  await chunkInsert(TicketTransferRequest, transferRequestsBatch, 500, true);
  await chunkInsert(EventRefund, eventRefundsBatch, 500, true);

  await chunkInsert(StaffActivity, staffActivityDocs, 500, true);
  await chunkInsert(FinancialLedgerEntry, ledgerDocs, 500, true);

  // =========================================================================
  // 4. POST-SEED INTEGRITY VERIFICATION
  // =========================================================================
  console.log("Running live post-seed integrity verification...");
  const [
    alphaUserCount,
    userA,
    seededVenues,
    seededEvents,
    seededTiers,
    sampleTicket,
    sampleVenueBk,
    savedReceiptRef,
    ledgerCheck,
    occ2TicketAgg,
    realGmailCount,
  ] = await Promise.all([
    User.countDocuments({ _id: { $in: clientIds } }),
    User.findOne({ email: "a@a.com" }).select("email password roles referralCode").lean(),
    EventCenter.find({ _id: { $in: venueIds } }).select("venueName basePrice.unit basePrice.amount status munasabaVerification").lean(),
    Event.find({ _id: { $in: eventIds } }).select("title occurrence status munasabaVerification").lean(),
    EventTicketType.find({ eventId: { $in: eventIds } }).select("eventId name ticketType totalQuantity soldQuantity").lean(),
    UserEventTicket.findOne({ eventId: E_VER, occurrence: 2 }).select("ticketNumber qrPayload").lean(),
    EventCenterBooking.findOne({ eventCenter: V_DAY_KYC }).select("ticketNumber qrPayload").lean(),
    EventRefund.findOne({ eventId: E_VER, status: "MARKED_PAID" }).select("+receipt.publicId").lean(),
    FinancialLedgerEntry.find({ idempotencyKey: /^OTS2Y:/ }).select("idempotencyKey lines").lean(),
    UserEventTicket.aggregate([
      { $match: { eventId: { $in: eventIds }, occurrence: 2, status: { $ne: "CANCELLED" } } },
      { $group: { _id: "$ticketTypeId", count: { $sum: 1 } } },
    ]),
    User.countDocuments({ email: /@gmail\.com$/i }),
  ]);

  const passwordOk = Boolean(userA && (await bcrypt.compare(CLIENT_PASSWORD_PLAIN, userA.password)));
  const occ2Map = new Map(occ2TicketAgg.map((r) => [String(r._id), r.count]));
  const soldMismatches = seededTiers.filter((t) => t.soldQuantity !== (occ2Map.get(String(t._id)) || 0));

  let unbalanced = 0;
  for (const l of ledgerCheck) {
    const deb = l.lines.filter((x) => x.direction === "DEBIT").reduce((s, x) => s + x.amountMinor, 0);
    const cred = l.lines.filter((x) => x.direction === "CREDIT").reduce((s, x) => s + x.amountMinor, 0);
    if (deb !== cred) unbalanced++;
  }

  const [eventRefundCounts, venueRefundCounts, eventBookingCount, userTicketCount, xferCounts, allVenueBookingIds] =
    await Promise.all([
      EventRefund.aggregate([{ $match: { eventId: { $in: eventIds } } }, { $group: { _id: "$status", count: { $sum: 1 } } }]),
      EventCenterRefund.aggregate([{ $match: { eventCenterId: { $in: venueIds } } }, { $group: { _id: "$status", count: { $sum: 1 } } }]),
      EventBooking.countDocuments({ eventId: { $in: eventIds } }),
      UserEventTicket.countDocuments({ eventId: { $in: eventIds } }),
      TicketTransferRequest.aggregate([
        { $match: { ticketId: { $in: userTicketsBatch.map((t) => t._id) } } },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),
      EventCenterBooking.find({ eventCenter: { $in: venueIds } }).select("_id").lean().then((rows) => rows.map((r) => r._id)),
    ]);

  const signedReceiptUrl = getSignedReceiptUrl(savedReceiptRef?.receipt);

  const summary = {
    elapsedSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
    users: {
      alphabeticSeeded: alphaUserCount,
      realGmailPreserved: realGmailCount,
      bcryptCheckUserA: passwordOk,
    },
    venues: seededVenues.map((v) => ({
      id: String(v._id),
      name: v.venueName,
      unit: v.basePrice.unit,
      price: v.basePrice.amount,
      verified: isListingMunasabaVerified(v, "venue"),
    })),
    events: seededEvents.map((e) => ({
      id: String(e._id),
      title: e.title,
      occurrence: e.occurrence,
      verified: isListingMunasabaVerified(e, "event"),
      tiers: seededTiers
        .filter((t) => String(t.eventId) === String(e._id))
        .map((t) => `${t.ticketType}: ${t.soldQuantity}/${t.totalQuantity}`),
    })),
    soldQuantityMismatches: soldMismatches.length,
    qrVerification: {
      eventTicketValid: verifyQRPayload(sampleTicket.qrPayload).valid,
      venueTicketValid: verifyQRPayload(sampleVenueBk.qrPayload).valid,
    },
    signedReceiptUrlGenerated: Boolean(signedReceiptUrl && signedReceiptUrl.startsWith("https://")),
    ledgerEntriesCount: ledgerCheck.length,
    unbalancedLedgerEntries: unbalanced,
    eventRefundStatuses: eventRefundCounts,
    venueRefundStatuses: venueRefundCounts,
    transferRequestStatuses: xferCounts,
    counts: {
      eventBookings: eventBookingCount,
      userEventTickets: userTicketCount,
      eventPayouts: await EventPayout.countDocuments({ event: { $in: eventIds } }),
      eventRefundBatches: await EventRefundBatch.countDocuments({ eventId: { $in: eventIds } }),
      venueBookings: allVenueBookingIds.length,
      venuePayouts: await VenuePayout.countDocuments({ booking: { $in: allVenueBookingIds } }),
      bookingOperations: await BookingOperations.countDocuments({ eventCenter: { $in: venueIds } }),
      bookingAttendance: await BookingAttendance.countDocuments({ eventCenter: { $in: venueIds } }),
      venueReviews: await VenueReview.countDocuments({ venue: { $in: venueIds } }),
      coOrganiserInvitations: await CoOrganiserInvitation.countDocuments({ coOrganiser: { $in: clientIds } }),
      staffInvitations: await StaffInvitation.countDocuments({ staff: { $in: clientIds } }),
      staffActivities: await StaffActivity.countDocuments({ listingId: { $in: [...venueIds, ...eventIds] } }),
      venueActivities: await VenueActivity.countDocuments({ eventCenter: { $in: venueIds } }),
      eventActivities: await EventActivity.countDocuments({ event: { $in: eventIds } }),
      organiserExpenses: await OrganiserExpense.countDocuments({ listingId: { $in: [...venueIds, ...eventIds] } }),
    },
  };

  console.log("\n=== POST-SEED VERIFICATION SUMMARY ===");
  console.log(JSON.stringify(summary, null, 2));

  if (alphaUserCount < 1050) throw new Error(`Expected 1050 alphabetic users, got ${alphaUserCount}`);
  if (!passwordOk) throw new Error("bcrypt password verification failed for a@a.com!");
  if (soldMismatches.length > 0) throw new Error(`Found ${soldMismatches.length} soldQuantity mismatches!`);
  if (unbalanced > 0) throw new Error(`Found ${unbalanced} unbalanced ledger entries!`);
  if (!summary.qrVerification.eventTicketValid || !summary.qrVerification.venueTicketValid) {
    throw new Error("HMAC QR payload verification failed!");
  }
  if (!summary.signedReceiptUrlGenerated) throw new Error("Signed Cloudinary receipt URL generation failed!");

  await mongoose.disconnect();
  console.log("\nSUCCESS: 1,050 alphabetic users & scaled 2-year lifecycle OTS dataset is live and verified.");
}

main().catch(async (err) => {
  console.error("SEED FAILED:", err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
