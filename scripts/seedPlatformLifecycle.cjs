/**
 * Development-only 3-year complete platform lifecycle seed script.
 *
 * Usage (from server/):
 *   node scripts/seedPlatformLifecycle.cjs            # Dry-run: build, validate, check collisions, print counts
 *   node scripts/seedPlatformLifecycle.cjs --apply    # Insert all records (idempotent via receipt)
 *   node scripts/seedPlatformLifecycle.cjs --verify   # Read-only verification against database
 *   node scripts/seedPlatformLifecycle.cjs --clean    # Delete ONLY documents created by this seed
 *
 * Safety:
 *   - Requires explicit NODE_ENV in ["development", "dev", "test"].
 *   - Never modifies or deletes pre-existing users, staff, listings, or geography records.
 *   - Disables all notification channels on seeded users and avoids QUEUED/READY job states
 *     so background workers never call external payment/email/push/Cloudinary APIs.
 *   - Does NOT insert into EventMedia so cleanup jobs never touch Cloudinary.
 */

require("dotenv").config({ path: require("node:path").resolve(__dirname, "../.env") });

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const bcrypt = require("bcrypt");
const mongoose = require("mongoose");

mongoose.set("autoIndex", false);
mongoose.set("autoCreate", false);

// Models
const User = require("../models/client/user.schema");
const Staff = require("../models/management/staff.schema");
const GeographicLocation = require("../models/management/geographicLocation.schema");
const IdentityVerification = require("../models/client/identityVerification.schema");
const Event = require("../models/client/event.schema");
const EventCenter = require("../models/client/eventCenter.schema");
const EventTicketType = require("../models/client/eventTicketType.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const UserEventTicket = require("../models/client/userEventTicket.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const EventPayout = require("../models/client/eventPayout.schema");
const VenuePayout = require("../models/client/venuePayout.schema");
const EventRefund = require("../models/client/eventRefund.schema");
const EventCenterRefund = require("../models/client/eventCenterRefund.schema");
const TicketVoidReview = require("../models/client/ticketVoidReview.schema");
const TicketTransferRequest = require("../models/client/ticketTransferRequest.schema");
const OrganiserExpense = require("../models/client/organiserExpense.schema");
const ReferralEarning = require("../models/client/referralEarning.schema");
const ReferralPayout = require("../models/client/referralPayout.schema");
const ListingReport = require("../models/client/listingReport.schema");
const VenueReview = require("../models/client/venueReview.schema");
const StaffInvitation = require("../models/client/staffInvitation.schema");
const CoOrganiserInvitation = require("../models/client/coOrganiserInvitation.schema");
const AdminBroadcast = require("../models/management/broadcast.schema");
const AdminAuditLog = require("../models/management/adminAuditLog.schema");
const EventActivity = require("../models/client/eventActivity.schema");
const VenueActivity = require("../models/client/venueActivity.schema");
const BookingHistory = require("../models/client/bookingHistory.schema");
const StaffActivity = require("../models/client/staffActivity.schema");
const Conversation = require("../models/client/conversation.schema");
const Message = require("../models/client/message.schema");
const Notification = require("../models/client/notification.schema");

const { generateQRPayload, verifyQRPayload } = require("../utils/qr");
const { codeForUser } = require("../utils/referralCode");
const {
  NOTIFICATION_TYPES,
  NOTIFICATION_CATEGORIES,
} = require("../constants/notificationTypes");

const NAMESPACE = "platform-lifecycle-v1";
const SEED_PASSWORD = "SeedPass123!";
const DAY = 86_400_000;
const HOUR = 3_600_000;
const BATCH_SIZE = 1000;

const FLAGS = new Set(process.argv.slice(2));
const MODE = FLAGS.has("--clean")
  ? "clean"
  : FLAGS.has("--verify")
    ? "verify"
    : FLAGS.has("--refresh-images")
      ? "refresh-images"
      : FLAGS.has("--apply")
        ? "apply"
        : "dry-run";

/* ===================== DETERMINISTIC PRNG & IDS ===================== */

function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rng = createRng(20261224);
const randInt = (min, max) => min + Math.floor(rng() * (max - min + 1));
const pick = (arr) => arr[Math.floor(rng() * arr.length)];
const chance = (p) => rng() < p;
const shuffle = (arr) => {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
};

const oidCache = new Map();
function oid(key) {
  if (oidCache.has(key)) return oidCache.get(key);
  const hex = crypto
    .createHash("sha256")
    .update(`${NAMESPACE}:${key}`)
    .digest("hex")
    .slice(0, 24);
  const id = new mongoose.Types.ObjectId(hex);
  oidCache.set(key, id);
  return id;
}

function refCode(prefix, key) {
  const hex = crypto
    .createHash("sha256")
    .update(`${NAMESPACE}:ref:${key}`)
    .digest("hex")
    .slice(0, 16)
    .toUpperCase();
  return `${prefix}-${hex.slice(0, 8)}-${hex.slice(8)}`;
}

// Growth curve: smaller values closer to 0 (now), skewed so Year 1 ~17%, Year 2 ~33%, Year 3 ~50%
function pastDate(nowMs, minDaysAgo, maxDaysAgo, growthPower = 0.62) {
  const daysAgo =
    minDaysAgo + (maxDaysAgo - minDaysAgo) * Math.pow(rng(), 1 / growthPower);
  return new Date(nowMs - Math.round(daysAgo * DAY));
}

function dayStartUtc(ms) {
  const d = new Date(ms);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

function addDays(date, days) {
  return new Date(date.getTime() + days * DAY);
}

function clamp(str, max) {
  const s = String(str || "");
  return s.length <= max ? s : s.slice(0, max - 1).trim();
}

/* ===================== REALISTIC NIGERIAN DATA POOLS ===================== */

const FIRST_NAMES = [
  "Adebayo", "Chidinma", "Ibrahim", "Ngozi", "Yusuf", "Folake", "Emeka", "Aisha",
  "Tunde", "Zainab", "Oluwaseun", "Halima", "Chukwudi", "Bimbo", "Sani", "Amaka",
  "Kelechi", "Rukayat", "Segun", "Fatima", "Damilola", "Nkechi", "Usman", "Titilayo",
  "Uche", "Maryam", "Femi", "Hadiza", "Obinna", "Funmi", "Bello", "Chioma",
  "Jide", "Sadiya", "Nonso", "Kemi", "Kabiru", "Adaeze", "Lekan", "Amina",
  "Chinedu", "Ronke", "Musa", "Ifeoma", "Bola", "Hauwa", "Ikenna", "Yemi",
  "Garba", "Ebere", "Wale", "Salma", "Nnamdi", "Bukola", "Aliyu", "Uju",
  "Gbolahan", "Bilkisu", "Tochukwu", "Peju", "Tijani", "Chinyere", "Deji", "Nafisa",
];

const SURNAMES = [
  "Okafor", "Adeyemi", "Bello", "Eze", "Abubakar", "Ogunleye", "Nwosu", "Mohammed",
  "Balogun", "Okonkwo", "Suleiman", "Ajayi", "Udeh", "Danjuma", "Olatunji", "Chukwu",
  "Garba", "Akinola", "Onyeka", "Abdullahi", "Lawal", "Ibe", "Shehu", "Fasanya",
  "Nwachukwu", "Sani", "Adebisi", "Onwuka", "Musa", "Afolabi", "Okorie", "Adamu",
  "Ogundimu", "Kalu", "Yusuf", "Bamidele", "Anyanwu", "Haruna", "Oladele", "Ndukwe",
  "Isah", "Ojo", "Ibeh", "Tukur", "Adesanya", "Okocha", "Rabi", "Fashola",
  "Ezeh", "Bature", "Owolabi", "Madu", "Yakubu", "Adegoke", "Agu", "Nura",
];

const BANKS = [
  { bankName: "Guaranty Trust Bank", bankCode: "058" },
  { bankName: "Access Bank", bankCode: "044" },
  { bankName: "Zenith Bank", bankCode: "057" },
  { bankName: "First Bank of Nigeria", bankCode: "011" },
  { bankName: "United Bank for Africa", bankCode: "033" },
  { bankName: "Fidelity Bank", bankCode: "070" },
  { bankName: "Stanbic IBTC Bank", bankCode: "221" },
  { bankName: "Kuda Microfinance Bank", bankCode: "50211" },
  { bankName: "OPay", bankCode: "999992" },
];

const BUSINESS_PREFIXES = [
  "Lagos", "Naija", "Royal", "Crown", "Prime", "Metro", "Heritage", "Savannah",
  "Emerald", "Golden", "Unity", "Capital", "Horizon", "Prestige", "Pearl", "Starlight",
  "Kano", "Abuja", "Delta", "Atlantic", "Crest", "Oasis", "Pinnacle", "Vanguard",
];

const BUSINESS_SUFFIXES = [
  "Tickets Hub", "Events Outlet", "Box Office", "Bookings Ltd", "Concierge",
  "Entertainment", "Experience Desk", "Pass Center", "Event Point", "Media & Sales",
];

const CITY_METADATA = [
  { code: "NG-LA-LOS", city: "Lagos", state: "Lagos", area: "Victoria Island", street: "Adeola Odeku Street", postcode: "101241", lat: 6.4281, lng: 3.4219, weight: 16 },
  { code: "NG-LA-IKJ", city: "Ikeja", state: "Lagos", area: "Ikeja GRA", street: "Oba Akran Avenue", postcode: "100271", lat: 6.5965, lng: 3.3421, weight: 10 },
  { code: "NG-FC-ABJ", city: "Abuja", state: "FCT", area: "Wuse II", street: "Aminu Kano Crescent", postcode: "900288", lat: 9.0765, lng: 7.3986, weight: 14 },
  { code: "NG-KN-KAN", city: "Kano", state: "Kano", area: "Nassarawa GRA", street: "Murtala Mohammed Way", postcode: "700213", lat: 12.0022, lng: 8.5920, weight: 8 },
  { code: "NG-RI-PHC", city: "Port Harcourt", state: "Rivers", area: "GRA Phase 2", street: "Aba Road", postcode: "500272", lat: 4.8156, lng: 7.0498, weight: 8 },
  { code: "NG-OY-IBD", city: "Ibadan", state: "Oyo", area: "Bodija", street: "Awolowo Avenue", postcode: "200212", lat: 7.3775, lng: 3.9470, weight: 6 },
  { code: "NG-KD-KAD", city: "Kaduna", state: "Kaduna", area: "Barnawa", street: "Ahmadu Bello Way", postcode: "800283", lat: 10.5105, lng: 7.4165, weight: 5 },
  { code: "NG-KT-KAT", city: "Katsina", state: "Katsina", area: "Katsina GRA", street: "Ibrahim Shehu Shema Way", postcode: "820101", lat: 13.0059, lng: 7.6000, weight: 4 },
  { code: "NG-EN-ENU", city: "Enugu", state: "Enugu", area: "Independence Layout", street: "Okpara Avenue", postcode: "400271", lat: 6.4584, lng: 7.5464, weight: 5 },
  { code: "NG-ED-BNN", city: "Benin City", state: "Edo", area: "GRA", street: "Sapele Road", postcode: "300251", lat: 6.3350, lng: 5.6037, weight: 4 },
  { code: "NG-AK-UYO", city: "Uyo", state: "Akwa Ibom", area: "Ewet Housing", street: "Ibom Plaza Road", postcode: "520102", lat: 5.0377, lng: 7.9128, weight: 3 },
  { code: "NG-CR-CAL", city: "Calabar", state: "Cross River", area: "State Housing", street: "Murtala Mohammed Hwy", postcode: "540222", lat: 4.9757, lng: 8.3417, weight: 3 },
  { code: "NG-PL-JOS", city: "Jos", state: "Plateau", area: "Rayfield", street: "Yakubu Gowon Way", postcode: "930261", lat: 9.8965, lng: 8.8583, weight: 3 },
  { code: "NG-KW-ILO", city: "Ilorin", state: "Kwara", area: "GRA", street: "Ahmadu Bello Avenue", postcode: "240222", lat: 8.4966, lng: 4.5421, weight: 2 },
  { code: "NG-OG-ABK", city: "Abeokuta", state: "Ogun", area: "Ibara", street: "Kuto Road", postcode: "110221", lat: 7.1475, lng: 3.3619, weight: 2 },
  { code: "NG-DE-WAR", city: "Warri", state: "Delta", area: "Effurun", street: "Airport Road", postcode: "332213", lat: 5.5544, lng: 5.7932, weight: 2 },
  { code: "NG-IM-OWE", city: "Owerri", state: "Imo", area: "New Owerri", street: "Wetheral Road", postcode: "460281", lat: 5.4836, lng: 7.0333, weight: 2 },
  { code: "NG-DE-ASA", city: "Asaba", state: "Delta", area: "Nnebisi", street: "Nnebisi Road", postcode: "320242", lat: 6.2059, lng: 6.6959, weight: 1 },
  { code: "NG-KD-ZAR", city: "Zaria", state: "Kaduna", area: "Samaru", street: "Samaru Road", postcode: "810211", lat: 11.1113, lng: 7.7227, weight: 1 },
  { code: "NG-AD-YOL", city: "Yola", state: "Adamawa", area: "Jimeta", street: "Galadima Aminu Way", postcode: "640211", lat: 9.2035, lng: 12.4954, weight: 1 },
];

const EVENT_TYPES = Object.keys(Event.eventLabels);
const VENUE_TYPES = [
  "CONVENTION_CENTER", "CONFERENCE_HALL", "BANQUET_HALL", "HOTEL_VENUE",
  "THEATER_AUDITORIUM", "STADIUM_ARENA", "OUTDOOR_VENUE", "COMMUNITY_CENTER",
  "ART_GALLERY_MUSEUM", "CLUB_LOUNGE", "RELIGIOUS_VENUE", "MULTIPURPOSE_SPACE",
];
const EVENT_AMENITIES = [
  "FOOD_STALLS", "BAR_DRINKS", "PARKING", "RESTROOMS", "FIRST_AID", "VIP_AREA",
  "SEATING", "MERCHANDISE", "WIFI", "ACCESSIBILITY", "PHOTOBOOTH", "CHARGING_STATIONS",
];
const SAFETY_OPTIONS = [
  "FIRE_EXTINGUISHER", "EMERGENCY_EXIT", "CCTV", "FIRST_AID_KIT",
  "SMOKE_DETECTOR", "AED", "SECURITY_STATION", "EMERGENCY_LIGHTING",
];
const SAFETY_CONSIDERATIONS = [
  "FIRE_SAFETY_COMPLIANCE", "EMERGENCY_PLAN", "CROWD_MANAGEMENT", "MEDICAL_SUPPORT",
  "STRUCTURAL_INTEGRITY", "ACCESSIBILITY_SAFETY", "INCIDENT_REPORTING",
];
const VENUE_RULES = [
  "NO_SMOKING", "NO_ALCOHOL", "NO_LOUD_MUSIC", "NO_OUTSIDE_FOOD", "NO_PETS",
  "CHILD_FRIENDLY", "SECURITY_REQUIRED", "TIME_RESTRICTION", "CATERING_IN_HOUSE",
  "CATERING_OUTSIDE_ALLOWED", "NO_GLITTER_CONFETTI", "ALCOHOL_LICENSE_REQUIRED",
];
const EXPENSE_CATEGORIES = OrganiserExpense.EXPENSE_CATEGORIES;

const EVENT_TITLE_TEMPLATES = {
  MUSIC_CONCERTS: ["Afrobeats Live Night", "Soundwave Concert", "Midnight Rhythm Fest", "Acoustic Soul Live", "Detty December Jam"],
  FESTIVALS_FAIRS: ["Cultural Heritage Fair", "Summer Street Fest", "Artisan Market Fair", "Unity Carnival", "Harvest Food Fest"],
  PARTIES_NIGHTLIFE: ["Rooftop Sunset Party", "Neon Lounge Night", "VIP Yacht Social", "Friday Groove Session", "After Hours Club"],
  FOOD_DRINK: ["Suya & Grill Tasting", "Jollof Wars Showcase", "Wine & Jazz Evening", "Street Food Popup", "Chef Table Tasting"],
  ARTS_CULTURE: ["Modern Art Expo", "Sculpture & Clay Show", "Heritage Gallery Night", "Creative Minds Expo", "Contemporary Craft"],
  THEATER_PERFORMING_ARTS: ["Stage Drama Premiere", "Spoken Word Gala", "Evening At Theater", "Dance Ensemble Show", "Classic Play Live"],
  COMEDY_ENTERTAINMENT: ["Laugh Out Loud Live", "Standup Comedy Night", "Comedy Kings Tour", "Open Mic Specials", "Weekend Laughs"],
  FILM_MEDIA: ["Indie Film Premiere", "Short Film Showcase", "Cinema Under Stars", "Media Creators Meet", "Documentary Night"],
  SPORTS_FITNESS: ["City 10K Marathon", "5-Aside Cup Finals", "Morning Boot Camp", "Cycling Tour Day", "BoxFit Challenge"],
  OUTDOOR_ADVENTURE: ["Hilltop Sunrise Hike", "Weekend Camp Retreat", "Lagoon Kayak Day", "Nature Trail Walk", "Eco Picnic Escape"],
  HEALTH_WELLNESS: ["Wellness Reset Summit", "Nutrition Talk Live", "Mental Health Forum", "Holistic Care Expo", "Healthy Living Day"],
  YOGA_MEDITATION: ["Sunrise Flow Yoga", "Breathwork Retreat", "Mindful Evening", "Pilates & Stretch", "Calm Sunday Yoga"],
  EDUCATION_LEARNING: ["Digital Skills Bootcamp", "Exam Prep Seminar", "Public Speaking Lab", "Language Exchange", "Coding 101 Day"],
  WORKSHOPS_TRAINING: ["Product Design Lab", "Photography Workshop", "Leathercraft Studio", "Makeup Artistry Lab", "Data Analytics Class"],
  CONFERENCES_SEMINARS: ["Annual Leaders Summit", "Future of Work Conf", "Builders Forum", "Trade & Policy Conf", "Industry Outlook"],
  BUSINESS_NETWORKING: ["Founders Mixer Night", "Executive Breakfast", "SME Growth Meetup", "Investors Roundtable", "Trade Partners Gala"],
  TECHNOLOGY_INNOVATION: ["DevFest Meetup", "AI Builders Summit", "Cloud Native Day", "Fintech Demo Night", "CyberSec Forum"],
  STARTUPS_ENTREPRENEURSHIP: ["Pitch Night Live", "Seed Founders Summit", "Startup Clinic", "Demo Day Showcase", "ScaleUp Forum"],
  CAREER_JOBS: ["Graduates Career Fair", "Tech Talent Expo", "CV & Mock Interview", "Women in Work Fair", "Hiring Open Day"],
  COMMUNITY_LOCAL: ["Townhall Meetup", "Clean City Drive", "Neighborhood Picnic", "Youth Forum Day", "Local Makers Meet"],
  FAMILY_KIDS: ["Kids Funfair Day", "Family Game Fest", "Puppet Theater Show", "Junior STEM Camp", "Weekend Picnic"],
  RELIGION_SPIRITUALITY: ["Interfaith Peace Talk", "Worship Night Live", "Charity Prayer Gala", "Youth Retreat Day", "Community Fellowship"],
  CHARITY_FUNDRAISING: ["Hope Charity Gala", "Books For Kids Drive", "Benefit Concert", "Medical Aid Fundraiser", "Clean Water Dinner"],
  GOVERNMENT_POLITICS: ["Civic Policy Forum", "Youth Governance Day", "Public Sector Summit", "Budget Townhall", "Election Watch Talk"],
  FASHION_BEAUTY: ["Runway Showcase", "Bridal Couture Expo", "Skincare Masterclass", "Streetwear Popup", "Beauty Week Live"],
  SCIENCE_ENGINEERING: ["Robotics Showcase", "Clean Energy Forum", "Aero & Civil Expo", "Engineering Symposium", "Space Talk Night"],
  LITERATURE_BOOKS: ["Book Club Festival", "Author Reading Night", "Poetry Slam Live", "Writers Workshop", "Publishing Forum"],
  GAMING_ESPORTS: ["FIFA Cup Finals", "Console Arena Night", "Mobile Legends Open", "Retro Gaming Fest", "Esports Showdown"],
  HOBBIES_CRAFTS: ["Pottery & Sip Evening", "Crochet Circle Meet", "Chess Open Blitz", "Board Game Night", "Vinyl Swap Social"],
  HOLIDAYS_SEASONAL: ["New Year Gala Night", "Eid Family Carnival", "Valentine Dinner", "Easter Brunch Fest", "Festive Lights Night"],
};

const VENUE_NAME_PREFIXES = [
  "Grand", "Royal", "Imperial", "Emerald", "Sapphire", "Golden", "Crystal", "Metro",
  "Harbour", "Civic", "Heritage", "Horizon", "Summit", "Crestview", "Oasis", "Pinnacle",
  "Majestic", "Sterling", "Pearl", "Velvet", "Marquee", "Landmark", "Pavilion", "Regency",
];

const VENUE_NAME_SUFFIXES = {
  CONVENTION_CENTER: ["Convention Center", "Expo Complex"],
  CONFERENCE_HALL: ["Conference Hall", "Executive Center"],
  BANQUET_HALL: ["Banquet Hall", "Ballroom"],
  HOTEL_VENUE: ["Hotel Grand Hall", "Suites Event Space"],
  THEATER_AUDITORIUM: ["Auditorium", "Performing Arts Hall"],
  STADIUM_ARENA: ["Arena", "Sports Complex"],
  OUTDOOR_VENUE: ["Garden Grounds", "Open Air Lawn"],
  COMMUNITY_CENTER: ["Community Hub", "Civic Hall"],
  ART_GALLERY_MUSEUM: ["Art Gallery Space", "Cultural Loft"],
  CLUB_LOUNGE: ["Sky Lounge", "VIP Club Hall"],
  RELIGIOUS_VENUE: ["Fellowship Hall", "Unity Pavilion"],
  MULTIPURPOSE_SPACE: ["Event Center", "Multipurpose Hall"],
};

const REPORT_REASONS = [
  { reasonCode: "SCAM", reasonLabel: "Suspected scam or fraud", category: "FRAUD_FAKE_LISTING", severity: "CRITICAL" },
  { reasonCode: "SAFETY_HAZARD", reasonLabel: "Unsafe venue or crowd hazard", category: "SAFETY_HAZARD", severity: "CRITICAL" },
  { reasonCode: "FAKE_LISTING", reasonLabel: "Fake or duplicated listing", category: "FRAUD_FAKE_LISTING", severity: "HIGH" },
  { reasonCode: "OFFENSIVE", reasonLabel: "Offensive or harmful content", category: "HARASSMENT_MISCONDUCT", severity: "HIGH" },
  { reasonCode: "INACCURATE", reasonLabel: "It's inaccurate or incorrect", category: "INACCURATE_LISTING", severity: "MEDIUM" },
  { reasonCode: "INACCURATE", reasonLabel: "Wrong venue address or pricing", category: "INACCURATE_LISTING", severity: "LOW" },
  { reasonCode: "OTHER", reasonLabel: "No-show or unresolved dispute", category: "NO_SHOW", severity: "MEDIUM" },
  { reasonCode: "OTHER", reasonLabel: "Property damage complaint", category: "PROPERTY_DAMAGE", severity: "HIGH" },
  { reasonCode: "OTHER", reasonLabel: "Other policy concern", category: "OTHER", severity: "LOW" },
];

const EVENT_TYPE_IMAGES = {
  MUSIC_CONCERTS: [
    "https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1470225620780-dba8ba36b745?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1540039155733-5bb30b53aa14?auto=format&fit=crop&w=1200&q=80",
  ],
  FESTIVALS_FAIRS: [
    "https://images.unsplash.com/photo-1533174072545-7a4b6ad7a6c3?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1516450360452-9312f5e86fc7?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1492684223066-81342ee5ff30?auto=format&fit=crop&w=1200&q=80",
  ],
  PARTIES_NIGHTLIFE: [
    "https://images.unsplash.com/photo-1566737236500-c8ac43014a67?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1516450360452-9312f5e86fc7?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1492684223066-81342ee5ff30?auto=format&fit=crop&w=1200&q=80",
  ],
  FOOD_DRINK: [
    "https://images.unsplash.com/photo-1555396273-367ea4eb4db5?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1504674900247-0877df9cc836?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1510812431401-41d2bd2722f3?auto=format&fit=crop&w=1200&q=80",
  ],
  ARTS_CULTURE: [
    "https://images.unsplash.com/photo-1460661419201-fd4cecdf8a8b?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1513364776144-60967b0f800f?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1536924940846-227afb31e2a5?auto=format&fit=crop&w=1200&q=80",
  ],
  THEATER_PERFORMING_ARTS: [
    "https://images.unsplash.com/photo-1507676184212-d03ab07a01bf?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1469488865564-c2de10f69f96?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1503095396549-807759245b35?auto=format&fit=crop&w=1200&q=80",
  ],
  COMEDY_ENTERTAINMENT: [
    "https://images.unsplash.com/photo-1514539079130-25950c84af65?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1527224857830-43a7acc85260?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1453090927415-5f45085b65c0?auto=format&fit=crop&w=1200&q=80",
  ],
  FILM_MEDIA: [
    "https://images.unsplash.com/photo-1485846234645-a62644f84728?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1536440136628-849c177e76a1?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1574375927938-d5a98e8ffe85?auto=format&fit=crop&w=1200&q=80",
  ],
  SPORTS_FITNESS: [
    "https://images.unsplash.com/photo-1517649763962-0c623066013b?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1461896836934-ffe607ba8211?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1526506118085-60ce8714f8c5?auto=format&fit=crop&w=1200&q=80",
  ],
  OUTDOOR_ADVENTURE: [
    "https://images.unsplash.com/photo-1506744038136-46273834b3fb?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1464822759023-fed622ff2c3b?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1454496522488-7a8e488e8606?auto=format&fit=crop&w=1200&q=80",
  ],
  HEALTH_WELLNESS: [
    "https://images.unsplash.com/photo-1506126613408-eca07ce68773?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1544367567-0f2fcb009e0b?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1571019613454-1cb2f99b2d8b?auto=format&fit=crop&w=1200&q=80",
  ],
  YOGA_MEDITATION: [
    "https://images.unsplash.com/photo-1545205597-3d9d02c29597?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1518611012118-696072aa579a?auto=format&fit=crop&w=1200&q=80",
    "https://images.pexels.com/photos/3822454/pexels-photo-3822454.jpeg?auto=compress&cs=tinysrgb&w=1200",
  ],
  EDUCATION_LEARNING: [
    "https://images.unsplash.com/photo-1523240795612-9a054b0db644?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1524178232363-1fb2b075b655?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1562774053-701939374585?auto=format&fit=crop&w=1200&q=80",
  ],
  WORKSHOPS_TRAINING: [
    "https://images.unsplash.com/photo-1531482615713-2afd69097998?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1552664730-d307ca884978?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1763630730215-d97346f23065?auto=format&fit=crop&w=1200&q=80",
  ],
  CONFERENCES_SEMINARS: [
    "https://images.unsplash.com/photo-1540575467063-178a50c2df87?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1515187029135-18ee286d815b?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1475721027785-f74eccf877e2?auto=format&fit=crop&w=1200&q=80",
  ],
  BUSINESS_NETWORKING: [
    "https://images.unsplash.com/photo-1511578314322-379afb476865?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1528605248644-14dd04022da1?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1556761175-5973dc0f32e7?auto=format&fit=crop&w=1200&q=80",
  ],
  TECHNOLOGY_INNOVATION: [
    "https://images.unsplash.com/photo-1505373877841-8d25f7d46678?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1591115765373-5207764f72e7?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1519389950473-47ba0277781c?auto=format&fit=crop&w=1200&q=80",
  ],
  STARTUPS_ENTREPRENEURSHIP: [
    "https://images.unsplash.com/photo-1559136555-9303baea8ebd?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1522071820081-009f0129c71c?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1531403009284-440f080d1e12?auto=format&fit=crop&w=1200&q=80",
  ],
  CAREER_JOBS: [
    "https://images.unsplash.com/photo-1521737604893-d14cc237f11d?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1560439514-4e9645039924?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1573496359142-b8d87734a5a2?auto=format&fit=crop&w=1200&q=80",
  ],
  COMMUNITY_LOCAL: [
    "https://images.unsplash.com/photo-1533900298318-6b8da08a523e?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1529156069898-49953e39b3ac?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1511632765486-a01980e01a18?auto=format&fit=crop&w=1200&q=80",
  ],
  FAMILY_KIDS: [
    "https://images.unsplash.com/photo-1511895426328-dc8714191300?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1488521787991-ed7bbaae773c?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1513151233558-d860c5398176?auto=format&fit=crop&w=1200&q=80",
  ],
  RELIGION_SPIRITUALITY: [
    "https://images.unsplash.com/photo-1438032005730-c779502df39b?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1516450137517-162bfbeb8dba?auto=format&fit=crop&w=1200&q=80",
  ],
  CHARITY_FUNDRAISING: [
    "https://images.unsplash.com/photo-1593113598332-cd288d649433?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1519671482749-fd09be7ccebf?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1511795409834-ef04bbd61622?auto=format&fit=crop&w=1200&q=80",
  ],
  GOVERNMENT_POLITICS: [
    "https://images.unsplash.com/photo-1555848962-6e79363ec58f?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1541872703-74c5e44368f9?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1529107386315-e1a2ed48a620?auto=format&fit=crop&w=1200&q=80",
  ],
  FASHION_BEAUTY: [
    "https://images.unsplash.com/photo-1490481651871-ab68de25d43d?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1509631179647-0177331693ae?auto=format&fit=crop&w=1200&q=80",
    "https://images.pexels.com/photos/1655841/pexels-photo-1655841.jpeg?auto=compress&cs=tinysrgb&w=1200",
  ],
  SCIENCE_ENGINEERING: [
    "https://images.unsplash.com/photo-1485827404703-89b55fcc595e?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1507668077129-56e32842fceb?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1532187863486-abf9dbad1b69?auto=format&fit=crop&w=1200&q=80",
  ],
  LITERATURE_BOOKS: [
    "https://images.unsplash.com/photo-1495640388908-05fa85288e61?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1521587760476-6c12a4b040da?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1481627834876-b7833e8f5570?auto=format&fit=crop&w=1200&q=80",
  ],
  GAMING_ESPORTS: [
    "https://images.unsplash.com/photo-1511512578047-dfb367046420?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1538481199705-c710c4e965fc?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1558008258-7ff8888b42b0?auto=format&fit=crop&w=1200&q=80",
  ],
  HOBBIES_CRAFTS: [
    "https://images.unsplash.com/photo-1565193566173-7a0ee3dbe261?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1557644978-f61037cfbe49?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1795188822398-38f832a20d97?auto=format&fit=crop&w=1200&q=80",
  ],
  HOLIDAYS_SEASONAL: [
    "https://images.unsplash.com/photo-1531306728370-e2ebd9d7bb99?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1533230408708-8f9f91d1235a?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1731834383696-d1c76f907a96?auto=format&fit=crop&w=1200&q=80",
  ],
};

const VENUE_TYPE_IMAGES = {
  CONVENTION_CENTER: [
    "https://images.unsplash.com/photo-1540575467063-178a50c2df87?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1582192730841-2a682d7375f9?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1511578314322-379afb476865?auto=format&fit=crop&w=1200&q=80",
  ],
  CONFERENCE_HALL: [
    "https://images.unsplash.com/photo-1475721027785-f74eccf877e2?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1505373877841-8d25f7d46678?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1517457373958-b7bdd4587205?auto=format&fit=crop&w=1200&q=80",
  ],
  BANQUET_HALL: [
    "https://images.unsplash.com/photo-1519167758481-83f550bb49b3?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1511795409834-ef04bbd61622?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1465495976277-4387d4b0b4c6?auto=format&fit=crop&w=1200&q=80",
  ],
  HOTEL_VENUE: [
    "https://images.unsplash.com/photo-1541971875076-8f970d573be6?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1566073771259-6a8506099945?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1551836022-d5d88e9218df?auto=format&fit=crop&w=1200&q=80",
  ],
  THEATER_AUDITORIUM: [
    "https://images.unsplash.com/photo-1503095396549-807759245b35?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1507676184212-d03ab07a01bf?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1478147427282-58a87a120781?auto=format&fit=crop&w=1200&q=80",
  ],
  STADIUM_ARENA: [
    "https://images.unsplash.com/photo-1540747913346-19e32dc3e97e?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1522778119026-d647f0596c20?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1505164109795-5d452bb8d897?auto=format&fit=crop&w=1200&q=80",
  ],
  OUTDOOR_VENUE: [
    "https://images.unsplash.com/photo-1519741497674-611481863552?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1464366400600-7168b8af9bc3?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1505236858219-8359eb29e329?auto=format&fit=crop&w=1200&q=80",
  ],
  COMMUNITY_CENTER: [
    "https://images.unsplash.com/photo-1577495508048-b635879837f1?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1497366216548-37526070297c?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1497366811353-6870744d04b2?auto=format&fit=crop&w=1200&q=80",
  ],
  ART_GALLERY_MUSEUM: [
    "https://images.unsplash.com/photo-1536924940846-227afb31e2a5?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1554907984-15263bfd63bd?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1561214115-f2f134cc4912?auto=format&fit=crop&w=1200&q=80",
  ],
  CLUB_LOUNGE: [
    "https://images.unsplash.com/photo-1572116469696-31de0f17cc34?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1533105079780-92b9be482077?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1514933651103-005eec06c04b?auto=format&fit=crop&w=1200&q=80",
  ],
  RELIGIOUS_VENUE: [
    "https://images.unsplash.com/photo-1438032005730-c779502df39b?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1519817650390-64a93db51149?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1475876543102-5b654e1cd4b6?auto=format&fit=crop&w=1200&q=80",
  ],
  MULTIPURPOSE_SPACE: [
    "https://images.unsplash.com/photo-1497366216548-37526070297c?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1519167758481-83f550bb49b3?auto=format&fit=crop&w=1200&q=80",
    "https://images.unsplash.com/photo-1517457373958-b7bdd4587205?auto=format&fit=crop&w=1200&q=80",
  ],
};

const FALLBACK_IMAGES = VENUE_TYPE_IMAGES.MULTIPURPOSE_SPACE;

const COLLECTIONS = [
  ["staffs", Staff],
  ["users", User],
  ["identityverifications", IdentityVerification],
  ["events", Event],
  ["eventcenters", EventCenter],
  ["tickets", EventTicketType],
  ["eventbookings", EventBooking],
  ["usereventtickets", UserEventTicket],
  ["eventcentertickets", EventCenterBooking],
  ["eventpayouts", EventPayout],
  ["venuepayouts", VenuePayout],
  ["eventrefunds", EventRefund],
  ["eventcenterrefunds", EventCenterRefund],
  ["ticketvoidreviews", TicketVoidReview],
  ["tickettransferrequests", TicketTransferRequest],
  ["organiserexpenses", OrganiserExpense],
  ["referralearnings", ReferralEarning],
  ["referralpayouts", ReferralPayout],
  ["listingreports", ListingReport],
  ["venuereviews", VenueReview],
  ["staffinvitations", StaffInvitation],
  ["coorganiserinvitations", CoOrganiserInvitation],
  ["adminbroadcasts", AdminBroadcast],
  ["adminauditlogs", AdminAuditLog],
  ["eventactivities", EventActivity],
  ["venueactivities", VenueActivity],
  ["bookinghistories", BookingHistory],
  ["staffactivities", StaffActivity],
  ["conversations", Conversation],
  ["messages", Message],
  ["notifications", Notification],
];

function weightedPickCity(cityPool) {
  const total = cityPool.reduce((s, c) => s + c.weight, 0);
  let r = rng() * total;
  for (const c of cityPool) {
    r -= c.weight;
    if (r <= 0) return c;
  }
  return cityPool[0];
}

function makeLocation(cityInfo, seq) {
  const jitter = () => (rng() - 0.5) * 0.05;
  const num = 1 + (seq % 140);
  const street = `${num} ${cityInfo.street}`;
  return {
    countryCode: "NG",
    country: "Nigeria",
    city: cityInfo.city,
    district: cityInfo.city,
    area: cityInfo.area,
    street,
    postcode: cityInfo.postcode,
    addressString: `${street}, ${cityInfo.area}, ${cityInfo.city}, ${cityInfo.state}, Nigeria`,
    coordinates: {
      latitude: Number((cityInfo.lat + jitter()).toFixed(6)),
      longitude: Number((cityInfo.lng + jitter()).toFixed(6)),
    },
  };
}

function makeImages(categoryKey, urls, idx, count = 3) {
  const pool = Array.isArray(urls) && urls.length ? urls : FALLBACK_IMAGES;
  const take = Math.min(count, pool.length);
  const imgs = [];
  for (let i = 0; i < take; i++) {
    const slot = (idx + i) % pool.length;
    imgs.push({
      publicId: `${NAMESPACE}/${String(categoryKey || "listing").toLowerCase()}-${slot}`,
      url: pool[slot],
      position: i,
    });
  }
  return imgs;
}

/* ===================== DATA BUILDER ===================== */

async function loadGeography() {
  const wantedCodes = CITY_METADATA.map((c) => c.code);
  const geoCities = await GeographicLocation.find({
    code: { $in: wantedCodes },
  }).lean();
  const byCode = new Map(geoCities.map((g) => [g.code, g]));

  const subdivisionIds = geoCities
    .map((g) => g.parent)
    .filter(Boolean);
  const subdivisions = await GeographicLocation.find({
    _id: { $in: subdivisionIds },
  }).lean();

  const cityPool = CITY_METADATA.map((meta) => {
    const geoDoc = byCode.get(meta.code);
    return {
      ...meta,
      locationId: geoDoc?._id || null,
      subdivisionId: geoDoc?.parent || null,
    };
  });

  // Fallback to any Nigerian city if a specific code wasn't found
  if (cityPool.every((c) => !c.locationId)) {
    const anyNg = await GeographicLocation.find({ code: /^NG-/, kind: "city" })
      .limit(10)
      .lean();
    assert(anyNg.length > 0, "No Nigerian cities found in geographiclocations.");
    cityPool.forEach((c, i) => {
      c.locationId = anyNg[i % anyNg.length]._id;
      c.subdivisionId = anyNg[i % anyNg.length].parent || null;
    });
  }

  return { cityPool, subdivisions };
}

async function loadImagePool() {
  const attached = await mongoose.connection.db
    .collection("eventmedias")
    .find({ state: "ATTACHED", publicId: /^event-media\// })
    .project({ url: 1 })
    .limit(30)
    .toArray();
  const urls = attached.map((m) => m.url).filter(Boolean);
  return urls.length > 0 ? urls : FALLBACK_IMAGES;
}

async function buildDataset(now) {
  const nowMs = now.getTime();
  const today = dayStartUtc(nowMs);
  const { cityPool, subdivisions } = await loadGeography();
  const imagePool = await loadImagePool();
  const passwordHash = await bcrypt.hash(SEED_PASSWORD, 10);

  const docs = Object.fromEntries(COLLECTIONS.map(([name]) => [name, []]));
  const push = (col, doc) => {
    docs[col].push(doc);
    return doc;
  };

  /* -------------------- 1. MANAGEMENT STAFF (15) -------------------- */
  const staffPlan = [
    { role: "super_admin", tier: "Tier 4 Executive", count: 1, scoped: false },
    { role: "compliance_auditor", tier: "Tier 3 Senior", count: 2, scoped: false },
    { role: "finance_admin", tier: "Tier 3 Senior", count: 2, scoped: false },
    { role: "finance_ops", tier: "Tier 2 Management", count: 2, scoped: false },
    { role: "moderator", tier: "Tier 2 Management", count: 4, scoped: true },
    { role: "marketplace_ops", tier: "Tier 2 Management", count: 2, scoped: false },
    { role: "support_admin", tier: "Tier 1 Basic", count: 2, scoped: false },
  ];

  const mgmtStaff = [];
  let sIdx = 0;
  for (const spec of staffPlan) {
    for (let k = 0; k < spec.count; k++) {
      const id = oid(`mgmt-staff-${sIdx}`);
      const firstName = FIRST_NAMES[(sIdx * 3) % FIRST_NAMES.length];
      const surname = SURNAMES[(sIdx * 5) % SURNAMES.length];
      const isSuspended = spec.role === "support_admin" && k === 1;
      const createdAt = pastDate(nowMs, 180, 1050, 0.55);
      const isScopedMod = spec.scoped && k >= 2 && subdivisions.length > 0;
      const grantSubdiv = isScopedMod
        ? subdivisions[(k - 2) % subdivisions.length]
        : null;

      const staffDoc = push("staffs", {
        _id: id,
        firstName,
        surname,
        email: `admin.${spec.role}.${k + 1}@seed.munasaba.test`,
        password: passwordHash,
        gender: k % 2 === 0 ? "Male" : "Female",
        dateOfBirth: new Date("1990-05-15T00:00:00.000Z"),
        phoneNumber: `+234809${String(1000000 + sIdx).slice(-7)}`,
        roles: [spec.role],
        accessLevel: spec.tier,
        teams: [spec.role.replace(/_/g, " ")],
        accessScope: { type: "platform", eventIds: [], venueIds: [], departments: [], regions: [] },
        dataRestrictions: [],
        segregationRules: [],
        pageOverrides: [],
        geographicAccess: isScopedMod
          ? {
              mode: "scoped",
              grants: [
                {
                  location: grantSubdiv._id,
                  role: "moderator",
                  includeDescendants: true,
                  expiresAt: null,
                },
              ],
            }
          : { mode: "global", grants: [] },
        isActive: !isSuspended,
        status: isSuspended ? "suspended" : "active",
        accountStatus: isSuspended ? "Suspended" : "Active",
        tfaEnabled: spec.role === "super_admin",
        mfaRequired: spec.role === "super_admin",
        emailVerified: true,
        authenticationMethod: "password",
        securityVersion: 0,
        lastLoginAt: pastDate(nowMs, 0, isSuspended ? 120 : 14, 0.8),
        lastActiveAt: pastDate(nowMs, 0, isSuspended ? 120 : 7, 0.8),
        passwordChangedAt: createdAt,
        failedLoginAttempts: 0,
        lockoutUntil: null,
        ipHistory: [],
        devices: [],
        activeSessions: isSuspended ? 0 : 1,
        profilePicture: { url: null, publicId: null },
        preferredLanguage: "en",
        timezone: "Africa/Lagos",
        notificationPreferences: { security: true, assignments: true, digest: false },
        invitedBy: sIdx === 0 ? null : mgmtStaff[0]._id,
        invitedAt: createdAt,
        activatedAt: new Date(createdAt.getTime() + HOUR),
        suspendedAt: isSuspended ? pastDate(nowMs, 10, 45, 0.7) : null,
        suspendedBy: isSuspended ? mgmtStaff[0]._id : null,
        ...(isSuspended ? { suspensionReason: "Routine role rotation during development seed." } : {}),
        sessionVersion: 0,
        refreshToken: null,
        inviteTokenExpiresAt: null,
        createdAt,
        updatedAt: now,
      });
      mgmtStaff.push(staffDoc);
      sIdx++;
    }
  }

  const superAdmin = mgmtStaff.find((s) => s.roles[0] === "super_admin");
  const compliancePool = mgmtStaff.filter((s) => s.roles[0] === "compliance_auditor");
  const financePool = mgmtStaff.filter((s) => ["finance_admin", "finance_ops"].includes(s.roles[0]));
  const modPool = mgmtStaff.filter((s) => s.roles[0] === "moderator");
  const opsPool = mgmtStaff.filter((s) => ["marketplace_ops", "support_admin"].includes(s.roles[0]) && s.isActive);
  const activeMgmtStaff = mgmtStaff.filter((s) => s.isActive);

  /* -------------------- 2. USERS (EXACTLY 1,000) -------------------- */
  // 620 regular, 180 organisers, 120 staff, 80 merchants
  const regularUsers = [];
  const organisers = [];
  const verifiedOrganisers = [];
  const unverifiedOrganisers = [];
  const eventStaffUsers = [];
  const merchants = [];
  const allUsers = [];
  const seenReferralCodes = new Set();

  function buildUser(idx, roleGroup, opts = {}) {
    const id = oid(`user-${idx}`);
    const firstName = FIRST_NAMES[Math.floor(rng() * FIRST_NAMES.length)];
    const surname = SURNAMES[Math.floor(rng() * SURNAMES.length)];
    const cityInfo = weightedPickCity(cityPool);
    const createdAt = opts.createdAt || pastDate(nowMs, 1, 1095, 0.62);
    const isClosed = Boolean(opts.closedAt);
    const isActive = opts.isActive !== undefined ? opts.isActive : !isClosed;
    const isEmailVerified = opts.isEmailVerified !== undefined ? opts.isEmailVerified : true;
    const isIdentityVerified = Boolean(opts.isIdentityVerified);
    const referralCode = codeForUser(id);
    assert(!seenReferralCodes.has(referralCode), `Duplicate referralCode for user ${idx}: ${referralCode}`);
    seenReferralCodes.add(referralCode);

    const bank = pick(BANKS);
    const userDoc = {
      _id: id,
      firstName,
      surname,
      phoneNumber: `+23480${String(10000000 + idx).slice(-8)}`,
      email: `${roleGroup}.${String(idx + 1).padStart(4, "0")}@seed.munasaba.test`,
      password: passwordHash,
      dob: new Date(Date.UTC(randInt(1975, 2003), randInt(0, 11), randInt(1, 28))),
      authProvider: chance(0.15) ? "google" : "local",
      profilePicture: { url: null, publicId: null },
      roles: opts.roles,
      refreshToken: null,
      merchantRefreshToken: null,
      isEmailVerified,
      emailVerifiedAt: isEmailVerified ? createdAt : null,
      isPhoneVerified: isIdentityVerified || chance(0.65),
      phoneVerifiedAt: isIdentityVerified || chance(0.65) ? createdAt : null,
      isIdentityVerified,
      residentialAddress: {
        country: "Nigeria",
        street: `${randInt(1, 90)} ${cityInfo.street}`,
        city: cityInfo.city,
        county: cityInfo.state,
        postalCode: cityInfo.postcode,
      },
      emergencyContact: {},
      lastLoginAt: new Date(Math.min(nowMs, createdAt.getTime() + Math.floor(rng() * Math.max(HOUR, nowMs - createdAt.getTime())))),
      isActive,
      preferredLanguage: "en",
      wishlistEvents: [],
      wishlistEventCenters: [],
      vendorAccountCode: opts.vendorAccountCode || null,
      paystackSubaccountCode: null,
      ...(opts.bankDetails
        ? { bankDetails: opts.bankDetails }
        : isIdentityVerified
          ? {
              bankDetails: {
                accountName: `${firstName} ${surname}`,
                accountNumber: String(1000000000 + ((idx * 7919) % 8999999999)).slice(0, 10),
                bankName: bank.bankName,
                bankCode: bank.bankCode,
              },
            }
          : {}),
      pushTokens: [],
      notificationPreferences: {
        channels: { push: false, email: false, sms: false },
        categories: {
          bookings: true, tickets: true, teamAndInvites: true,
          messages: true, reminders: true, offersAndPromotions: true, newsAndUpdates: true,
        },
      },
      privacyPreferences: {
        readReceipts: true,
        searchIndexing: true,
        showLocationOnReviews: true,
        showEventTypeOnReviews: true,
      },
      closedAt: opts.closedAt || null,
      referralCode,
      referredBy: null,
      referredAt: null,
      referralEarnings: 0,
      sessionVersion: 0,
      legalHold: { active: false, reason: "", placedAt: null, placedBy: null, releasedAt: null, releasedBy: null },
      createdAt,
      updatedAt: now,
    };

    if (opts.merchantProfile) {
      userDoc.merchantProfile = opts.merchantProfile;
    } else {
      userDoc.merchantProfile = { businessName: "", outletAddress: "", status: "ACTIVE", activatedAt: null };
    }

    push("users", userDoc);
    allUsers.push(userDoc);
    return userDoc;
  }

  let uIdx = 0;
  // 180 Organisers (create earlier so they span 3 full years)
  for (let i = 0; i < 180; i++) {
    const isVerified = i < 150 || (i >= 175 && i < 178); // 153 verified (150 clean + 3 resubmitted approved)
    const createdAt = pastDate(nowMs, isVerified ? 45 : 3, 1095, 0.56);
    const bank = pick(BANKS);
    const org = buildUser(uIdx++, "organiser", {
      roles: ["user", "organiser"],
      isIdentityVerified: isVerified,
      isEmailVerified: true,
      vendorAccountCode: isVerified ? `ACCT_SEED_ORG_${String(i + 1).padStart(4, "0")}` : null,
      bankDetails: {
        accountName: `Organiser Account ${i + 1}`,
        accountNumber: String(2000000000 + i * 131).slice(0, 10),
        bankName: bank.bankName,
        bankCode: bank.bankCode,
      },
      createdAt,
    });
    organisers.push(org);
    if (isVerified) verifiedOrganisers.push(org);
    else unverifiedOrganisers.push(org);
  }

  // 120 Event/Venue Staff
  for (let i = 0; i < 120; i++) {
    const isVerified = i < 40;
    const st = buildUser(uIdx++, "staff", {
      roles: ["user", "staff"],
      isIdentityVerified: isVerified,
      isEmailVerified: true,
      createdAt: pastDate(nowMs, 10, 1040, 0.6),
    });
    eventStaffUsers.push(st);
  }

  // 80 Merchants (10 also organisers)
  for (let i = 0; i < 80; i++) {
    const isAlsoOrg = i < 10;
    const isVerified = i < 65;
    const isSuspended = i >= 72;
    const createdAt = pastDate(nowMs, 15, 980, 0.62);
    const cityInfo = weightedPickCity(cityPool);
    const bizName = `${pick(BUSINESS_PREFIXES)} ${pick(BUSINESS_SUFFIXES)}`;
    const mrc = buildUser(uIdx++, "merchant", {
      roles: isAlsoOrg ? ["user", "merchant", "organiser"] : ["user", "merchant"],
      isIdentityVerified: isVerified,
      isEmailVerified: true,
      vendorAccountCode: isAlsoOrg && isVerified ? `ACCT_SEED_MRC_${String(i + 1).padStart(3, "0")}` : null,
      merchantProfile: {
        businessName: bizName,
        outletAddress: `${randInt(1, 80)} ${cityInfo.street}, ${cityInfo.area}, ${cityInfo.city}`,
        merchantCode: `MRC-SEED-${String(i + 1).padStart(4, "0")}`,
        status: isSuspended ? "SUSPENDED" : "ACTIVE",
        activatedAt: new Date(createdAt.getTime() + DAY),
      },
      createdAt,
    });
    merchants.push(mrc);
    if (isAlsoOrg && isVerified) verifiedOrganisers.push(mrc);
  }

  // 620 Regular Attendees
  for (let i = 0; i < 620; i++) {
    const isInactive = i >= 595 && i < 615;
    const isClosed = i >= 615;
    const createdAt = pastDate(nowMs, 0, 1095, 0.66);
    const user = buildUser(uIdx++, "user", {
      roles: ["user"],
      isActive: !isInactive && !isClosed,
      isEmailVerified: chance(0.92),
      isIdentityVerified: i < 35,
      closedAt: isClosed ? new Date(Math.min(nowMs, createdAt.getTime() + randInt(10, 120) * DAY)) : null,
      createdAt,
    });
    regularUsers.push(user);
  }

  assert.equal(allUsers.length, 1000, "Must seed exactly 1,000 users.");

  // Wire ~220 referrals pointing strictly to earlier-created users
  const usersByCreated = [...allUsers].sort((a, b) => a.createdAt - b.createdAt);
  const referredUsers = [];
  for (let i = 30; i < usersByCreated.length && referredUsers.length < 220; i++) {
    if (chance(0.24)) {
      const target = usersByCreated[i];
      const referrer = usersByCreated[randInt(0, Math.min(i - 1, 260))];
      if (String(referrer._id) !== String(target._id)) {
        target.referredBy = referrer._id;
        target.referredAt = target.createdAt;
        referredUsers.push({ user: target, referrer });
      }
    }
  }

  /* -------------------- 3. IDENTITY VERIFICATIONS (KYC) -------------------- */
  const idTypes = ["ID", "DL", "PP"];
  const kycImg = (key, idx) => ({
    url: imagePool[idx % imagePool.length],
    publicId: `${NAMESPACE}/kyc-${key}`,
  });
  let kycIdx = 0;
  function addKyc(user, status, submittedAt, rejectionReason = null) {
    const reviewer = pick([...compliancePool, ...modPool]);
    const reviewedAt =
      status === "pending"
        ? null
        : new Date(Math.min(nowMs, submittedAt.getTime() + randInt(1, 5) * DAY));
    return push("identityverifications", {
      _id: oid(`kyc-${kycIdx++}`),
      userId: user._id,
      submittedIdentity: { firstName: user.firstName, surname: user.surname, dob: user.dob },
      idType: pick(idTypes),
      idFrontImage: kycImg(`f-${kycIdx}`, kycIdx),
      idBackImage: kycImg(`b-${kycIdx}`, kycIdx + 1),
      selfieImage: kycImg(`s-${kycIdx}`, kycIdx + 2),
      status,
      supersededAt: status === "superseded" ? new Date(Math.min(nowMs, submittedAt.getTime() + 3 * DAY)) : null,
      selfieChallenge: {
        sessionId: `seed-selfie-${kycIdx}`,
        steps: ["look_straight", "blink", "turn_left"],
        reportedAt: submittedAt,
        assessment: "app_reported_unverified",
      },
      rejectionReason,
      reviewedAt,
      reviewedBy: status === "pending" ? null : reviewer._id,
      createdAt: submittedAt,
      updatedAt: reviewedAt || submittedAt,
    });
  }

  // Organisers: 0..149 approved, 150..164 pending, 165..174 rejected, 175..177 superseded->approved, 178..179 superseded->pending
  for (let i = 0; i < 180; i++) {
    const org = organisers[i];
    if (i < 150) {
      addKyc(org, "approved", new Date(org.createdAt.getTime() + HOUR));
    } else if (i < 165) {
      addKyc(org, "pending", pastDate(nowMs, 0, 14, 0.8));
    } else if (i < 175) {
      addKyc(org, "rejected", pastDate(nowMs, 5, 90, 0.6), pick([
        "Blurry ID front image. Please resubmit in good lighting.",
        "Name on ID does not match profile legal name.",
        "Document expired. Upload a valid government ID.",
      ]));
    } else if (i < 178) {
      const firstSub = new Date(org.createdAt.getTime() + HOUR);
      addKyc(org, "superseded", firstSub);
      addKyc(org, "approved", new Date(firstSub.getTime() + 4 * DAY));
    } else {
      const firstSub = pastDate(nowMs, 10, 30, 0.7);
      addKyc(org, "superseded", firstSub);
      addKyc(org, "pending", pastDate(nowMs, 0, 4, 0.9));
    }
  }
  // Merchants: 65 approved, 5 pending, 5 rejected
  for (let i = 0; i < 75; i++) {
    const mrc = merchants[i];
    if (i < 65) addKyc(mrc, "approved", new Date(mrc.createdAt.getTime() + HOUR));
    else if (i < 70) addKyc(mrc, "pending", pastDate(nowMs, 0, 12, 0.8));
    else addKyc(mrc, "rejected", pastDate(nowMs, 4, 60, 0.6), "Selfie mismatch. Please upload a clearer photo.");
  }
  // 35 regular users + 40 staff approved, plus 5 cancelled
  for (let i = 0; i < 35; i++) addKyc(regularUsers[i], "approved", new Date(regularUsers[i].createdAt.getTime() + 2 * DAY));
  for (let i = 0; i < 40; i++) addKyc(eventStaffUsers[i], "approved", new Date(eventStaffUsers[i].createdAt.getTime() + 2 * DAY));
  for (let i = 35; i < 40; i++) addKyc(regularUsers[i], "cancelled", pastDate(nowMs, 20, 200, 0.6));

  /* -------------------- HELPERS FOR MODERATION & MUNASABA VERIFICATION -------------------- */
  function buildModeration(status, createdAt, reasonOverride = "") {
    const reviewer = pick(modPool);
    const reviewedAt = new Date(Math.min(nowMs, createdAt.getTime() + randInt(1, 3) * DAY));
    if (status === "PENDING") {
      return { status: "PENDING", history: [] };
    }
    const reason =
      reasonOverride ||
      (status === "APPROVED"
        ? "Verified listing details, pricing, and organiser KYC compliance."
        : status === "UNLISTED"
          ? pick([
              "Multiple inaccurate location reports pending organiser correction.",
              "Incomplete safety documentation flagged during review.",
              "Misleading ticket tier description; temporarily unlisted.",
            ])
          : "Confirmed fraudulent or policy-violating listing removed by moderation.");
    return {
      status,
      reason,
      reviewedAt,
      reviewedBy: reviewer._id,
      history: [
        {
          decision: status,
          reason,
          previousStatus: "PENDING",
          listingStatus: status === "APPROVED" ? "LISTED" : status,
          reviewer: reviewer._id,
          createdAt: reviewedAt,
        },
      ],
    };
  }

  function buildMunasabaVerification(mvStatus, owner, listingCreatedAt, isEvent) {
    if (mvStatus === "NONE") {
      return {
        status: "NONE",
        requestedAt: null, requestedBy: null,
        verifiedAt: null, verifiedBy: null, verifiedOccurrence: null,
        rejectedAt: null, rejectedBy: null,
        revokedAt: null, revokedBy: null,
        history: [],
      };
    }
    const verifier = pick([...compliancePool, ...modPool]);
    const requestedAt = new Date(Math.min(nowMs - HOUR, listingCreatedAt.getTime() + randInt(1, 4) * DAY));
    const history = [
      {
        action: "REQUESTED",
        previousStatus: "NONE",
        nextStatus: "REQUESTED",
        reason: "Organiser requested Munasaba Verified badge.",
        actor: owner._id,
        actorModel: "User",
        createdAt: requestedAt,
      },
    ];
    const base = {
      status: mvStatus,
      requestedAt,
      requestedBy: owner._id,
      requestNotes: "Registered business ready for inspection and verification call.",
      dossier: {
        businessName: `${owner.firstName} ${owner.surname} Productions Ltd`,
        businessRegistrationNumber: `RC-${randInt(1000000, 9999999)}`,
        eventPermitRef: `PRM-NG-${randInt(10000, 99999)}`,
        venueOwnershipProof: "Registered lease / ownership letter on file.",
        emergencyContact: owner.phoneNumber,
        additionalNotes: "Standard compliance documentation reviewed.",
        attachments: [],
      },
      verifiedAt: null, verifiedBy: null, verifiedOccurrence: null,
      rejectedAt: null, rejectedBy: null,
      revokedAt: null, revokedBy: null,
      history,
    };

    if (mvStatus === "MEETING_SCHEDULED") {
      const scheduledAt = addDays(now, randInt(1, 10));
      base.meeting = {
        scheduledAt,
        completedAt: null,
        mode: pick(["IN_PERSON", "VIDEO", "SITE_VISIT"]),
        location: "Google Meet / Lagos Field Office",
        conductedBy: verifier._id,
        summary: "",
      };
      history.push({
        action: "MEETING_SCHEDULED", previousStatus: "REQUESTED", nextStatus: "MEETING_SCHEDULED",
        reason: "Verification inspection scheduled.", actor: verifier._id, actorModel: "Staff",
        createdAt: new Date(Math.min(nowMs, requestedAt.getTime() + DAY)),
      });
    } else if (["UNDER_REVIEW", "VERIFIED", "REJECTED", "REVOKED"].includes(mvStatus)) {
      const completedAt = new Date(Math.min(nowMs, requestedAt.getTime() + 2 * DAY));
      base.meeting = {
        scheduledAt: completedAt,
        completedAt,
        mode: pick(["IN_PERSON", "VIDEO", "SITE_VISIT"]),
        location: "Site inspection completed",
        conductedBy: verifier._id,
        summary: "Identity, business registration, and safety arrangements checked.",
      };
      history.push({
        action: "MEETING_COMPLETED", previousStatus: "REQUESTED", nextStatus: "UNDER_REVIEW",
        reason: "Dossier moved to final compliance review.", actor: verifier._id, actorModel: "Staff",
        createdAt: completedAt,
      });
      if (mvStatus === "VERIFIED" || mvStatus === "REVOKED") {
        const verifiedAt = new Date(Math.min(nowMs, completedAt.getTime() + DAY));
        base.verifiedAt = verifiedAt;
        base.verifiedBy = verifier._id;
        base.verifiedOccurrence = isEvent ? 0 : null;
        history.push({
          action: "VERIFIED", previousStatus: "UNDER_REVIEW", nextStatus: "VERIFIED",
          reason: "All verification checks passed.", actor: verifier._id, actorModel: "Staff",
          createdAt: verifiedAt,
        });
        if (mvStatus === "REVOKED") {
          const revokedAt = new Date(Math.min(nowMs, verifiedAt.getTime() + randInt(15, 60) * DAY));
          base.revokedAt = revokedAt;
          base.revokedBy = verifier._id;
          base.revocationReason = "Verification revoked following unresolved safety report.";
          history.push({
            action: "REVOKED", previousStatus: "VERIFIED", nextStatus: "REVOKED",
            reason: base.revocationReason, actor: verifier._id, actorModel: "Staff",
            createdAt: revokedAt,
          });
        }
      } else if (mvStatus === "REJECTED") {
        const rejectedAt = new Date(Math.min(nowMs, completedAt.getTime() + DAY));
        base.rejectedAt = rejectedAt;
        base.rejectedBy = verifier._id;
        base.rejectionReason = "Submitted permit reference could not be validated.";
        history.push({
          action: "REJECTED", previousStatus: "UNDER_REVIEW", nextStatus: "REJECTED",
          reason: base.rejectionReason, actor: verifier._id, actorModel: "Staff",
          createdAt: rejectedAt,
        });
      }
    }
    return base;
  }

  /* -------------------- 4. EVENTS (600) -------------------- */
  // 240 COMPLETED, 180 LISTED (155 APPROVED + 25 PENDING), 70 UNLISTED (40 mod + 30 org),
  // 60 CANCELLED (45 org + 15 mod), 25 ACTION_REQUIRED, 25 IN_PROGRESS
  const eventSpecs = [];
  for (let i = 0; i < 240; i++) eventSpecs.push({ status: "COMPLETED", mod: "APPROVED" });
  for (let i = 0; i < 155; i++) eventSpecs.push({ status: "LISTED", mod: "APPROVED" });
  for (let i = 0; i < 25; i++) eventSpecs.push({ status: "LISTED", mod: "PENDING" });
  for (let i = 0; i < 40; i++) eventSpecs.push({ status: "UNLISTED", mod: "UNLISTED" });
  for (let i = 0; i < 30; i++) eventSpecs.push({ status: "UNLISTED", mod: "APPROVED" });
  for (let i = 0; i < 45; i++) eventSpecs.push({ status: "CANCELLED", mod: "APPROVED" });
  for (let i = 0; i < 15; i++) eventSpecs.push({ status: "CANCELLED", mod: "CANCELLED" });
  for (let i = 0; i < 25; i++) eventSpecs.push({ status: "ACTION_REQUIRED", mod: "PENDING" });
  for (let i = 0; i < 25; i++) eventSpecs.push({ status: "IN_PROGRESS", mod: "PENDING" });
  assert.equal(eventSpecs.length, 600);

  // Assign Munasaba verification statuses to events
  const eventMvQueue = [
    ...Array(85).fill("VERIFIED"),
    ...Array(18).fill("UNDER_REVIEW"),
    ...Array(15).fill("MEETING_SCHEDULED"),
    ...Array(18).fill("REQUESTED"),
    ...Array(12).fill("REJECTED"),
    ...Array(6).fill("REVOKED"),
  ];

  const events = [];
  const coOrgPool = [...eventStaffUsers.slice(0, 25), ...verifiedOrganisers.slice(0, 30)];

  for (let i = 0; i < 600; i++) {
    const spec = eventSpecs[i];
    const isDraft = spec.status === "IN_PROGRESS";
    const owner = isDraft && i % 3 === 0 ? pick(unverifiedOrganisers) : pick(verifiedOrganisers);
    const eventType = EVENT_TYPES[i % EVENT_TYPES.length];
    const titleTemplates = EVENT_TITLE_TEMPLATES[eventType] || ["Live Showcase"];
    const cityInfo = weightedPickCity(cityPool);
    const yearTag = i < 240 ? "" : " ";
    const title = clamp(`${pick(titleTemplates)} ${cityInfo.city} ${i + 1}${yearTag}`.trim(), 50);

    let fromDate, toDate, createdAt;
    if (spec.status === "COMPLETED") {
      // Spread across past 3 years (2 days ago to 1060 days ago)
      toDate = pastDate(nowMs, 2, 1060, 0.62);
      fromDate = new Date(toDate.getTime() - randInt(3, 8) * HOUR);
      createdAt = new Date(fromDate.getTime() - randInt(14, 75) * DAY);
    } else if (spec.status === "LISTED") {
      if (i < 250) {
        // 10 live/ongoing events starting a few hours ago
        fromDate = new Date(nowMs - randInt(1, 5) * HOUR);
        toDate = new Date(nowMs + randInt(3, 18) * HOUR);
      } else {
        fromDate = addDays(today, randInt(1, 150));
        fromDate = new Date(fromDate.getTime() + randInt(10, 20) * HOUR);
        toDate = new Date(fromDate.getTime() + randInt(3, 8) * HOUR);
      }
      createdAt = spec.mod === "PENDING" ? pastDate(nowMs, 0, 12, 0.85) : pastDate(nowMs, 3, 90, 0.72);
    } else if (spec.status === "CANCELLED") {
      fromDate = chance(0.6) ? pastDate(nowMs, 5, 650, 0.6) : addDays(today, randInt(5, 80));
      toDate = new Date(fromDate.getTime() + 5 * HOUR);
      createdAt = new Date(Math.min(nowMs - 4 * DAY, fromDate.getTime() - randInt(10, 45) * DAY));
    } else {
      fromDate = addDays(today, randInt(10, 140));
      toDate = new Date(fromDate.getTime() + 5 * HOUR);
      createdAt = pastDate(nowMs, 2, 420, 0.68);
    }

    const mvStatus =
      !isDraft && spec.status !== "ACTION_REQUIRED" && eventMvQueue.length > 0 && chance(0.32)
        ? eventMvQueue.shift()
        : !isDraft && spec.status !== "ACTION_REQUIRED" && eventMvQueue.length > 0 && i > 420
          ? eventMvQueue.shift()
          : "NONE";

    const hasTeam = !isDraft && chance(0.42);
    const staffIds = hasTeam ? shuffle(eventStaffUsers).slice(0, randInt(1, 3)).map((s) => s._id) : [];
    const coOrgIds = hasTeam && chance(0.6)
      ? [pick(coOrgPool.filter((u) => String(u._id) !== String(owner._id)))._id]
      : [];

    const capacity = randInt(80, 1200);
    const cancelledAt =
      spec.status === "CANCELLED"
        ? new Date(Math.min(nowMs, createdAt.getTime() + randInt(3, 20) * DAY))
        : null;

    const eventDoc = push("events", {
      _id: oid(`event-${i}`),
      occurrence: 0,
      title,
      shortDescription: clamp(`Experience ${title} in ${cityInfo.area}, ${cityInfo.city}. Curated programming, live energy, and seamless check-in.`, 500),
      description: clamp(`Join attendees from across ${cityInfo.state} and beyond for ${title}. Doors open 45 minutes before start time. Please bring your QR ticket for express scanning at the gate.`, 2000),
      images: makeImages(eventType, EVENT_TYPE_IMAGES[eventType], i, 3),
      highlights: ["Live entertainment", "QR express check-in", "Security on site", "Refreshments available"],
      amenities: shuffle(EVENT_AMENITIES).slice(0, randInt(3, 6)),
      performers: chance(0.45)
        ? [{ name: `${pick(FIRST_NAMES)} ${pick(SURNAMES)}`, role: "Headliner", bio: "Featured live performer.", image: null, socialLinks: [] }]
        : [],
      eventType,
      ageRestriction: { minAge: chance(0.3) ? 18 : 0 },
      schedule: { timeZone: "Africa/Lagos", from: fromDate, to: toDate },
      location: makeLocation(cityInfo, i),
      managementLocation: cityInfo.locationId,
      capacity,
      safety: shuffle(SAFETY_OPTIONS).slice(0, randInt(3, 5)),
      safetyConsiderations: shuffle(SAFETY_CONSIDERATIONS).slice(0, randInt(2, 4)),
      entry: { ticketRequired: true, onSiteTickets: chance(0.35), idRequired: chance(0.4), requireProfilePhoto: false },
      ticketGuide: {
        refundPolicyType: chance(0.5) ? "REFUNDS_BEFORE_EVENT" : "NO_REFUNDS",
        refundPolicy: "Refunds follow Munasaba platform cancellation policy.",
        platformPolicyAcknowledged: true,
        refundWindowDays: 7,
        refundAmountType: "FULL",
        cancellationRefundMinDays: 1,
        cancellationRefundDays: 7,
        includeFees: false,
      },
      arrivalGuide: {
        notes: `Arrive at ${cityInfo.area} main gate 30 minutes prior.`,
        parking: "Dedicated guest parking available.",
        checkInInstructions: "Present your signed Munasaba QR ticket code.",
      },
      status: spec.status,
      ...(spec.status === "CANCELLED"
        ? {
            lifecycle: {
              cancellationMessage: "Unfortunately this event has been cancelled. All eligible ticket holders will receive refunds.",
              refundDueAt: addDays(cancelledAt, 7),
              cancelledAt,
              cancelledBy: owner._id,
            },
          }
        : {}),
      saleVersion: 1,
      createdBy: owner._id,
      coOrganisers: coOrgIds,
      staff: staffIds,
      moderation: buildModeration(spec.mod, createdAt),
      munasabaVerification: buildMunasabaVerification(mvStatus, owner, createdAt, true),
      legalHold: { active: false, reason: "", placedAt: null, placedBy: null, releasedAt: null, releasedBy: null },
      performance: {
        views: randInt(120, 8500),
        clicks: randInt(40, 2200),
        wishlists: randInt(5, 340),
        reach: randInt(200, 14000),
        engagement: randInt(15, 900),
        messages: randInt(0, 45),
        pendingInquiries: randInt(0, 6),
        responseRate: randInt(68, 100),
        shares: randInt(5, 290),
        ticketSales: 0,
        revenue: 0,
      },
      createdAt,
      updatedAt: now,
    });
    events.push(eventDoc);
  }

  /* -------------------- 5. EVENT CENTERS (400) -------------------- */
  // 260 LISTED (235 APPROVED + 25 PENDING), 85 UNLISTED (35 mod + 30 org + 20 archived),
  // 30 ACTION_REQUIRED, 25 IN_PROGRESS
  const venueSpecs = [];
  for (let i = 0; i < 235; i++) venueSpecs.push({ status: "LISTED", mod: "APPROVED", archived: false });
  for (let i = 0; i < 25; i++) venueSpecs.push({ status: "LISTED", mod: "PENDING", archived: false });
  for (let i = 0; i < 35; i++) venueSpecs.push({ status: "UNLISTED", mod: "UNLISTED", archived: false });
  for (let i = 0; i < 30; i++) venueSpecs.push({ status: "UNLISTED", mod: "APPROVED", archived: false });
  for (let i = 0; i < 20; i++) venueSpecs.push({ status: "UNLISTED", mod: "APPROVED", archived: true });
  for (let i = 0; i < 30; i++) venueSpecs.push({ status: "ACTION_REQUIRED", mod: "PENDING", archived: false });
  for (let i = 0; i < 25; i++) venueSpecs.push({ status: "IN_PROGRESS", mod: "PENDING", archived: false });
  assert.equal(venueSpecs.length, 400);

  const venueMvQueue = [
    ...Array(55).fill("VERIFIED"),
    ...Array(12).fill("UNDER_REVIEW"),
    ...Array(10).fill("MEETING_SCHEDULED"),
    ...Array(12).fill("REQUESTED"),
    ...Array(8).fill("REJECTED"),
    ...Array(4).fill("REVOKED"),
  ];

  const venues = [];
  const venueOccupied = new Map(); // venueId -> Set of occupied keys

  for (let i = 0; i < 400; i++) {
    const spec = venueSpecs[i];
    const isDraft = spec.status === "IN_PROGRESS";
    const owner = isDraft && i % 3 === 0 ? pick(unverifiedOrganisers) : pick(verifiedOrganisers);
    const venueType = VENUE_TYPES[i % VENUE_TYPES.length];
    const cityInfo = weightedPickCity(cityPool);
    const suffix = pick(VENUE_NAME_SUFFIXES[venueType]);
    const venueName = clamp(`${pick(VENUE_NAME_PREFIXES)} ${cityInfo.city} ${suffix} ${i + 1}`, 100);
    const unit = i < 240 ? "day" : "hour";
    const bookingSettings = i % 10 < 7 ? "INSTANT" : "REVIEW";
    const baseAmount =
      unit === "day"
        ? randInt(8, 85) * 10000 // 80k - 850k NGN/day
        : randInt(12, 90) * 1000; // 12k - 90k NGN/hr
    const createdAt = spec.mod === "PENDING" && spec.status === "LISTED"
      ? pastDate(nowMs, 0, 14, 0.85)
      : pastDate(nowMs, 20, 1085, 0.56);

    const mvStatus =
      !isDraft && !spec.archived && spec.status !== "ACTION_REQUIRED" && venueMvQueue.length > 0 && chance(0.32)
        ? venueMvQueue.shift()
        : !isDraft && !spec.archived && spec.status !== "ACTION_REQUIRED" && venueMvQueue.length > 0 && i > 260
          ? venueMvQueue.shift()
          : "NONE";

    const hasTeam = !isDraft && chance(0.4);
    const staffIds = hasTeam ? shuffle(eventStaffUsers).slice(0, randInt(1, 2)).map((s) => s._id) : [];
    const coOrgIds = hasTeam && chance(0.55)
      ? [pick(coOrgPool.filter((u) => String(u._id) !== String(owner._id)))._id]
      : [];

    const venueDoc = push("eventcenters", {
      _id: oid(`venue-${i}`),
      bookingVersion: 1,
      archivedAt: spec.archived ? pastDate(nowMs, 5, 180, 0.7) : null,
      archivedBy: spec.archived ? owner._id : null,
      archiveReasons: spec.archived ? ["Venue undergoing renovation and temporarily retired."] : [],
      venueType,
      yearEstablished: randInt(2005, 2024),
      totalArea: { value: randInt(250, 4500), unit: "SQ_METERS" },
      venueSetting: pick(["Indoor", "Outdoor", "Hybrid"]),
      venueName,
      shortDescription: clamp(`Modern ${venueType.replace(/_/g, " ").toLowerCase()} located in ${cityInfo.area}, ${cityInfo.city}.`, 250),
      description: clamp(`${venueName} offers flexible event space with backup power, security, ample parking, and professional handover support in ${cityInfo.city}.`, 1000),
      location: makeLocation(cityInfo, i + 700),
      managementLocation: cityInfo.locationId,
      timeZone: "Africa/Lagos",
      supportedEvents: shuffle(EVENT_TYPES).slice(0, randInt(4, 8)),
      images: makeImages(venueType, VENUE_TYPE_IMAGES[venueType], i + 5, 3),
      amenities: shuffle(EVENT_AMENITIES).slice(0, randInt(4, 7)),
      availability: {
        minDuration: 1,
        maxDuration: unit === "day" ? 7 : 10,
        bookingWindow: 12,
        unavailableDates: [],
        unavailableSlots: [],
        customPrices: [],
        advanceNotice: { days: unit === "day" ? 1 : 0, sameDayCutoffTime: "16:00" },
        preparationTime: pick([0, 1, 2]),
        operationalHours: { open: "08:00", close: "20:00" },
      },
      capacity: { max: unit === "day" ? randInt(120, 2000) : randInt(30, 300) },
      cancellationPolicy: {
        allowGuestCancellation: chance(0.7),
        noticeHours: pick([24, 48, 72]),
        noticeUnit: "hours",
        rescheduleApprovalRequired: true,
        allowGuestReschedule: chance(0.65),
        maxReschedules: 2,
        rescheduleNoticeHours: 24,
        rescheduleNoticeUnit: "hours",
        refundMinDays: 1,
        refundDays: 7,
        cancellationFeePercentage: pick([0, 10, 15, 20]),
        refundInstructions: "Direct refund processed to buyer bank account within 7 days.",
      },
      bookingSettings,
      basePrice: { amount: baseAmount, currency: "NGN", unit, feeMode: chance(0.7) ? "addon" : "deduct", minDuration: 1 },
      weekendPrice: { amount: Math.round(baseAmount * 1.15), currency: "NGN", unit, feeMode: "addon", minDuration: 1 },
      priceHistory: [],
      venueRules: shuffle(VENUE_RULES).slice(0, randInt(3, 5)),
      customVenueRules: [],
      safety: shuffle(SAFETY_OPTIONS).slice(0, randInt(3, 5)),
      safetyConsiderations: shuffle(SAFETY_CONSIDERATIONS).slice(0, randInt(2, 4)),
      checkIn: { isFlexible: false, start: "08:00", end: "18:00" },
      checkOut: { time: "20:00" },
      handoverDetails: "On-site manager meets client at main reception with access pass.",
      loadingDockDetails: "Rear service gate open for vendor setup 2 hours before booking.",
      entry: { requireProfilePhoto: false },
      status: spec.status,
      createdBy: owner._id,
      coOrganisers: coOrgIds,
      staff: staffIds,
      moderation: buildModeration(spec.mod, createdAt),
      munasabaVerification: buildMunasabaVerification(mvStatus, owner, createdAt, false),
      legalHold: { active: false, reason: "", placedAt: null, placedBy: null, releasedAt: null, releasedBy: null },
      performance: {
        views: randInt(100, 7200),
        clicks: randInt(30, 1800),
        wishlists: randInt(4, 240),
        reach: randInt(180, 11000),
        engagement: randInt(10, 620),
        messages: randInt(0, 40),
        pendingInquiries: randInt(0, 5),
        responseRate: randInt(70, 100),
        shares: randInt(4, 190),
        bookings: 0,
        revenue: 0,
      },
      createdAt,
      updatedAt: now,
    });
    venues.push(venueDoc);
    venueOccupied.set(String(venueDoc._id), new Set());
  }

  // Populate wishlists on ~400 active users
  const publicEvents = events.filter((e) => e.status === "LISTED");
  const publicVenues = venues.filter((v) => v.status === "LISTED");
  for (let i = 0; i < 400; i++) {
    const u = regularUsers[i];
    if (!u.isActive) continue;
    u.wishlistEvents = shuffle(publicEvents).slice(0, randInt(1, 4)).map((e) => e._id);
    u.wishlistEventCenters = shuffle(publicVenues).slice(0, randInt(0, 3)).map((v) => v._id);
  }

  /* -------------------- 6. EVENT TICKET TYPES (~1,400) -------------------- */
  const tiersByEvent = new Map();
  let tierIdx = 0;
  for (const ev of events) {
    if (ev.status === "IN_PROGRESS") continue;
    const tierCount = randInt(2, 3);
    const list = [];
    const basePrices = [300000, 500000, 750000, 1000000, 1500000, 2500000, 5000000]; // kobo
    for (let t = 0; t < tierCount; t++) {
      const isFree = t === 0 && chance(0.14);
      const isDonation = !isFree && t === tierCount - 1 && chance(0.08);
      const ticketType = isFree ? "FREE" : isDonation ? "DONATION" : "PAID";
      const priceCents = isFree ? 0 : isDonation ? 200000 : pick(basePrices) * (t === 0 ? 1 : t === 1 ? 2 : 3);
      const name =
        ticketType === "FREE"
          ? "Free Registration"
          : ticketType === "DONATION"
            ? "Supporter Pass"
            : t === 0
              ? "Early Bird"
              : t === 1
                ? "General Admission"
                : "VIP Table Pass";

      const tier = push("tickets", {
        _id: oid(`tier-${tierIdx++}`),
        eventId: ev._id,
        name,
        description: `${name} for ${ev.title}.`,
        additionalInstruction: "Valid for one entry. Present QR code at gate.",
        ticketType,
        totalQuantity: Math.max(50, Math.floor(ev.capacity / tierCount) + 40),
        soldQuantity: 0,
        perTransactionLimit: { min: 1, max: 10 },
        salesStartAt: ev.createdAt,
        salesEndAt: ev.schedule.to,
        currency: { code: "NGN", symbol: "₦" },
        commission: { percentage: ticketType === "FREE" ? 0 : 5, type: "ADD_ON" },
        ...(ticketType === "PAID" ? { price: { amountCents: priceCents } } : {}),
        ...(ticketType === "DONATION" ? { donationRange: { minCents: 100000, maxCents: 10000000 } } : {}),
        groupName: t === 2 ? "VIP" : "Standard",
        occurrence: 0,
        occurrenceHistory: [],
        createdAt: ev.createdAt,
        updatedAt: now,
      });
      list.push(tier);
    }
    tiersByEvent.set(String(ev._id), list);
  }

  /* -------------------- 7. EVENT BOOKINGS (~3,800) & USER EVENT TICKETS (~6,500) -------------------- */
  const buyersPool = [...regularUsers.filter((u) => u.isActive), ...eventStaffUsers.slice(0, 60)];
  const activeMerchants = merchants.filter((m) => m.merchantProfile.status === "ACTIVE");
  const eligibleEvents = events.filter((e) => !["IN_PROGRESS", "ACTION_REQUIRED"].includes(e.status));
  const usersById = new Map(allUsers.map((u) => [String(u._id), u]));

  let ebIdx = 0;
  let uetIdx = 0;
  const cancelledEventBookings = [];
  const redeemedTickets = [];
  const transferredTickets = [];
  const voidCandidateTickets = [];
  const payoutBookingsByEvent = new Map();
  const referralCandidateEventBookings = [];

  for (const ev of eligibleEvents) {
    const tiers = tiersByEvent.get(String(ev._id)) || [];
    if (tiers.length === 0) continue;
    const owner = usersById.get(String(ev.createdBy));
    const isVerifiedEvent = ev.munasabaVerification?.status === "VERIFIED";
    const orderCount =
      ev.status === "COMPLETED"
        ? randInt(6, 10)
        : ev.status === "LISTED"
          ? randInt(6, 10)
          : ev.status === "CANCELLED"
            ? randInt(4, 7)
            : randInt(2, 4);

    for (let j = 0; j < orderCount; j++) {
      const buyer = pick(buyersPool);
      const tier = pick(tiers);
      const qty = randInt(1, 2);
      const unitCents =
        tier.ticketType === "FREE"
          ? 0
          : tier.ticketType === "DONATION"
            ? 500000
            : tier.price.amountCents;
      const subtotal = unitCents * qty;
      const fee = unitCents === 0 ? 0 : Math.round(subtotal * 0.05);
      const feeMode = "PASS_TO_BUYER";
      const totalAmount = subtotal + fee;
      const organiserPayoutAmount = subtotal;

      const rChan = rng();
      const saleChannel =
        rChan < 0.76 ? "ONLINE" : rChan < 0.88 ? "MERCHANT" : rChan < 0.96 ? "MANUAL" : "COMP";
      const issuer =
        saleChannel === "MERCHANT"
          ? pick(activeMerchants)
          : saleChannel === "MANUAL" || saleChannel === "COMP"
            ? owner
            : null;
      const isWalkIn = saleChannel === "MERCHANT" && chance(0.45);
      const customerPaymentMethod =
        saleChannel === "MERCHANT" || saleChannel === "MANUAL"
          ? pick(["CASH", "POS", "TRANSFER", "OTHER"])
          : null;
      const paymentMethod =
        unitCents === 0 || saleChannel === "COMP"
          ? "FREE"
          : saleChannel === "MERCHANT" || saleChannel === "MANUAL"
            ? customerPaymentMethod === "CASH"
              ? "CASH"
              : customerPaymentMethod === "POS"
                ? "POS"
                : "TRANSFER"
            : chance(0.65)
              ? "CARD"
              : "TRANSFER";

      // Determine payment & booking status
      let paymentStatus = "COMPLETED";
      let bookingStatus = ev.status === "COMPLETED" ? "COMPLETED" : "ACTIVE";
      let refundObj;
      let paymentResolutionRequired = false;

      if (ev.status === "CANCELLED") {
        paymentStatus = unitCents === 0 ? "COMPLETED" : "REFUNDED";
        bookingStatus = "CANCELLED";
        if (unitCents > 0) {
          refundObj = {
            state: chance(0.05) ? "NEEDS_ATTENTION" : "PROCESSED",
            requestedAt: ev.lifecycle?.cancelledAt || now,
            amountMinor: totalAmount,
            providerId: `rf_seed_${ebIdx}`,
            attempts: 1,
          };
        }
      } else {
        const rs = rng();
        if (rs < 0.06 && unitCents > 0) {
          paymentStatus = "FAILED";
          bookingStatus = "CANCELLED";
        } else if (rs < 0.075 && unitCents > 0 && saleChannel === "ONLINE") {
          paymentStatus = "PENDING";
          bookingStatus = "ACTIVE";
          paymentResolutionRequired = true;
        }
      }

      // Booking date inside the event's sales window
      const earliest = ev.createdAt.getTime();
      const latest = Math.min(nowMs - 10 * 60_000, ev.schedule.to.getTime());
      const createdAt =
        latest > earliest
          ? new Date(earliest + Math.floor(rng() * (latest - earliest)))
          : new Date(Math.min(nowMs, earliest));

      const bookingId = oid(`ev-booking-${ebIdx}`);
      const paymentReference = refCode("PAYE", `ev-booking-${ebIdx}`);
      const invoiceNumber = refCode("INVE", `ev-booking-${ebIdx}`);

      const bookingDoc = push("eventbookings", {
        _id: bookingId,
        occurrence: 0,
        eventId: ev._id,
        buyer: buyer._id,
        guestDetails: {
          fullName: `${buyer.firstName} ${buyer.surname}`,
          phoneNumber: buyer.phoneNumber,
          email: buyer.email,
        },
        items: [
          {
            ticketId: tier._id,
            name: tier.name,
            quantity: qty,
            pricePerUnit: unitCents,
            totalPrice: subtotal,
            subtotalAmount: subtotal,
            feeMode,
            feeAmount: fee,
            buyerFeeAmount: fee,
            organiserFeeAmount: 0,
          },
        ],
        subtotalAmount: subtotal,
        platformFeeAmount: fee,
        buyerFeeAmount: fee,
        organiserFeeAmount: 0,
        organiserPayoutAmount,
        feePercentage: unitCents === 0 ? 0 : 5,
        feeMode,
        fixedFeeAmount: 0,
        totalAmount,
        currency: "NGN",
        referralQualifiedAt: paymentStatus === "COMPLETED" ? createdAt : null,
        referralPaymentAt: paymentStatus === "COMPLETED" ? createdAt : null,
        paymentStatus,
        paymentMethod,
        saleChannel,
        walkInBuyer: isWalkIn,
        issuedBy: issuer ? issuer._id : null,
        recipientUser: isWalkIn ? null : buyer._id,
        payerEmail: buyer.email,
        customerPaymentMethod,
        settlementSource: unitCents === 0 || saleChannel === "COMP" ? "FREE" : "GATEWAY",
        settlementModel:
          unitCents === 0 || saleChannel === "COMP"
            ? "NONE"
            : isVerifiedEvent
              ? "SPLIT"
              : "ESCROW",
        verificationTierSnapshot: isVerifiedEvent ? "MUNASABA_VERIFIED" : "STANDARD_KYC",
        ...(refundObj ? { refund: refundObj } : {}),
        paymentResolutionRequired,
        ...(paymentResolutionRequired
          ? {
              paymentResolution: {
                owner: pick(financePool)._id,
                claimedAt: pastDate(nowMs, 0, 5, 0.8),
                notes: "Awaiting bank transfer confirmation from payment provider.",
              },
            }
          : {}),
        inventoryReserved: paymentStatus !== "FAILED",
        paymentReference,
        invoiceNumber,
        status: bookingStatus,
        legalHold: { active: false, reason: "", placedAt: null, placedBy: null, releasedAt: null, releasedBy: null },
        createdAt,
        updatedAt: createdAt,
      });

      ebIdx++;

      if (paymentStatus === "FAILED" || paymentResolutionRequired) continue;

      if (paymentStatus === "COMPLETED" && subtotal > 0) {
        ev.performance.ticketSales += qty;
        ev.performance.revenue += Math.round(organiserPayoutAmount / 100); // major NGN
        tier.soldQuantity += qty;
        if (!payoutBookingsByEvent.has(String(ev._id))) payoutBookingsByEvent.set(String(ev._id), []);
        payoutBookingsByEvent.get(String(ev._id)).push(bookingDoc);
        if (buyer.referredBy && fee > 0) {
          referralCandidateEventBookings.push({ booking: bookingDoc, event: ev, buyer });
        }
      } else if (paymentStatus === "REFUNDED") {
        tier.soldQuantity += qty;
        cancelledEventBookings.push({ booking: bookingDoc, event: ev, buyer });
      }

      // Issue individual UserEventTickets
      for (let t = 0; t < qty; t++) {
        const ticketId = oid(`ue-ticket-${uetIdx}`);
        const ticketNumber = refCode("MNB", `ue-ticket-${uetIdx}`);
        let tStatus = "UNREDEEMED";
        let invalidatedReason = null;
        let invalidatedAt = null;
        let redeemedAt = null;
        let redeemedBy = null;
        let checkIn = { isCheckedIn: false };
        const checkInHistory = [];

        const scanner = ev.staff?.length ? pick(ev.staff) : owner._id;
        const scannerUser = usersById.get(String(scanner)) || owner;

        if (ev.status === "CANCELLED") {
          tStatus = "CANCELLED";
          invalidatedReason = "EVENT_CANCELLED";
          invalidatedAt = ev.lifecycle?.cancelledAt || ev.schedule.from;
        } else if (ev.status === "COMPLETED") {
          if (chance(0.8)) {
            tStatus = "REDEEMED";
            redeemedAt = new Date(ev.schedule.from.getTime() + randInt(0, 120) * 60_000);
            redeemedBy = scanner;
            const method = chance(0.82) ? "QR" : "MANUAL";
            checkIn = { isCheckedIn: true, checkedInAt: redeemedAt, checkedInBy: scanner, method };
            checkInHistory.push({
              action: "CHECKED_IN",
              actor: scanner,
              actorRole: ev.staff?.length ? "STAFF" : "ORGANISER",
              actorSnapshot: { name: `${scannerUser.firstName} ${scannerUser.surname}`, email: scannerUser.email, role: "STAFF" },
              method,
              reason: "",
              at: redeemedAt,
            });
            // Some tickets have uncheck-in + re-check-in audit trail
            if (redeemedTickets.length < 40 && chance(0.03)) {
              const undoAt = new Date(redeemedAt.getTime() + 5 * 60_000);
              const reAt = new Date(redeemedAt.getTime() + 18 * 60_000);
              checkInHistory.push({
                action: "UNCHECKED_IN", actor: scanner, actorRole: "STAFF",
                actorSnapshot: { name: `${scannerUser.firstName} ${scannerUser.surname}`, email: scannerUser.email, role: "STAFF" },
                method: "MANUAL", reason: "Guest stepped out before re-entry.", previousCheckedInAt: redeemedAt, previousCheckedInBy: scanner, at: undoAt,
              });
              checkInHistory.push({
                action: "CHECKED_IN", actor: scanner, actorRole: "STAFF",
                actorSnapshot: { name: `${scannerUser.firstName} ${scannerUser.surname}`, email: scannerUser.email, role: "STAFF" },
                method: "QR", reason: "", at: reAt,
              });
            }
          } else {
            tStatus = "EXPIRED";
            invalidatedReason = "EVENT_COMPLETED";
            invalidatedAt = ev.schedule.to;
          }
        } else if (ev.status === "LISTED" && ev.schedule.from.getTime() < nowMs) {
          // Ongoing live event: mix of redeemed and unredeemed
          if (chance(0.55)) {
            tStatus = "REDEEMED";
            redeemedAt = new Date(Math.min(nowMs, ev.schedule.from.getTime() + randInt(5, 90) * 60_000));
            redeemedBy = scanner;
            checkIn = { isCheckedIn: true, checkedInAt: redeemedAt, checkedInBy: scanner, method: "QR" };
            checkInHistory.push({
              action: "CHECKED_IN", actor: scanner, actorRole: "STAFF",
              actorSnapshot: { name: `${scannerUser.firstName} ${scannerUser.surname}`, email: scannerUser.email, role: "STAFF" },
              method: "QR", reason: "", at: redeemedAt,
            });
          }
        } else if (ev.status === "LISTED" && voidCandidateTickets.length < 35 && chance(0.015)) {
          // Candidates for TicketVoidReview
          tStatus = "CANCELLED";
          invalidatedReason = "STAFF_CANCELLED";
          invalidatedAt = pastDate(nowMs, 1, 20, 0.7);
        }

        const transferHistory = [];
        let ticketOwner = buyer._id;
        if (tStatus === "UNREDEEMED" && transferredTickets.length < 110 && chance(0.06)) {
          const recipient = pick(buyersPool.filter((u) => String(u._id) !== String(buyer._id)));
          const transferredAt = new Date(Math.min(nowMs, createdAt.getTime() + randInt(1, 5) * DAY));
          transferHistory.push({
            fromUser: buyer._id,
            toUser: recipient._id,
            transferredAt,
            previousTicketNumber: refCode("MNB", `old-ue-${uetIdx}`),
            previousQrHash: crypto.randomBytes(6).toString("hex"),
          });
          ticketOwner = recipient._id;
          transferredTickets.push({ ticketId, from: buyer._id, to: recipient._id, transferredAt, category: "USER_EVENT" });
        }

        const ticketDoc = push("usereventtickets", {
          _id: ticketId,
          occurrence: 0,
          bookingId,
          eventId: ev._id,
          ticketTypeId: tier._id,
          owner: ticketOwner,
          guestDetails: {
            fullName: `${buyer.firstName} ${buyer.surname}`,
            email: buyer.email,
            phoneNumber: buyer.phoneNumber,
          },
          saleChannel,
          walkInBuyer: isWalkIn,
          issuedBy: issuer ? issuer._id : null,
          ticketName: tier.name,
          ticketNumber,
          qrPayload: generateQRPayload(ticketNumber, ev._id, "EVENT"),
          status: tStatus,
          invalidatedReason,
          invalidatedAt,
          refundHold: invalidatedReason === "STAFF_CANCELLED",
          validSchedule: { from: ev.schedule.from, to: ev.schedule.to },
          occurrenceHistory: [],
          redeemedAt,
          redeemedBy,
          checkIn,
          checkInHistory,
          eventSnapshot: {
            title: ev.title,
            shortDescription: ev.shortDescription,
            coverImage: ev.images[0]?.url || null,
            eventType: ev.eventType,
            organiser: { name: `${owner.firstName} ${owner.surname}`, email: owner.email, phoneNumber: owner.phoneNumber },
            location: ev.location,
            schedule: { startDate: ev.schedule.from, endDate: ev.schedule.to },
            arrivalGuide: ev.arrivalGuide,
          },
          ticketSnapshot: {
            name: tier.name,
            description: tier.description,
            additionalInstruction: tier.additionalInstruction,
            ticketType: tier.ticketType,
            price: { amount: Math.round(unitCents / 100), currency: "NGN", symbol: "₦" },
          },
          transferHistory,
          createdAt,
          updatedAt: redeemedAt || invalidatedAt || createdAt,
        });

        if (tStatus === "REDEEMED") redeemedTickets.push({ ticket: ticketDoc, event: ev });
        if (invalidatedReason === "STAFF_CANCELLED") voidCandidateTickets.push({ ticket: ticketDoc, event: ev, owner });
        uetIdx++;
      }
    }
  }

  // Add SCAN_REJECTED history entries on 30 redeemed tickets
  for (let i = 0; i < Math.min(30, redeemedTickets.length); i++) {
    const { ticket } = redeemedTickets[i];
    ticket.checkInHistory.push({
      action: "SCAN_REJECTED",
      actor: ticket.redeemedBy,
      actorRole: "STAFF",
      actorSnapshot: { name: "Gate Scanner", email: "", role: "STAFF" },
      method: "QR",
      reason: "Duplicate scan attempt — ticket already redeemed.",
      at: new Date((ticket.redeemedAt?.getTime() || nowMs) + 12 * 60_000),
    });
  }

  /* -------------------- 8. EVENT CENTER BOOKINGS (~2,200) -------------------- */
  const eligibleVenues = venues.filter((v) => !["IN_PROGRESS", "ACTION_REQUIRED"].includes(v.status));
  let vbIdx = 0;
  const completedVenueBookings = [];
  const cancelledVenueBookings = [];
  const referralCandidateVenueBookings = [];
  const venuePayoutCandidates = [];
  const venueTransferRequests = [];

  for (const venue of eligibleVenues) {
    const occupied = venueOccupied.get(String(venue._id));
    const unit = venue.basePrice.unit;
    const owner = usersById.get(String(venue.createdBy));
    const targetCount = venue.status === "LISTED" ? randInt(6, 9) : randInt(2, 5);

    for (let j = 0; j < targetCount; j++) {
      const isPast = j < Math.ceil(targetCount * 0.6);
      const offsetDays = isPast ? -randInt(2, 1020) : randInt(1, 160);
      const slotDate = addDays(today, offsetDays);
      let slot, key;
      if (unit === "hour") {
        const startHr = randInt(8, 18);
        const startTime = `${String(startHr).padStart(2, "0")}:00`;
        const endTime = `${String(startHr + 1).padStart(2, "0")}:00`;
        key = `${slotDate.toISOString().slice(0, 10)}T${startTime}`;
        slot = { date: slotDate, startTime, endTime };
      } else {
        key = slotDate.toISOString().slice(0, 10);
        slot = { date: slotDate };
      }
      if (occupied.has(key)) continue;
      occupied.add(key);

      const buyer = pick(buyersPool);
      const bookingMode = venue.bookingSettings;
      const subtotal = venue.basePrice.amount; // major NGN
      const fee = Math.round(subtotal * 0.05);
      const total = subtotal + fee;
      const rChan = rng();
      const saleChannel = rChan < 0.8 ? "ONLINE" : rChan < 0.92 ? "MERCHANT" : "MANUAL";
      const issuer =
        saleChannel === "MERCHANT" ? pick(activeMerchants) : saleChannel === "MANUAL" ? owner : null;
      const customerPaymentMethod =
        saleChannel !== "ONLINE" ? pick(["CASH", "POS", "TRANSFER", "OTHER"]) : null;

      let status, paymentStatus = "COMPLETED";
      let cancellation;
      let refundObj;
      let reviewDeadline;
      let reviewedAt;
      const createdAt = isPast
        ? new Date(Math.max(venue.createdAt.getTime(), slotDate.getTime() - randInt(5, 25) * DAY))
        : pastDate(nowMs, 1, 30, 0.82);

      const rCancel = rng();
      if (rCancel < 0.14) {
        status = "CANCELLED";
        paymentStatus = "REFUNDED";
        const cancelAt = new Date(Math.min(nowMs, createdAt.getTime() + randInt(1, 5) * DAY));
        cancellation = {
          at: cancelAt,
          actor: chance(0.6) ? buyer._id : owner._id,
          mode: chance(0.75) ? "cancel" : "decline",
          reason: "Schedule changed by client.",
          refundMode: "DIRECT",
        };
        refundObj = {
          state: chance(0.06) ? "NEEDS_ATTENTION" : "PROCESSED",
          requestedAt: cancelAt,
          amountMinor: total * 100,
          providerId: `vrf_seed_${vbIdx}`,
          attempts: 1,
        };
      } else if (isPast) {
        status = "COMPLETED";
      } else if (bookingMode === "REVIEW") {
        if (j === targetCount - 1 && chance(0.35)) {
          status = "PENDING_REVIEW";
          reviewDeadline = new Date(nowMs + randInt(24, 72) * HOUR);
        } else {
          status = "CONFIRMED";
          reviewedAt = new Date(Math.min(nowMs, createdAt.getTime() + randInt(2, 24) * HOUR));
        }
      } else {
        status = "ACTIVE";
      }

      const bookingId = oid(`venue-booking-${vbIdx}`);
      const ticketNumber = refCode("MNS", `venue-booking-${vbIdx}`);
      const paymentReference = refCode("PAYV", `venue-booking-${vbIdx}`);
      const invoiceNumber = refCode("INVV", `venue-booking-${vbIdx}`);

      const isCheckedIn = status === "COMPLETED" && chance(0.85);
      const checkedInAt = isCheckedIn ? new Date(slotDate.getTime() + 9 * HOUR) : null;

      let rescheduleRequest;
      if (["ACTIVE", "CONFIRMED"].includes(status) && chance(0.08)) {
        const rrStatus = pick(["PENDING", "ACCEPTED", "DECLINED", "WITHDRAWN"]);
        const nextDate = addDays(slotDate, randInt(3, 14)).toISOString().slice(0, 10);
        rescheduleRequest = {
          id: `rr-${vbIdx}`,
          status: rrStatus,
          dates: [{ date: nextDate, ...(unit === "hour" ? { startTime: slot.startTime, endTime: slot.endTime } : {}) }],
          reason: "Need to shift event date by a few days.",
          requestedAt: pastDate(nowMs, 0, 10, 0.8),
          ...(rrStatus !== "PENDING" ? { resolvedAt: now, resolvedBy: owner._id, resolutionReason: rrStatus === "ACCEPTED" ? "New slot confirmed." : "Requested date unavailable." } : {}),
        };
      }

      const transferHistory = [];
      let bookingBuyer = buyer._id;
      if (["ACTIVE", "CONFIRMED"].includes(status) && venueTransferRequests.length < 40 && chance(0.06)) {
        const recipient = pick(buyersPool.filter((u) => String(u._id) !== String(buyer._id)));
        const tAt = new Date(Math.min(nowMs, createdAt.getTime() + DAY));
        transferHistory.push({
          fromUser: buyer._id,
          toUser: recipient._id,
          transferredAt: tAt,
          previousTicketNumber: refCode("MNS", `old-vb-${vbIdx}`),
          previousQrHash: crypto.randomBytes(6).toString("hex"),
        });
        bookingBuyer = recipient._id;
        venueTransferRequests.push({ ticketId: bookingId, from: buyer._id, to: recipient._id, transferredAt: tAt, category: "EVENT_CENTER" });
      }

      const isVerifiedVenue = venue.munasabaVerification?.status === "VERIFIED";
      const vbDoc = push("eventcentertickets", {
        _id: bookingId,
        buyer: bookingBuyer,
        guestDetails: {
          fullName: `${buyer.firstName} ${buyer.surname}`,
          phoneNumber: buyer.phoneNumber,
          email: buyer.email,
        },
        venueSnapshot: {
          venueName: venue.venueName,
          venueType: venue.venueType,
          venueSetting: venue.venueSetting,
          capacity: venue.capacity,
          coverImage: venue.images[0]?.url || null,
          location: venue.location,
          amenities: venue.amenities,
          checkIn: venue.checkIn,
          checkOut: venue.checkOut,
          timeZone: "Africa/Lagos",
          snapshotAt: createdAt,
        },
        bookingTimeZone: "Africa/Lagos",
        organiser: owner._id,
        eventCenter: venue._id,
        ...(rescheduleRequest ? { rescheduleRequest } : {}),
        selectedDates: [slot],
        bookingUnit: unit,
        duration: 1,
        totalPrice: { amount: total, currency: "NGN" },
        subtotalPrice: { amount: subtotal, currency: "NGN" },
        platformFeeAmount: fee,
        buyerFeeAmount: fee,
        organiserFeeAmount: 0,
        organiserPayoutAmount: subtotal,
        feePercentage: 5,
        feeMode: "PASS_TO_BUYER",
        referralQualifiedAt: paymentStatus === "COMPLETED" && status !== "PENDING_REVIEW" ? createdAt : null,
        referralPaymentAt: paymentStatus === "COMPLETED" ? createdAt : null,
        paymentStatus,
        saleChannel,
        issuedBy: issuer ? issuer._id : null,
        recipientUser: saleChannel === "MERCHANT" && chance(0.4) ? null : buyer._id,
        payerEmail: buyer.email,
        customerPaymentMethod,
        settlementSource: "GATEWAY",
        settlementModel: isVerifiedVenue ? "SPLIT" : "ESCROW",
        verificationTierSnapshot: isVerifiedVenue ? "MUNASABA_VERIFIED" : "STANDARD_KYC",
        ...(cancellation ? { cancellation } : {}),
        ...(refundObj ? { refund: refundObj } : {}),
        paymentResolutionRequired: false,
        inventoryReserved: status !== "CANCELLED",
        paymentReference,
        invoiceNumber,
        status,
        cancellationPolicy: venue.cancellationPolicy,
        rescheduleCount: rescheduleRequest?.status === "ACCEPTED" ? 1 : 0,
        bookingMode,
        ...(reviewDeadline ? { reviewDeadline } : {}),
        ...(reviewedAt ? { reviewedAt } : {}),
        ticketNumber,
        qrPayload: generateQRPayload(ticketNumber, venue._id, "EVENT_CENTER"),
        checkIn: isCheckedIn
          ? { isCheckedIn: true, proofVerified: true, checkedInAt, checkedInBy: owner._id, method: chance(0.8) ? "QR" : "MANUAL" }
          : { isCheckedIn: false, proofVerified: false },
        transferHistory,
        legalHold: { active: false, reason: "", placedAt: null, placedBy: null, releasedAt: null, releasedBy: null },
        createdAt,
        updatedAt: checkedInAt || createdAt,
      });

      if (status !== "CANCELLED") {
        const listKey = unit === "day" ? "unavailableDates" : "unavailableSlots";
        venue.availability[listKey].push({
          ...slot,
          type: "BOOKED",
          bookingId: String(bookingId),
          bookingUnit: unit,
          currency: "NGN",
          pendingCheckout: false,
        });
        venue.performance.bookings += 1;
        venue.performance.revenue += subtotal;
      }

      if (status === "COMPLETED") {
        completedVenueBookings.push({ booking: vbDoc, venue, buyer });
        if (venuePayoutCandidates.length < 500) venuePayoutCandidates.push({ booking: vbDoc, venue, owner });
      } else if (status === "CANCELLED") {
        cancelledVenueBookings.push({ booking: vbDoc, venue, buyer });
      }
      if (paymentStatus === "COMPLETED" && status !== "PENDING_REVIEW" && buyer.referredBy) {
        referralCandidateVenueBookings.push({ booking: vbDoc, venue, buyer });
      }
      vbIdx++;
    }

    // Add a few BLOCKED & MANUAL slots on listed venues
    if (venue.status === "LISTED" && chance(0.5)) {
      const bDate = addDays(today, randInt(170, 220));
      const key = unit === "hour" ? `${bDate.toISOString().slice(0, 10)}T10:00` : bDate.toISOString().slice(0, 10);
      if (!occupied.has(key)) {
        occupied.add(key);
        const entry = {
          date: bDate,
          ...(unit === "hour" ? { startTime: "10:00", endTime: "12:00" } : {}),
          type: chance(0.6) ? "BLOCKED" : "MANUAL",
          bookingUnit: unit,
          currency: "NGN",
        };
        if (entry.type === "MANUAL") {
          entry.clientName = "Offline Walk-in Client";
          entry.clientPhone = "+2348030001122";
          entry.clientEmail = "walkin@seed.munasaba.test";
          entry.totalPrice = venue.basePrice.amount;
          entry.depositAmount = Math.round(venue.basePrice.amount * 0.5);
          entry.paymentStatus = pick(["pending", "partially_paid", "paid"]);
        }
        venue.availability[unit === "day" ? "unavailableDates" : "unavailableSlots"].push(entry);
      }
    }
  }

  /* -------------------- 9. TICKET TRANSFER REQUESTS -------------------- */
  let trIdx = 0;
  for (const t of [...transferredTickets, ...venueTransferRequests]) {
    push("tickettransferrequests", {
      _id: oid(`transfer-${trIdx++}`),
      sender: t.from,
      recipient: t.to,
      ticketId: t.ticketId,
      ticketCategory: t.category,
      status: "ACCEPTED",
      respondedAt: t.transferredAt,
      createdAt: new Date(t.transferredAt.getTime() - 2 * HOUR),
      updatedAt: t.transferredAt,
    });
  }
  // Add PENDING, DECLINED, CANCELLED requests on unredeemed upcoming tickets
  const upcomingUnredeemed = docs.usereventtickets.filter((t) => t.status === "UNREDEEMED" && t.transferHistory.length === 0).slice(0, 45);
  for (let i = 0; i < upcomingUnredeemed.length; i++) {
    const tk = upcomingUnredeemed[i];
    const recip = pick(buyersPool.filter((u) => String(u._id) !== String(tk.owner)));
    const st = i < 15 ? "PENDING" : i < 30 ? "DECLINED" : "CANCELLED";
    const cAt = pastDate(nowMs, 0, 15, 0.8);
    push("tickettransferrequests", {
      _id: oid(`transfer-${trIdx++}`),
      sender: tk.owner,
      recipient: recip._id,
      ticketId: tk._id,
      ticketCategory: "USER_EVENT",
      status: st,
      respondedAt: st === "PENDING" ? null : new Date(Math.min(nowMs, cAt.getTime() + HOUR)),
      createdAt: cAt,
      updatedAt: st === "PENDING" ? cAt : new Date(Math.min(nowMs, cAt.getTime() + HOUR)),
    });
  }

  /* -------------------- 10. EVENT & VENUE PAYOUTS -------------------- */
  let epIdx = 0;
  const payoutStatusesEv = [
    ...Array(180).fill("SUCCESS"),
    ...Array(45).fill("HOLDING"),
    ...Array(12).fill("FROZEN"),
    ...Array(8).fill("NEEDS_ATTENTION"),
    ...Array(15).fill("CANCELLED"),
  ];
  for (const [eventIdStr, bookings] of payoutBookingsByEvent.entries()) {
    if (epIdx >= payoutStatusesEv.length) break;
    const ev = events.find((e) => String(e._id) === eventIdStr);
    const owner = usersById.get(String(ev.createdBy));
    const status = payoutStatusesEv[epIdx];
    const grossMinor = bookings.reduce((s, b) => s + b.subtotalAmount, 0);
    const feeMinor = bookings.reduce((s, b) => s + b.platformFeeAmount, 0);
    const amountMinor = Math.max(0, grossMinor - 0);
    if (amountMinor <= 0) continue;
    const fin = pick(financePool);
    const bank = owner.bankDetails || BANKS[0];
    const createdAt = pastDate(nowMs, 2, 720, 0.6);

    push("eventpayouts", {
      _id: oid(`ep-${epIdx}`),
      event: ev._id,
      occurrence: 0,
      organiser: owner._id,
      reference: refCode("EPOUT", `ep-${epIdx}`),
      amountMinor,
      grossMinor,
      platformFeeMinor: feeMinor,
      bookingCount: bookings.length,
      bookingIds: bookings.map((b) => b._id),
      currency: "NGN",
      destination: {
        bankName: bank.bankName,
        bankCode: bank.bankCode,
        accountName: bank.accountName || `${owner.firstName} ${owner.surname}`,
        accountNumber: bank.accountNumber || "0123456789",
      },
      status,
      releaseEligibleAt: status === "HOLDING" ? addDays(now, randInt(1, 7)) : createdAt,
      ...(status === "FROZEN" ? { frozenAt: now, frozenBy: fin._id, freezeReason: "Under review for open listing report." } : {}),
      ...(status === "NEEDS_ATTENTION" ? { lastError: "Recipient bank verification timed out." } : {}),
      ...(status === "SUCCESS" ? { settlementReference: refCode("SETL", `ep-${epIdx}`), settledAt: new Date(Math.min(nowMs, createdAt.getTime() + 2 * DAY)), settledBy: fin._id } : {}),
      attemptHistory: [],
      createdAt,
      updatedAt: now,
    });
    epIdx++;
  }

  let vpIdx = 0;
  const payoutStatusesV = [
    ...Array(380).fill("SUCCESS"),
    ...Array(70).fill("HOLDING"),
    ...Array(20).fill("FROZEN"),
    ...Array(15).fill("NEEDS_ATTENTION"),
    ...Array(15).fill("CANCELLED"),
  ];
  for (const cand of venuePayoutCandidates) {
    if (vpIdx >= payoutStatusesV.length) break;
    const status = payoutStatusesV[vpIdx];
    const fin = pick(financePool);
    const bank = cand.owner.bankDetails || BANKS[0];
    const createdAt = cand.booking.createdAt;
    push("venuepayouts", {
      _id: oid(`vp-${vpIdx}`),
      booking: cand.booking._id,
      organiser: cand.owner._id,
      reference: refCode("VPOUT", `vp-${vpIdx}`),
      amountMinor: cand.booking.organiserPayoutAmount * 100,
      currency: "NGN",
      destination: {
        bankName: bank.bankName,
        bankCode: bank.bankCode,
        accountName: bank.accountName || `${cand.owner.firstName} ${cand.owner.surname}`,
        accountNumber: bank.accountNumber || "0123456789",
      },
      status,
      holdReason: status === "HOLDING" ? "POST_CHECKIN_BUFFER" : null,
      checkedInAt: cand.booking.checkIn?.checkedInAt || null,
      releaseEligibleAt: status === "HOLDING" ? addDays(now, randInt(1, 5)) : createdAt,
      fallbackReleaseAt: status === "HOLDING" ? addDays(now, randInt(5, 10)) : null,
      ...(status === "FROZEN" ? { frozenAt: now, frozenBy: fin._id, freezeReason: "Refund dispute investigation." } : {}),
      ...(status === "NEEDS_ATTENTION" ? { lastError: "Invalid account name match." } : {}),
      ...(status === "SUCCESS" ? { settlementReference: refCode("VSETL", `vp-${vpIdx}`), settledAt: new Date(Math.min(nowMs, createdAt.getTime() + 2 * DAY)), settledBy: fin._id } : {}),
      attemptHistory: [],
      createdAt,
      updatedAt: now,
    });
    vpIdx++;
  }

  /* -------------------- 11. EVENT & VENUE REFUNDS -------------------- */
  const refundStatuses = [
    "CONFIRMED_BY_BUYER", "CONFIRMED_BY_BUYER", "CONFIRMED_BY_BUYER",
    "MARKED_PAID", "DUE_FROM_ORGANISER", "AWAITING_BUYER_DETAILS",
    "DISPUTED", "OVERDUE",
  ];

  let erIdx = 0;
  for (const item of cancelledEventBookings) {
    if (erIdx >= 220) break;
    const status = refundStatuses[erIdx % refundStatuses.length];
    const bank = pick(BANKS);
    const createdAt = item.booking.refund?.requestedAt || item.booking.createdAt;
    const dueAt = addDays(createdAt, 7);
    const hasDetails = status !== "AWAITING_BUYER_DETAILS";
    const mgmtActor = pick([...opsPool, ...financePool]);
    const mgmtStatus = status === "CONFIRMED_BY_BUYER" ? "RESOLVED" : status === "DISPUTED" ? "IN_REVIEW" : "OPEN";

    push("eventrefunds", {
      _id: oid(`er-${erIdx}`),
      eventId: item.event._id,
      bookingId: item.booking._id,
      originalBuyer: item.buyer._id,
      buyer: item.buyer._id,
      organiser: item.event.createdBy,
      amountMinor: item.booking.totalAmount,
      currency: "NGN",
      bankDetails: hasDetails
        ? { accountName: `${item.buyer.firstName} ${item.buyer.surname}`, accountNumber: "0123456789", bankCode: bank.bankCode, bankName: bank.bankName }
        : {},
      bankDetailsVersion: hasDetails ? 1 : 0,
      bankDetailsSubmittedAt: hasDetails ? new Date(createdAt.getTime() + HOUR) : undefined,
      status,
      dueAt,
      ...(status === "MARKED_PAID" || status === "CONFIRMED_BY_BUYER"
        ? { organiserReference: refCode("ERFD", `er-${erIdx}`), markedPaidAt: new Date(Math.min(nowMs, createdAt.getTime() + 2 * DAY)) }
        : {}),
      ...(status === "CONFIRMED_BY_BUYER" ? { confirmedAt: new Date(Math.min(nowMs, createdAt.getTime() + 3 * DAY)) } : {}),
      ...(status === "DISPUTED"
        ? {
            disputeReason: "Buyer states transfer has not reflected in bank account.",
            supportRequest: { reason: "Please help verify refund proof.", requestedAt: pastDate(nowMs, 1, 10, 0.8), status: "OPEN" },
          }
        : {}),
      managementCase: {
        status: mgmtStatus,
        assignedTo: mgmtActor._id,
        notes: [{ author: mgmtActor._id, body: `Refund case reviewed (${status}).`, createdAt: now }],
        ...(mgmtStatus === "RESOLVED" ? { resolution: "Confirmed settled by buyer.", resolvedAt: now, resolvedBy: mgmtActor._id } : {}),
      },
      createdAt,
      updatedAt: now,
    });
    erIdx++;
  }

  let vrIdx = 0;
  for (const item of cancelledVenueBookings) {
    if (vrIdx >= 140) break;
    const status = refundStatuses[vrIdx % refundStatuses.length];
    const bank = pick(BANKS);
    const createdAt = item.booking.cancellation?.at || item.booking.createdAt;
    const dueAt = addDays(createdAt, 7);
    const hasDetails = status !== "AWAITING_BUYER_DETAILS";
    const mgmtActor = pick([...opsPool, ...financePool]);
    const mgmtStatus = status === "CONFIRMED_BY_BUYER" ? "RESOLVED" : status === "DISPUTED" ? "IN_REVIEW" : "OPEN";
    const amountMinor = item.booking.totalPrice.amount * 100;

    push("eventcenterrefunds", {
      _id: oid(`vr-${vrIdx}`),
      resourceTitle: item.venue.venueName,
      eventCenterId: item.venue._id,
      bookingId: item.booking._id,
      ticketId: item.booking._id,
      originalBuyer: item.buyer._id,
      buyer: item.buyer._id,
      organiser: item.venue.createdBy,
      amountMinor,
      sentMinor: status === "MARKED_PAID" || status === "CONFIRMED_BY_BUYER" ? amountMinor : 0,
      confirmedMinor: status === "CONFIRMED_BY_BUYER" ? amountMinor : 0,
      installments: [],
      currency: "NGN",
      bankDetails: hasDetails
        ? { accountName: `${item.buyer.firstName} ${item.buyer.surname}`, accountNumber: "0987654321", bankCode: bank.bankCode, bankName: bank.bankName }
        : {},
      bankDetailsVersion: hasDetails ? 1 : 0,
      bankDetailsSubmittedAt: hasDetails ? new Date(createdAt.getTime() + HOUR) : undefined,
      status,
      dueAt,
      ...(status === "MARKED_PAID" || status === "CONFIRMED_BY_BUYER"
        ? { organiserReference: refCode("VRFD", `vr-${vrIdx}`), markedPaidAt: new Date(Math.min(nowMs, createdAt.getTime() + 2 * DAY)) }
        : {}),
      ...(status === "CONFIRMED_BY_BUYER" ? { confirmedAt: new Date(Math.min(nowMs, createdAt.getTime() + 3 * DAY)) } : {}),
      ...(status === "DISPUTED"
        ? {
            disputeReason: "Partial amount received; awaiting balance.",
            supportRequest: { reason: "Escalated for ops follow-up.", requestedAt: pastDate(nowMs, 1, 10, 0.8), status: "OPEN" },
          }
        : {}),
      managementCase: {
        status: mgmtStatus,
        assignedTo: mgmtActor._id,
        notes: [{ author: mgmtActor._id, body: `Venue refund case logged (${status}).`, createdAt: now }],
        ...(mgmtStatus === "RESOLVED" ? { resolution: "Closed after buyer confirmation.", resolvedAt: now, resolvedBy: mgmtActor._id } : {}),
      },
      createdAt,
      updatedAt: now,
    });
    vrIdx++;
  }

  /* -------------------- 12. TICKET VOID REVIEWS (~35) -------------------- */
  for (let i = 0; i < Math.min(35, voidCandidateTickets.length); i++) {
    const { ticket, event, owner } = voidCandidateTickets[i];
    const st = i < 12 ? "PENDING" : i < 27 ? "APPROVED" : "REJECTED";
    const fin = pick(financePool);
    push("ticketvoidreviews", {
      _id: oid(`void-${i}`),
      ticketId: ticket._id,
      eventId: event._id,
      holder: ticket.owner,
      requestedBy: owner._id,
      ticketNumber: ticket.ticketNumber,
      occurrence: 0,
      amountMinor: (ticket.ticketSnapshot?.price?.amount || 5000) * 100,
      currency: "NGN",
      status: st,
      reviewedBy: st === "PENDING" ? undefined : fin._id,
      reviewedAt: st === "PENDING" ? undefined : now,
      notes: st === "PENDING" ? "Pending finance verification." : st === "APPROVED" ? "Duplicate charge verified and void approved." : "Policy does not cover voluntary void.",
      heldAt: ticket.invalidatedAt || now,
      history: [{ status: st, at: now, actor: st === "PENDING" ? owner._id : fin._id }],
      createdAt: ticket.invalidatedAt || now,
      updatedAt: now,
    });
  }

  /* -------------------- 13. ORGANISER EXPENSES (~450) -------------------- */
  for (let i = 0; i < 450; i++) {
    const kind = i % 3 === 0 ? "Event" : i % 3 === 1 ? "EventCenter" : "General";
    const listing = kind === "Event" ? pick(events) : kind === "EventCenter" ? pick(venues) : null;
    const owner = listing ? usersById.get(String(listing.createdBy)) : pick(verifiedOrganisers);
    const incurredAt = pastDate(nowMs, 1, 950, 0.6);
    const category = pick(EXPENSE_CATEGORIES);
    const amountMinor = randInt(15, 450) * 100_000; // 15k - 450k NGN in kobo
    push("organiserexpenses", {
      _id: oid(`expense-${i}`),
      organiser: owner._id,
      listingType: kind,
      listingId: listing ? listing._id : null,
      listingTitle: listing ? (listing.title || listing.venueName) : "General Operations",
      title: `${category.replace(/_/g, " ").toLowerCase()} invoice #${i + 1}`,
      category,
      amountMinor,
      currency: "NGN",
      paymentMethod: pick(["CASH", "BANK_TRANSFER", "POS", "CARD", "OTHER"]),
      vendorName: `${pick(BUSINESS_PREFIXES)} Suppliers`,
      reference: refCode("EXP", `expense-${i}`),
      incurredAt,
      notes: "Operational expense recorded for accounting.",
      receiptUrl: "",
      recordedBy: owner._id,
      isDeleted: false,
      deletedAt: null,
      deletedBy: null,
      deletedReason: "",
      audit: [{ action: "CREATED", actor: owner._id, at: incurredAt, note: "Initial log" }],
      createdAt: incurredAt,
      updatedAt: incurredAt,
    });
  }

  /* -------------------- 14. REFERRAL EARNINGS & PAYOUTS -------------------- */
  const referralTotals = new Map(); // referrerId -> { total, user }
  const seenRefKeys = new Set();
  let reIdx = 0;
  for (const c of referralCandidateEventBookings) {
    if (reIdx >= 170) break;
    const key = `${c.booking.paymentReference}:${c.buyer.referredBy}:EVENT_TICKET`;
    if (seenRefKeys.has(key)) continue;
    seenRefKeys.add(key);
    const feeMajor = Math.max(50, Math.round(c.booking.platformFeeAmount / 100));
    const comm = Math.max(10, Number((feeMajor * 0.1).toFixed(2)));
    push("referralearnings", {
      _id: oid(`re-${reIdx++}`),
      referrer: c.buyer.referredBy,
      referredUser: c.buyer._id,
      sourceType: "EVENT_TICKET",
      eventId: c.event._id,
      eventCenterId: null,
      bookingId: c.booking._id,
      bookingReference: c.booking.paymentReference,
      totalAmount: Math.round(c.booking.totalAmount / 100),
      platformFeeAmount: feeMajor,
      commissionPercentage: 10,
      commissionAmount: comm,
      status: "COMPLETED",
      currency: "NGN",
      qualifiedAt: c.booking.createdAt,
      policyVersions: [],
      adjustments: [],
      notes: "Referral commission for ticket order.",
      createdAt: c.booking.createdAt,
      updatedAt: c.booking.createdAt,
    });
    referralTotals.set(String(c.buyer.referredBy), (referralTotals.get(String(c.buyer.referredBy)) || 0) + comm);
  }
  for (const c of referralCandidateVenueBookings) {
    if (reIdx >= 280) break;
    const key = `${c.booking.paymentReference}:${c.buyer.referredBy}:EVENT_CENTER_BOOKING`;
    if (seenRefKeys.has(key)) continue;
    seenRefKeys.add(key);
    const feeMajor = Math.max(100, c.booking.platformFeeAmount);
    const comm = Math.max(50, Number((feeMajor * 0.1).toFixed(2)));
    push("referralearnings", {
      _id: oid(`re-${reIdx++}`),
      referrer: c.buyer.referredBy,
      referredUser: c.buyer._id,
      sourceType: "EVENT_CENTER_BOOKING",
      eventId: null,
      eventCenterId: c.venue._id,
      bookingId: c.booking._id,
      bookingReference: c.booking.paymentReference,
      totalAmount: c.booking.totalPrice.amount,
      platformFeeAmount: feeMajor,
      commissionPercentage: 10,
      commissionAmount: comm,
      status: "COMPLETED",
      currency: "NGN",
      qualifiedAt: c.booking.createdAt,
      policyVersions: [],
      adjustments: [],
      notes: "Referral commission for venue booking.",
      createdAt: c.booking.createdAt,
      updatedAt: c.booking.createdAt,
    });
    referralTotals.set(String(c.buyer.referredBy), (referralTotals.get(String(c.buyer.referredBy)) || 0) + comm);
  }

  // Sync User.referralEarnings & seed ReferralPayouts (at most 1 REQUESTED per referrer)
  const referrersWithEarnings = [...referralTotals.entries()];
  const pendingRefPayoutUsed = new Set();
  for (let i = 0; i < referrersWithEarnings.length; i++) {
    const [rId, total] = referrersWithEarnings[i];
    const u = usersById.get(rId);
    if (u) u.referralEarnings = Number(total.toFixed(2));
  }
  let rpIdx = 0;
  for (const [rId, total] of referrersWithEarnings) {
    if (rpIdx >= 65) break;
    const u = usersById.get(rId);
    if (!u || total < 10) continue;
    const fin = pick(financePool);
    let status = rpIdx < 45 ? "PAID" : rpIdx < 57 ? "REQUESTED" : "REJECTED";
    if (status === "REQUESTED" && pendingRefPayoutUsed.has(rId)) status = "PAID";
    if (status === "REQUESTED") pendingRefPayoutUsed.add(rId);
    const createdAt = pastDate(nowMs, 2, 400, 0.65);
    const bank = u.bankDetails || BANKS[0];
    push("referralpayouts", {
      _id: oid(`rp-${rpIdx}`),
      referrer: u._id,
      amount: Number(Math.max(10, total * 0.5).toFixed(2)),
      currency: "NGN",
      status,
      requestedByRole: "USER",
      bankDetails: {
        bankName: bank.bankName,
        bankCode: bank.bankCode,
        accountName: bank.accountName || `${u.firstName} ${u.surname}`,
        accountNumber: bank.accountNumber || "0123456789",
      },
      settlementReference: status === "PAID" ? refCode("RFSET", `rp-${rpIdx}`) : "",
      notes: status === "REJECTED" ? "Bank name mismatch; please update bank details." : "Affiliate withdrawal request.",
      processedBy: status === "REQUESTED" ? null : fin._id,
      paidAt: status === "PAID" ? new Date(Math.min(nowMs, createdAt.getTime() + 2 * DAY)) : null,
      rejectedAt: status === "REJECTED" ? new Date(Math.min(nowMs, createdAt.getTime() + DAY)) : null,
      supportFlag: { isOpen: false, message: "", flaggedAt: null, resolvedAt: null, resolvedBy: null, resolution: "" },
      legalHold: { active: false, reason: "", placedAt: null, placedBy: null, releasedAt: null, releasedBy: null },
      createdAt,
      updatedAt: now,
    });
    rpIdx++;
  }

  /* -------------------- 15. LISTING REPORTS (~180) -------------------- */
  const reportStatuses = [
    ...Array(40).fill("OPEN"),
    ...Array(30).fill("INVESTIGATING"),
    ...Array(65).fill("ACTIONED"),
    ...Array(45).fill("DISMISSED"),
  ];
  for (let i = 0; i < 180; i++) {
    const isEvent = i < 110;
    const target = isEvent ? pick(events) : pick(venues);
    const reporter = pick(regularUsers);
    const reason = REPORT_REASONS[i % REPORT_REASONS.length];
    const status = reportStatuses[i];
    const mod = pick(modPool);
    const createdAt = pastDate(nowMs, 0, status === "OPEN" ? 30 : 850, 0.72);
    const reviewedAt = status === "OPEN" ? null : new Date(Math.min(nowMs, createdAt.getTime() + randInt(1, 5) * DAY));
    const history = [
      {
        status: "OPEN",
        previousStatus: "",
        actor: null,
        actorName: `${reporter.firstName} ${reporter.surname}`,
        adminNotes: "",
        resolutionAction: "",
        at: createdAt,
      },
    ];
    if (status !== "OPEN") {
      history.push({
        status,
        previousStatus: "OPEN",
        actor: mod._id,
        actorName: `${mod.firstName} ${mod.surname}`,
        adminNotes:
          status === "ACTIONED"
            ? "Verified claim and took moderation action."
            : status === "DISMISSED"
              ? "Insufficient evidence after contacting organiser."
              : "Reviewing supporting evidence from reporter.",
        resolutionAction:
          status === "ACTIONED" ? "Listing unlisted pending organiser remediation." : "",
        at: reviewedAt,
      });
    }
    push("listingreports", {
      _id: oid(`report-${i}`),
      reportNumber: `RPT-SEED-${String(i + 1).padStart(5, "0")}`,
      targetType: isEvent ? "Event" : "EventCenter",
      targetId: target._id,
      targetName: isEvent ? target.title : target.venueName,
      targetOwner: target.createdBy,
      managementLocation: target.managementLocation,
      reporter: reporter._id,
      reporterSnapshot: {
        name: `${reporter.firstName} ${reporter.surname}`,
        email: reporter.email,
        phone: reporter.phoneNumber,
        role: "Munasaba User",
      },
      sourceApp: chance(0.85) ? "CLIENT" : "MERCHANT",
      reasonCode: reason.reasonCode,
      reasonLabel: reason.reasonLabel,
      category: reason.category,
      severity: reason.severity,
      description: `User reported ${isEvent ? target.title : target.venueName}: ${reason.reasonLabel.toLowerCase()}.`,
      status,
      adminNotes: status === "OPEN" ? "" : history[history.length - 1].adminNotes,
      resolutionAction: history[history.length - 1].resolutionAction,
      reviewedBy: status === "OPEN" ? null : mod._id,
      reviewedAt,
      history,
      ipAddress: `105.112.${randInt(10, 240)}.${randInt(1, 250)}`,
      createdAt,
      updatedAt: reviewedAt || createdAt,
    });
  }

  /* -------------------- 16. VENUE REVIEWS (~380) -------------------- */
  const reviewSnippets = [
    "Clean hall, reliable generator power, and helpful staff.",
    "Great location and easy parking for all our guests.",
    "Handover was smooth and acoustics were solid.",
    "Space matched the photos closely. Would book again.",
    "Minor AC delay initially, resolved quickly by manager.",
    "Perfect venue for our corporate summit and networking.",
    "Security team was courteous and well organized.",
    "Good value for money in a central neighborhood.",
  ];
  const reviewWeights = [5, 5, 5, 5, 4, 4, 4, 3, 3, 2, 1];
  for (let i = 0; i < Math.min(380, completedVenueBookings.length); i++) {
    const { booking, venue, buyer } = completedVenueBookings[i];
    const st = i < 340 ? "APPROVED" : i < 365 ? "FLAGGED" : "HIDDEN";
    const mod = pick(modPool);
    const createdAt = new Date(Math.min(nowMs, booking.selectedDates[0].date.getTime() + randInt(1, 6) * DAY));
    push("venuereviews", {
      _id: oid(`review-${i}`),
      booking: booking._id,
      venue: venue._id,
      author: buyer._id,
      authorName: `${buyer.firstName} ${buyer.surname}`,
      rating: st === "HIDDEN" ? randInt(1, 2) : pick(reviewWeights),
      reviewText: pick(reviewSnippets),
      status: st,
      moderation: st === "APPROVED" ? [] : [{ actor: mod._id, status: st, at: now }],
      createdAt,
      updatedAt: now,
    });
  }

  /* -------------------- 17. TEAM INVITATIONS -------------------- */
  const staffInviteStatuses = ["ACCEPTED", "ACCEPTED", "ACCEPTED", "PENDING", "DECLINED", "LEFT", "REVOKED", "EXPIRED"];
  for (let i = 0; i < 240; i++) {
    const isEv = i % 2 === 0;
    const listing = isEv ? pick(events) : pick(venues);
    const staffUser = pick(eventStaffUsers);
    const status = staffInviteStatuses[i % staffInviteStatuses.length];
    const createdAt = pastDate(nowMs, 1, 600, 0.65);
    push("staffinvitations", {
      _id: oid(`sinv-${i}`),
      organiser: listing.createdBy,
      staffEmail: staffUser.email,
      staff: staffUser._id,
      listings: [{ listingId: listing._id, listingType: isEv ? "Event" : "EventCenter" }],
      permissions: shuffle(["SCAN_TICKET", "MANAGE_TICKETS", "MANAGE_BOOKINGS", "CUSTOMER_CARE"]).slice(0, randInt(1, 3)),
      status,
      acceptedAt: status === "ACCEPTED" || status === "LEFT" ? new Date(Math.min(nowMs, createdAt.getTime() + HOUR)) : null,
      revokedAt: status === "REVOKED" ? now : null,
      revokedBy: status === "REVOKED" ? listing.createdBy : null,
      leftAt: status === "LEFT" ? now : null,
      permissionHistory: [
        {
          action: "INVITED",
          permissions: ["SCAN_TICKET"],
          listings: [{ listingId: listing._id, listingType: isEv ? "Event" : "EventCenter" }],
          actor: listing.createdBy,
          actorRole: "ORGANISER",
          reason: "",
          at: createdAt,
        },
      ],
      expiresAt: addDays(status === "PENDING" ? now : createdAt, 7),
      createdAt,
      updatedAt: now,
    });
  }

  const coOrgStatuses = ["ACCEPTED", "ACCEPTED", "PENDING", "DECLINED", "REVOKED", "EXPIRED"];
  for (let i = 0; i < 110; i++) {
    const isEv = i % 2 === 0;
    const listing = isEv ? pick(events) : pick(venues);
    const co = pick(coOrgPool.filter((u) => String(u._id) !== String(listing.createdBy)));
    const status = coOrgStatuses[i % coOrgStatuses.length];
    const createdAt = pastDate(nowMs, 1, 600, 0.65);
    push("coorganiserinvitations", {
      _id: oid(`cinv-${i}`),
      host: listing.createdBy,
      coOrganiserEmail: co.email,
      coOrganiser: co._id,
      listings: [{ listingId: listing._id, listingType: isEv ? "Event" : "EventCenter" }],
      permissions: shuffle(["MANAGE_LISTING", "MANAGE_BOOKINGS", "VIEW_FINANCES", "SCAN_TICKET", "MANAGE_STAFF"]).slice(0, randInt(2, 4)),
      status,
      acceptedAt: status === "ACCEPTED" ? new Date(Math.min(nowMs, createdAt.getTime() + HOUR)) : null,
      revokedAt: status === "REVOKED" ? now : null,
      revokedBy: status === "REVOKED" ? listing.createdBy : null,
      leftAt: null,
      permissionHistory: [
        {
          action: "INVITED",
          permissions: ["MANAGE_LISTING", "MANAGE_BOOKINGS"],
          listings: [{ listingId: listing._id, listingType: isEv ? "Event" : "EventCenter" }],
          actor: listing.createdBy,
          actorRole: "ORGANISER",
          reason: "",
          at: createdAt,
        },
      ],
      createdAt,
      updatedAt: now,
    });
  }

  /* -------------------- 18. BROADCASTS & ADMIN AUDIT LOGS -------------------- */
  for (let i = 0; i < 18; i++) {
    const sender = i % 3 === 0 ? superAdmin : pick(opsPool);
    const createdAt = pastDate(nowMs, 5, 980, 0.6);
    push("adminbroadcasts", {
      _id: oid(`broadcast-${i}`),
      requestId: `seed-bcast-${i}`,
      sentBy: sender._id,
      title: `Platform Update #${i + 1}: ${pick(["Holiday Schedule", "Payout Window", "New QR Security", "Verification Policy", "Fee Reminder"])}`,
      message: "Important operational announcement from the Munasaba management team. Please review your dashboard for full details.",
      targetGroup: pick(["all", "organisers", "staff"]),
      priority: pick(["NORMAL", "NORMAL", "HIGH", "URGENT"]),
      status: "COMPLETED",
      recipientCount: randInt(120, 1000),
      sentCount: randInt(115, 990),
      pushCount: randInt(80, 700),
      completedAt: new Date(createdAt.getTime() + 60_000),
      createdAt,
      updatedAt: createdAt,
    });
  }

  const auditActions = [
    { action: "ADMIN_LOGIN", targetType: "Admin" },
    { action: "LISTING_MODERATION_APPROVED", targetType: "Event" },
    { action: "LISTING_MODERATION_UNLISTED", targetType: "EventCenter" },
    { action: "MUNASABA_VERIFICATION_APPROVED", targetType: "Event" },
    { action: "MUNASABA_VERIFICATION_MEETING_SCHEDULED", targetType: "EventCenter" },
    { action: "LISTING_REPORT_ACTIONED", targetType: "ListingReport" },
    { action: "LISTING_REPORT_DISMISSED", targetType: "ListingReport" },
    { action: "KYC_APPROVED", targetType: "IdentityVerification" },
    { action: "KYC_REJECTED", targetType: "IdentityVerification" },
    { action: "PAYOUT_SETTLED", targetType: "VenuePayout" },
    { action: "REFUND_CASE_RESOLVED", targetType: "EventRefund" },
    { action: "MERCHANT_STATUS_UPDATED", targetType: "User" },
    { action: "BROADCAST_SENT", targetType: "AdminBroadcast" },
    { action: "REVIEW_HIDDEN", targetType: "VenueReview" },
    { action: "STAFF_UPDATED", targetType: "Staff" },
  ];
  for (let i = 0; i < 600; i++) {
    const actor = pick(activeMgmtStaff);
    const spec = auditActions[i % auditActions.length];
    const createdAt = pastDate(nowMs, 0, 1050, 0.65);
    push("adminauditlogs", {
      _id: oid(`audit-${i}`),
      admin: actor._id,
      actorSnapshot: { name: `${actor.firstName} ${actor.surname}`, email: actor.email, roles: actor.roles },
      action: spec.action,
      targetType: spec.targetType,
      targetId: oid(`audit-tgt-${i}`),
      previousValue: null,
      newValue: { seeded: true },
      metadata: { source: NAMESPACE },
      ipAddress: `102.89.${randInt(1, 200)}.${randInt(1, 250)}`,
      userAgent: "EventMDB/1.0",
      createdAt,
    });
  }

  /* -------------------- 19. ACTIVITY LOGS & BOOKING HISTORIES -------------------- */
  for (let i = 0; i < 500; i++) {
    const ev = pick(events);
    const owner = usersById.get(String(ev.createdBy));
    push("eventactivities", {
      _id: oid(`eact-${i}`),
      event: ev._id,
      organiser: owner._id,
      action: pick(["EVENT_CREATED", "EVENT_UPDATED", "EVENT_PUBLISHED", "TICKET_CREATED", "TICKET_CHECKED_IN", "EXPENSE_LOGGED"]),
      performedBy: owner._id,
      actorRole: "ORGANISER",
      actorSnapshot: { name: `${owner.firstName} ${owner.surname}`, email: owner.email, role: "ORGANISER" },
      summary: `Recorded lifecycle event on ${ev.title}.`,
      currency: "NGN",
      createdAt: pastDate(nowMs, 0, 900, 0.65),
    });
  }
  for (let i = 0; i < 500; i++) {
    const vn = pick(venues);
    const owner = usersById.get(String(vn.createdBy));
    push("venueactivities", {
      _id: oid(`vact-${i}`),
      eventCenter: vn._id,
      organiser: owner._id,
      action: pick(["VENUE_CREATED", "VENUE_UPDATED", "VENUE_PUBLISHED", "BOOKING_ACCEPTED", "BOOKING_CHECKED_IN", "CALENDAR_DATES_BLOCKED"]),
      performedBy: owner._id,
      actorRole: "ORGANISER",
      actorSnapshot: { name: `${owner.firstName} ${owner.surname}`, email: owner.email, role: "ORGANISER" },
      summary: `Recorded activity on ${vn.venueName}.`,
      currency: "NGN",
      createdAt: pastDate(nowMs, 0, 900, 0.65),
    });
  }
  const sampleVenueBookings = docs.eventcentertickets.slice(0, 800);
  for (let i = 0; i < sampleVenueBookings.length; i++) {
    const vb = sampleVenueBookings[i];
    push("bookinghistories", {
      _id: oid(`bh-${i}`),
      eventCenter: vb.eventCenter,
      ticket: vb._id,
      bookingId: String(vb._id),
      bookingType: vb.saleChannel === "MANUAL" ? "MANUAL" : "PLATFORM",
      bookingUnit: vb.bookingUnit,
      action: vb.status === "CANCELLED" ? "CANCELLED" : vb.status === "COMPLETED" ? "COMPLETED" : "CREATED",
      performedBy: vb.organiser,
      actorRole: "ORGANISER",
      dates: vb.selectedDates,
      guestName: vb.guestDetails?.fullName || "Guest",
      totalPrice: vb.totalPrice,
      createdAt: vb.createdAt,
    });
  }
  for (let i = 0; i < 400; i++) {
    const tk = redeemedTickets[i % Math.max(1, redeemedTickets.length)];
    if (!tk) break;
    const st = usersById.get(String(tk.ticket.redeemedBy)) || pick(eventStaffUsers);
    push("staffactivities", {
      _id: oid(`sact-${i}`),
      staff: st._id,
      organiser: tk.event.createdBy,
      listingId: tk.event._id,
      listingType: "Event",
      actorRole: "STAFF",
      actorSnapshot: { name: `${st.firstName} ${st.surname}`, email: st.email, role: "STAFF" },
      action: i % 10 === 0 ? "SCAN_REJECTED" : i % 3 === 0 ? "CHECK_IN" : "SCAN",
      title: i % 10 === 0 ? "Duplicate QR scan blocked" : `Scanned ticket ${tk.ticket.ticketNumber}`,
      description: tk.event.title,
      metadata: { ticketId: String(tk.ticket._id), eventId: String(tk.event._id) },
      createdAt: tk.ticket.redeemedAt || pastDate(nowMs, 1, 500, 0.65),
    });
  }

  /* -------------------- 20. CONVERSATIONS & MESSAGES -------------------- */
  let msgIdx = 0;
  for (let i = 0; i < 150; i++) {
    const cType = i < 65 ? "Event" : i < 125 ? "EventCenter" : "Support";
    const guest = pick(regularUsers);
    const target = cType === "Event" ? pick(events) : cType === "EventCenter" ? pick(venues) : null;
    const hostId = target ? target.createdBy : pick(verifiedOrganisers)._id;
    const convId = oid(`conv-${i}`);
    const startedAt = pastDate(nowMs, 0, 500, 0.7);
    const msgCount = 3;
    let lastMsgId = null;

    for (let m = 0; m < msgCount; m++) {
      const mId = oid(`msg-${msgIdx++}`);
      const isGuest = m % 2 === 0;
      const at = new Date(Math.min(nowMs, startedAt.getTime() + m * 30 * 60_000));
      push("messages", {
        _id: mId,
        conversationId: convId,
        sender: isGuest ? guest._id : hostId,
        senderModel: "User",
        receiver: cType === "Support" && !isGuest ? guest._id : isGuest ? hostId : guest._id,
        content: isGuest
          ? "Hi, can you confirm parking availability and check-in timing?"
          : "Hello! Yes, parking is available on site and gates open 30 minutes early.",
        read: m < 2 || chance(0.6),
        contextType: cType,
        contextId: target ? target._id : null,
        createdAt: at,
        updatedAt: at,
      });
      lastMsgId = mId;
    }

    push("conversations", {
      _id: convId,
      participants: cType === "Support" ? [guest._id] : [guest._id, hostId],
      contextType: cType,
      contextId: target ? target._id : null,
      lastMessage: lastMsgId,
      unreadCount: {},
      isReplied: true,
      createdAt: startedAt,
      updatedAt: now,
    });
  }

  /* -------------------- 21. NOTIFICATIONS (~1,200) -------------------- */
  const notifTemplates = [
    { type: NOTIFICATION_TYPES.TICKET_PURCHASED, category: NOTIFICATION_CATEGORIES.TICKETS, role: "user", title: "Ticket Confirmed", msg: "Your QR ticket is ready in your wallet." },
    { type: NOTIFICATION_TYPES.EVENT_REMINDER_24H, category: NOTIFICATION_CATEGORIES.REMINDERS, role: "user", title: "Event Tomorrow", msg: "Your upcoming event starts in 24 hours." },
    { type: NOTIFICATION_TYPES.BOOKING_CONFIRMED, category: NOTIFICATION_CATEGORIES.BOOKINGS, role: "user", title: "Venue Booking Confirmed", msg: "Your venue reservation has been confirmed." },
    { type: NOTIFICATION_TYPES.BOOKING_CREATED, category: NOTIFICATION_CATEGORIES.BOOKINGS, role: "organiser", title: "New Ticket Sale", msg: "A new order was completed for your listing." },
    { type: NOTIFICATION_TYPES.REFERRAL_REWARD, category: NOTIFICATION_CATEGORIES.PROMOTIONS, role: "user", title: "Referral Reward Earned", msg: "You earned commission from a referred booking." },
    { type: NOTIFICATION_TYPES.KYC_APPROVED, category: NOTIFICATION_CATEGORIES.SYSTEM, role: "user", title: "Identity Verified", msg: "Your KYC verification has been approved." },
    { type: NOTIFICATION_TYPES.STAFF_INVITATION, category: NOTIFICATION_CATEGORIES.TEAM, role: "staff", title: "Staff Invitation", msg: "You were invited to join an event team." },
    { type: NOTIFICATION_TYPES.SYSTEM, category: NOTIFICATION_CATEGORIES.SYSTEM, role: "organiser", title: "Moderation Update", msg: "Your listing status has been updated by moderation." },
  ];
  for (let i = 0; i < 1200; i++) {
    const tpl = notifTemplates[i % notifTemplates.length];
    const recip = tpl.role === "organiser" ? pick(verifiedOrganisers) : tpl.role === "staff" ? pick(eventStaffUsers) : pick(regularUsers);
    const createdAt = pastDate(nowMs, 0, 400, 0.72);
    const isRead = chance(0.68);
    push("notifications", {
      _id: oid(`notif-${i}`),
      recipient: recip._id,
      sender: null,
      type: tpl.type,
      category: tpl.category,
      title: tpl.title,
      message: tpl.msg,
      referenceId: null,
      referenceType: null,
      data: { targetRole: tpl.role },
      priority: "normal",
      targetRole: tpl.role,
      isRead,
      readAt: isRead ? new Date(Math.min(nowMs, createdAt.getTime() + 2 * HOUR)) : null,
      channelsDelivered: [{ channel: "in_app", status: "SENT", sentAt: createdAt, error: null }],
      createdAt,
      updatedAt: createdAt,
    });
  }

  return docs;
}

/* ===================== VALIDATION ===================== */

async function validateDataset(docs) {
  // 1. Unique key checks in memory
  const assertUnique = (rows, keyFn, label) => {
    const seen = new Set();
    for (const r of rows) {
      const k = keyFn(r);
      if (k == null || k === "") continue;
      assert(!seen.has(k), `Duplicate ${label}: ${k}`);
      seen.add(k);
    }
  };

  assertUnique(docs.staffs, (d) => d.email, "staff email");
  assertUnique(docs.users, (d) => d.email, "user email");
  assertUnique(docs.users, (d) => d.referralCode, "user referralCode");
  assertUnique(docs.users, (d) => d.merchantProfile?.merchantCode, "merchantCode");
  assertUnique(docs.eventbookings, (d) => d.paymentReference, "eventBooking paymentReference");
  assertUnique(docs.eventbookings, (d) => d.invoiceNumber, "eventBooking invoiceNumber");
  assertUnique(docs.usereventtickets, (d) => d.ticketNumber, "ticketNumber");
  assertUnique(docs.eventcentertickets, (d) => d.ticketNumber, "venue ticketNumber");
  assertUnique(docs.eventcentertickets, (d) => d.paymentReference, "venue paymentReference");
  assertUnique(docs.eventcentertickets, (d) => d.invoiceNumber, "venue invoiceNumber");
  assertUnique(docs.eventpayouts, (d) => `${d.event}:${d.occurrence}:${d.currency}`, "eventPayout composite");
  assertUnique(docs.venuepayouts, (d) => String(d.booking), "venuePayout booking");
  assertUnique(docs.listingreports, (d) => d.reportNumber, "reportNumber");
  assertUnique(docs.venuereviews, (d) => String(d.booking), "venueReview booking");
  assertUnique(docs.ticketvoidreviews, (d) => String(d.ticketId), "ticketVoidReview ticketId");
  assertUnique(docs.referralearnings, (d) => `${d.bookingReference}:${d.referrer}:${d.sourceType}`, "referralEarning composite");
  assertUnique(
    docs.referralpayouts.filter((d) => d.status === "REQUESTED"),
    (d) => String(d.referrer),
    "referralPayout requested-per-referrer",
  );

  // 2. Validate QR payloads (sample 300 event tickets + 200 venue bookings + all first 25)
  for (const t of docs.usereventtickets.slice(0, 300)) {
    assert(verifyQRPayload(t.qrPayload).valid, `Invalid event ticket QR: ${t.ticketNumber}`);
  }
  for (const b of docs.eventcentertickets.slice(0, 200)) {
    assert(verifyQRPayload(b.qrPayload).valid, `Invalid venue booking QR: ${b.ticketNumber}`);
  }

  // 3. Validate Mongoose schemas on full small collections and stratified samples on large collections
  for (const [col, Model] of COLLECTIONS) {
    const rows = docs[col];
    const sample =
      rows.length <= 250
        ? rows
        : [
            ...rows.slice(0, 60),
            ...rows.filter((_, idx) => idx % Math.max(1, Math.floor(rows.length / 80)) === 0),
          ];
    for (const raw of sample) {
      const m = new Model(raw);
      await m.validate();
    }
  }

  // 4. Verify zero _id collisions against DB
  for (const [col, Model] of COLLECTIONS) {
    const ids = docs[col].map((d) => d._id);
    for (let i = 0; i < ids.length; i += 2000) {
      const existing = await Model.collection.countDocuments({ _id: { $in: ids.slice(i, i + 2000) } });
      assert.equal(existing, 0, `ID collision detected in ${col} (${existing} existing).`);
    }
  }
}

/* ===================== INSERT / CLEAN / VERIFY ===================== */

async function insertChunked(Model, rows) {
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const chunk = rows.slice(i, i + BATCH_SIZE);
    await Model.collection.insertMany(chunk, { ordered: true });
  }
}

async function runClean() {
  const receipts = mongoose.connection.collection("development_seed_runs");
  const receipt = await receipts.findOne({ _id: NAMESPACE });
  if (!receipt) {
    console.log(JSON.stringify({ cleaned: false, reason: "No receipt found for " + NAMESPACE }, null, 2));
    return;
  }
  const deleted = {};
  for (const [col, Model] of COLLECTIONS) {
    const ids = (receipt.idRanges?.[col] || []).map((hex) => new mongoose.Types.ObjectId(hex));
    let totalDeleted = 0;
    for (let i = 0; i < ids.length; i += 2000) {
      const res = await Model.collection.deleteMany({ _id: { $in: ids.slice(i, i + 2000) } });
      totalDeleted += res.deletedCount || 0;
    }
    deleted[col] = totalDeleted;
  }
  await receipts.deleteOne({ _id: NAMESPACE });
  console.log(JSON.stringify({ cleaned: true, deleted }, null, 2));
}

async function runVerify() {
  const db = mongoose.connection.db;
  const receipts = db.collection("development_seed_runs");
  const receipt = await receipts.findOne({ _id: NAMESPACE });
  assert(receipt, "Seed receipt missing; run with --apply first.");

  const summary = {
    users: {
      total: await db.collection("users").countDocuments({ email: /@seed\.munasaba\.test$/ }),
      organisers: await db.collection("users").countDocuments({ email: /@seed\.munasaba\.test$/, roles: "organiser" }),
      verifiedOrganisers: await db.collection("users").countDocuments({ email: /@seed\.munasaba\.test$/, roles: "organiser", isIdentityVerified: true }),
      staff: await db.collection("users").countDocuments({ email: /@seed\.munasaba\.test$/, roles: "staff" }),
      merchants: await db.collection("users").countDocuments({ email: /@seed\.munasaba\.test$/, roles: "merchant" }),
    },
    managementStaff: await db.collection("staffs").countDocuments({ email: /@seed\.munasaba\.test$/ }),
    eventsByStatus: Object.fromEntries(
      (await db.collection("events").aggregate([
        { $match: { _id: { $in: (receipt.idRanges.events || []).map((h) => new mongoose.Types.ObjectId(h)) } } },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]).toArray()).map((r) => [r._id, r.count]),
    ),
    venuesByStatus: Object.fromEntries(
      (await db.collection("eventcenters").aggregate([
        { $match: { _id: { $in: (receipt.idRanges.eventcenters || []).map((h) => new mongoose.Types.ObjectId(h)) } } },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]).toArray()).map((r) => [r._id, r.count]),
    ),
    ticketsByStatus: Object.fromEntries(
      (await db.collection("usereventtickets").aggregate([
        { $match: { _id: { $in: (receipt.idRanges.usereventtickets || []).map((h) => new mongoose.Types.ObjectId(h)) } } },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]).toArray()).map((r) => [r._id, r.count]),
    ),
    eventModeration: Object.fromEntries(
      (await db.collection("events").aggregate([
        { $match: { _id: { $in: (receipt.idRanges.events || []).map((h) => new mongoose.Types.ObjectId(h)) } } },
        { $group: { _id: "$moderation.status", count: { $sum: 1 } } },
      ]).toArray()).map((r) => [r._id, r.count]),
    ),
    munasabaVerifiedEvents: await db.collection("events").countDocuments({
      _id: { $in: (receipt.idRanges.events || []).map((h) => new mongoose.Types.ObjectId(h)) },
      "munasabaVerification.status": "VERIFIED",
    }),
    munasabaVerifiedVenues: await db.collection("eventcenters").countDocuments({
      _id: { $in: (receipt.idRanges.eventcenters || []).map((h) => new mongoose.Types.ObjectId(h)) },
      "munasabaVerification.status": "VERIFIED",
    }),
    reports: await db.collection("listingreports").countDocuments({ reportNumber: /^RPT-SEED-/ }),
    merchantEventOrders: await db.collection("eventbookings").countDocuments({ saleChannel: "MERCHANT", paymentReference: /^PAYE-/ }),
    merchantVenueBookings: await db.collection("eventcentertickets").countDocuments({ saleChannel: "MERCHANT", paymentReference: /^PAYV-/ }),
    preExistingUsersIntact: await db.collection("users").countDocuments({
      email: { $in: ["ahmadlawal020@gmail.com", "b@b.com", "mmmahmad917@gmail.com"] },
    }),
    preExistingStaffIntact: await db.collection("staffs").countDocuments({
      email: { $in: ["a@a.com", "ahmadlawal020@gmail.com", "ameenu91539@gmail.com"] },
    }),
    sampleLogins: {
      password: SEED_PASSWORD,
      superAdmin: "admin.super_admin.1@seed.munasaba.test",
      moderatorGlobal: "admin.moderator.1@seed.munasaba.test",
      moderatorScoped: "admin.moderator.3@seed.munasaba.test",
      financeAdmin: "admin.finance_admin.1@seed.munasaba.test",
      organiserVerified: "organiser.0001@seed.munasaba.test",
      staff: "staff.0181@seed.munasaba.test",
      merchant: "merchant.0301@seed.munasaba.test",
      user: "user.0381@seed.munasaba.test",
    },
  };

  assert.equal(summary.users.total, 1000, "Expected 1000 seeded users.");
  assert.equal(summary.managementStaff, 15, "Expected 15 seeded management staff.");
  assert.equal(summary.preExistingUsersIntact, 3, "Pre-existing users altered!");
  assert.equal(summary.preExistingStaffIntact, 3, "Pre-existing staff altered!");
  console.log(JSON.stringify({ verified: true, database: mongoose.connection.name, summary }, null, 2));
}

async function runRefreshImages() {
  const db = mongoose.connection.db;
  const receipts = db.collection("development_seed_runs");
  const receipt = await receipts.findOne({ _id: NAMESPACE });
  assert(receipt, "Seed receipt missing; run with --apply first.");

  const eventIds = (receipt.idRanges?.events || []).map((h) => new mongoose.Types.ObjectId(h));
  const venueIds = (receipt.idRanges?.eventcenters || []).map((h) => new mongoose.Types.ObjectId(h));
  const ueTicketIds = (receipt.idRanges?.usereventtickets || []).map((h) => new mongoose.Types.ObjectId(h));
  const vcTicketIds = (receipt.idRanges?.eventcentertickets || []).map((h) => new mongoose.Types.ObjectId(h));

  const seededEvents = await db
    .collection("events")
    .find({ _id: { $in: eventIds } })
    .project({ _id: 1, eventType: 1, title: 1 })
    .toArray();
  const seededVenues = await db
    .collection("eventcenters")
    .find({ _id: { $in: venueIds } })
    .project({ _id: 1, venueType: 1, venueName: 1 })
    .toArray();

  const eventOps = [];
  const eventCoverMap = new Map();
  for (let i = 0; i < seededEvents.length; i++) {
    const ev = seededEvents[i];
    const imgs = makeImages(ev.eventType, EVENT_TYPE_IMAGES[ev.eventType], i, 3);
    eventCoverMap.set(String(ev._id), imgs[0].url);
    eventOps.push({
      updateOne: {
        filter: { _id: ev._id },
        update: { $set: { images: imgs } },
      },
    });
  }

  const venueOps = [];
  const venueCoverMap = new Map();
  for (let i = 0; i < seededVenues.length; i++) {
    const vn = seededVenues[i];
    const imgs = makeImages(vn.venueType, VENUE_TYPE_IMAGES[vn.venueType], i, 3);
    venueCoverMap.set(String(vn._id), imgs[0].url);
    venueOps.push({
      updateOne: {
        filter: { _id: vn._id },
        update: { $set: { images: imgs } },
      },
    });
  }

  if (eventOps.length) await db.collection("events").bulkWrite(eventOps);
  if (venueOps.length) await db.collection("eventcenters").bulkWrite(venueOps);

  const ueTicketOps = [...eventCoverMap.entries()].map(([evId, coverUrl]) => ({
    updateMany: {
      filter: { eventId: new mongoose.Types.ObjectId(evId) },
      update: { $set: { "eventSnapshot.coverImage": coverUrl } },
    },
  }));
  const vcTicketOps = [...venueCoverMap.entries()].map(([vnId, coverUrl]) => ({
    updateMany: {
      filter: { eventCenter: new mongoose.Types.ObjectId(vnId) },
      update: { $set: { "venueSnapshot.coverImage": coverUrl } },
    },
  }));

  let ueUpdated = 0;
  let vcUpdated = 0;
  for (let i = 0; i < ueTicketOps.length; i += 200) {
    const res = await db.collection("usereventtickets").bulkWrite(ueTicketOps.slice(i, i + 200));
    ueUpdated += res.modifiedCount || 0;
  }
  for (let i = 0; i < vcTicketOps.length; i += 200) {
    const res = await db.collection("eventcentertickets").bulkWrite(vcTicketOps.slice(i, i + 200));
    vcUpdated += res.modifiedCount || 0;
  }

  const seededEventsCloudinary = await db.collection("events").countDocuments({
    _id: { $in: eventIds },
    "images.url": /res\.cloudinary\.com/,
  });
  const seededVenuesCloudinary = await db.collection("eventcenters").countDocuments({
    _id: { $in: venueIds },
    "images.url": /res\.cloudinary\.com/,
  });
  const preExistingEvents = await db
    .collection("events")
    .find({ _id: { $nin: eventIds } })
    .project({ title: 1, "images.url": 1 })
    .toArray();
  const preExistingVenues = await db
    .collection("eventcenters")
    .find({ _id: { $nin: venueIds } })
    .project({ venueName: 1, "images.url": 1 })
    .toArray();

  console.log(
    JSON.stringify(
      {
        refreshed: true,
        database: mongoose.connection.name,
        eventsUpdated: seededEvents.length,
        venuesUpdated: seededVenues.length,
        userEventTicketsSynced: ueUpdated,
        venueBookingsSynced: vcUpdated,
        seededEventsStillUsingCloudinary: seededEventsCloudinary,
        seededVenuesStillUsingCloudinary: seededVenuesCloudinary,
        sampleEvents: seededEvents.slice(0, 6).map((e) => ({
          title: e.title,
          eventType: e.eventType,
          cover: eventCoverMap.get(String(e._id)),
        })),
        sampleVenues: seededVenues.slice(0, 6).map((v) => ({
          venueName: v.venueName,
          venueType: v.venueType,
          cover: venueCoverMap.get(String(v._id)),
        })),
        preExistingEventsUntouched: preExistingEvents.map((e) => ({
          title: e.title,
          firstImage: e.images?.[0]?.url || null,
        })),
        preExistingVenuesUntouched: preExistingVenues.map((v) => ({
          venueName: v.venueName,
          firstImage: v.images?.[0]?.url || null,
        })),
      },
      null,
      2,
    ),
  );
  assert.equal(seededEventsCloudinary, 0, "Some seeded events still reference Cloudinary.");
  assert.equal(seededVenuesCloudinary, 0, "Some seeded venues still reference Cloudinary.");
}

async function main() {
  const env = (process.env.NODE_ENV || "").toLowerCase();
  if (!["development", "dev", "test"].includes(env)) {
    throw new Error(`Refusing to run in NODE_ENV="${process.env.NODE_ENV}". Use development/dev/test.`);
  }

  await mongoose.connect(process.env.DATABASE_URI, { serverSelectionTimeoutMS: 15000 });
  const receipts = mongoose.connection.collection("development_seed_runs");

  if (MODE === "clean") return runClean();
  if (MODE === "verify") return runVerify();
  if (MODE === "refresh-images") return runRefreshImages();

  if (await receipts.findOne({ _id: NAMESPACE })) {
    console.log("Seed already applied; verifying without adding records.");
    return runVerify();
  }

  const startMs = Date.now();
  const docs = await buildDataset(new Date());
  await validateDataset(docs);

  const counts = Object.fromEntries(COLLECTIONS.map(([col]) => [col, docs[col].length]));
  console.log(
    JSON.stringify(
      {
        mode: MODE,
        database: mongoose.connection.name,
        buildAndValidateMs: Date.now() - startMs,
        counts,
      },
      null,
      2,
    ),
  );

  if (MODE !== "apply") return;

  const insertStart = Date.now();
  for (const [col, Model] of COLLECTIONS) {
    if (docs[col].length > 0) {
      await insertChunked(Model, docs[col]);
    }
  }

  const idRanges = Object.fromEntries(
    COLLECTIONS.map(([col]) => [col, docs[col].map((d) => String(d._id))]),
  );
  await receipts.insertOne({
    _id: NAMESPACE,
    createdAt: new Date(),
    counts,
    idRanges,
  });

  console.log(`Inserted all documents in ${Date.now() - insertStart}ms.`);
  await runVerify();
}

main()
  .catch((err) => {
    console.error("Seed failed:", err.name, err.code || "", err.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
