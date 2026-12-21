// Shared location -> IANA timezone resolver. Keep server/services and munasaba/lib copies identical.
const { resolveCountryCode } = require("./addressRules");

const DEFAULT_TIME_ZONE = "Africa/Lagos";

const COUNTRY_TIME_ZONES = {
  AC: "Atlantic/St_Helena",
  AD: "Europe/Andorra",
  AE: "Asia/Dubai",
  AF: "Asia/Kabul",
  AG: "America/Antigua",
  AI: "America/Anguilla",
  AL: "Europe/Tirane",
  AM: "Asia/Yerevan",
  AO: "Africa/Luanda",
  AQ: "Antarctica/Casey",
  AR: "America/Argentina/Buenos_Aires",
  AS: "Pacific/Pago_Pago",
  AT: "Europe/Vienna",
  AU: "Australia/Sydney",
  AW: "America/Aruba",
  AX: "Europe/Mariehamn",
  AZ: "Asia/Baku",
  BA: "Europe/Sarajevo",
  BB: "America/Barbados",
  BD: "Asia/Dhaka",
  BE: "Europe/Brussels",
  BF: "Africa/Ouagadougou",
  BG: "Europe/Sofia",
  BH: "Asia/Bahrain",
  BI: "Africa/Bujumbura",
  BJ: "Africa/Porto-Novo",
  BL: "America/St_Barthelemy",
  BM: "Atlantic/Bermuda",
  BN: "Asia/Brunei",
  BO: "America/La_Paz",
  BQ: "America/Kralendijk",
  BR: "America/Sao_Paulo",
  BS: "America/Nassau",
  BT: "Asia/Thimphu",
  BV: "Europe/Oslo",
  BW: "Africa/Gaborone",
  BY: "Europe/Minsk",
  BZ: "America/Belize",
  CA: "America/Toronto",
  CC: "Indian/Cocos",
  CD: "Africa/Kinshasa",
  CF: "Africa/Bangui",
  CG: "Africa/Brazzaville",
  CH: "Europe/Zurich",
  CI: "Africa/Abidjan",
  CK: "Pacific/Rarotonga",
  CL: "America/Santiago",
  CM: "Africa/Douala",
  CN: "Asia/Shanghai",
  CO: "America/Bogota",
  CR: "America/Costa_Rica",
  CU: "America/Havana",
  CV: "Atlantic/Cape_Verde",
  CW: "America/Curacao",
  CX: "Indian/Christmas",
  CY: "Asia/Nicosia",
  CZ: "Europe/Prague",
  DE: "Europe/Berlin",
  DJ: "Africa/Djibouti",
  DK: "Europe/Copenhagen",
  DM: "America/Dominica",
  DO: "America/Santo_Domingo",
  DZ: "Africa/Algiers",
  EC: "America/Guayaquil",
  EE: "Europe/Tallinn",
  EG: "Africa/Cairo",
  EH: "Africa/El_Aaiun",
  ER: "Africa/Asmara",
  ES: "Europe/Madrid",
  ET: "Africa/Addis_Ababa",
  FI: "Europe/Helsinki",
  FJ: "Pacific/Fiji",
  FK: "Atlantic/Stanley",
  FM: "Pacific/Pohnpei",
  FO: "Atlantic/Faroe",
  FR: "Europe/Paris",
  GA: "Africa/Libreville",
  GB: "Europe/London",
  GD: "America/Grenada",
  GE: "Asia/Tbilisi",
  GF: "America/Cayenne",
  GG: "Europe/Guernsey",
  GH: "Africa/Accra",
  GI: "Europe/Gibraltar",
  GL: "America/Nuuk",
  GM: "Africa/Banjul",
  GN: "Africa/Conakry",
  GP: "America/Guadeloupe",
  GQ: "Africa/Malabo",
  GR: "Europe/Athens",
  GS: "Atlantic/South_Georgia",
  GT: "America/Guatemala",
  GU: "Pacific/Guam",
  GW: "Africa/Bissau",
  GY: "America/Guyana",
  HK: "Asia/Hong_Kong",
  HM: "Indian/Kerguelen",
  HN: "America/Tegucigalpa",
  HR: "Europe/Zagreb",
  HT: "America/Port-au-Prince",
  HU: "Europe/Budapest",
  ID: "Asia/Jakarta",
  IE: "Europe/Dublin",
  IL: "Asia/Jerusalem",
  IM: "Europe/Isle_of_Man",
  IN: "Asia/Kolkata",
  IO: "Indian/Chagos",
  IQ: "Asia/Baghdad",
  IR: "Asia/Tehran",
  IS: "Atlantic/Reykjavik",
  IT: "Europe/Rome",
  JE: "Europe/Jersey",
  JM: "America/Jamaica",
  JO: "Asia/Amman",
  JP: "Asia/Tokyo",
  KE: "Africa/Nairobi",
  KG: "Asia/Bishkek",
  KH: "Asia/Phnom_Penh",
  KI: "Pacific/Tarawa",
  KM: "Indian/Comoro",
  KN: "America/St_Kitts",
  KP: "Asia/Pyongyang",
  KR: "Asia/Seoul",
  KW: "Asia/Kuwait",
  KY: "America/Cayman",
  KZ: "Asia/Almaty",
  LA: "Asia/Vientiane",
  LB: "Asia/Beirut",
  LC: "America/St_Lucia",
  LI: "Europe/Vaduz",
  LK: "Asia/Colombo",
  LR: "Africa/Monrovia",
  LS: "Africa/Maseru",
  LT: "Europe/Vilnius",
  LU: "Europe/Luxembourg",
  LV: "Europe/Riga",
  LY: "Africa/Tripoli",
  MA: "Africa/Casablanca",
  MC: "Europe/Monaco",
  MD: "Europe/Chisinau",
  ME: "Europe/Podgorica",
  MF: "America/Marigot",
  MG: "Indian/Antananarivo",
  MH: "Pacific/Majuro",
  MK: "Europe/Skopje",
  ML: "Africa/Bamako",
  MM: "Asia/Yangon",
  MN: "Asia/Ulaanbaatar",
  MO: "Asia/Macau",
  MP: "Pacific/Saipan",
  MQ: "America/Martinique",
  MR: "Africa/Nouakchott",
  MS: "America/Montserrat",
  MT: "Europe/Malta",
  MU: "Indian/Mauritius",
  MV: "Indian/Maldives",
  MW: "Africa/Blantyre",
  MX: "America/Mexico_City",
  MY: "Asia/Kuala_Lumpur",
  MZ: "Africa/Maputo",
  NA: "Africa/Windhoek",
  NC: "Pacific/Noumea",
  NE: "Africa/Niamey",
  NF: "Pacific/Norfolk",
  NG: "Africa/Lagos",
  NI: "America/Managua",
  NL: "Europe/Amsterdam",
  NO: "Europe/Oslo",
  NP: "Asia/Kathmandu",
  NR: "Pacific/Nauru",
  NU: "Pacific/Niue",
  NZ: "Pacific/Auckland",
  OM: "Asia/Muscat",
  PA: "America/Panama",
  PE: "America/Lima",
  PF: "Pacific/Tahiti",
  PG: "Pacific/Port_Moresby",
  PH: "Asia/Manila",
  PK: "Asia/Karachi",
  PL: "Europe/Warsaw",
  PM: "America/Miquelon",
  PN: "Pacific/Pitcairn",
  PR: "America/Puerto_Rico",
  PS: "Asia/Hebron",
  PT: "Europe/Lisbon",
  PW: "Pacific/Palau",
  PY: "America/Asuncion",
  QA: "Asia/Qatar",
  RE: "Indian/Reunion",
  RO: "Europe/Bucharest",
  RS: "Europe/Belgrade",
  RU: "Europe/Moscow",
  RW: "Africa/Kigali",
  SA: "Asia/Riyadh",
  SB: "Pacific/Guadalcanal",
  SC: "Indian/Mahe",
  SD: "Africa/Khartoum",
  SE: "Europe/Stockholm",
  SG: "Asia/Singapore",
  SH: "Atlantic/St_Helena",
  SI: "Europe/Ljubljana",
  SJ: "Arctic/Longyearbyen",
  SK: "Europe/Bratislava",
  SL: "Africa/Freetown",
  SM: "Europe/San_Marino",
  SN: "Africa/Dakar",
  SO: "Africa/Mogadishu",
  SR: "America/Paramaribo",
  SS: "Africa/Juba",
  ST: "Africa/Sao_Tome",
  SV: "America/El_Salvador",
  SX: "America/Lower_Princes",
  SY: "Asia/Damascus",
  SZ: "Africa/Mbabane",
  TA: "Atlantic/St_Helena",
  TC: "America/Grand_Turk",
  TD: "Africa/Ndjamena",
  TF: "Indian/Kerguelen",
  TG: "Africa/Lome",
  TH: "Asia/Bangkok",
  TJ: "Asia/Dushanbe",
  TK: "Pacific/Fakaofo",
  TL: "Asia/Dili",
  TM: "Asia/Ashgabat",
  TN: "Africa/Tunis",
  TO: "Pacific/Tongatapu",
  TR: "Europe/Istanbul",
  TT: "America/Port_of_Spain",
  TV: "Pacific/Funafuti",
  TW: "Asia/Taipei",
  TZ: "Africa/Dar_es_Salaam",
  UA: "Europe/Kyiv",
  UG: "Africa/Kampala",
  UM: "Pacific/Midway",
  US: "America/New_York",
  UY: "America/Montevideo",
  UZ: "Asia/Tashkent",
  VA: "Europe/Vatican",
  VC: "America/St_Vincent",
  VE: "America/Caracas",
  VG: "America/Tortola",
  VI: "America/St_Thomas",
  VN: "Asia/Ho_Chi_Minh",
  VU: "Pacific/Efate",
  WF: "Pacific/Wallis",
  WS: "Pacific/Apia",
  XK: "Europe/Belgrade",
  YE: "Asia/Aden",
  YT: "Indian/Mayotte",
  ZA: "Africa/Johannesburg",
  ZM: "Africa/Lusaka",
  ZW: "Africa/Harare",
};

const clean = (value) => (typeof value === "string" ? value.trim() : "");
const norm = (value) =>
  clean(value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

const US_STATE_ZONES = {
  al: "America/Chicago", alabama: "America/Chicago",
  ak: "America/Anchorage", alaska: "America/Anchorage",
  az: "America/Phoenix", arizona: "America/Phoenix",
  ar: "America/Chicago", arkansas: "America/Chicago",
  ca: "America/Los_Angeles", california: "America/Los_Angeles",
  co: "America/Denver", colorado: "America/Denver",
  ct: "America/New_York", connecticut: "America/New_York",
  de: "America/New_York", delaware: "America/New_York",
  dc: "America/New_York", "district of columbia": "America/New_York",
  fl: "America/New_York", florida: "America/New_York",
  ga: "America/New_York", georgia: "America/New_York",
  hi: "Pacific/Honolulu", hawaii: "Pacific/Honolulu",
  id: "America/Boise", idaho: "America/Boise",
  il: "America/Chicago", illinois: "America/Chicago",
  in: "America/Indiana/Indianapolis", indiana: "America/Indiana/Indianapolis",
  ia: "America/Chicago", iowa: "America/Chicago",
  ks: "America/Chicago", kansas: "America/Chicago",
  ky: "America/New_York", kentucky: "America/New_York",
  la: "America/Chicago", louisiana: "America/Chicago",
  me: "America/New_York", maine: "America/New_York",
  md: "America/New_York", maryland: "America/New_York",
  ma: "America/New_York", massachusetts: "America/New_York",
  mi: "America/Detroit", michigan: "America/Detroit",
  mn: "America/Chicago", minnesota: "America/Chicago",
  ms: "America/Chicago", mississippi: "America/Chicago",
  mo: "America/Chicago", missouri: "America/Chicago",
  mt: "America/Denver", montana: "America/Denver",
  ne: "America/Chicago", nebraska: "America/Chicago",
  nv: "America/Los_Angeles", nevada: "America/Los_Angeles",
  nh: "America/New_York", "new hampshire": "America/New_York",
  nj: "America/New_York", "new jersey": "America/New_York",
  nm: "America/Denver", "new mexico": "America/Denver",
  ny: "America/New_York", "new york": "America/New_York",
  nc: "America/New_York", "north carolina": "America/New_York",
  nd: "America/Chicago", "north dakota": "America/Chicago",
  oh: "America/New_York", ohio: "America/New_York",
  ok: "America/Chicago", oklahoma: "America/Chicago",
  or: "America/Los_Angeles", oregon: "America/Los_Angeles",
  pa: "America/New_York", pennsylvania: "America/New_York",
  ri: "America/New_York", "rhode island": "America/New_York",
  sc: "America/New_York", "south carolina": "America/New_York",
  sd: "America/Chicago", "south dakota": "America/Chicago",
  tn: "America/Chicago", tennessee: "America/Chicago",
  tx: "America/Chicago", texas: "America/Chicago",
  ut: "America/Denver", utah: "America/Denver",
  vt: "America/New_York", vermont: "America/New_York",
  va: "America/New_York", virginia: "America/New_York",
  wa: "America/Los_Angeles", washington: "America/Los_Angeles",
  wv: "America/New_York", "west virginia": "America/New_York",
  wi: "America/Chicago", wisconsin: "America/Chicago",
  wy: "America/Denver", wyoming: "America/Denver",
  pr: "America/Puerto_Rico", "puerto rico": "America/Puerto_Rico",
  vi: "America/St_Thomas", "virgin islands": "America/St_Thomas",
  gu: "Pacific/Guam", guam: "Pacific/Guam",
  as: "Pacific/Pago_Pago", "american samoa": "Pacific/Pago_Pago",
  mp: "Pacific/Saipan", "northern mariana islands": "Pacific/Saipan",
};

const CA_REGION_ZONES = {
  nl: "America/St_Johns", "newfoundland and labrador": "America/St_Johns", newfoundland: "America/St_Johns",
  ns: "America/Halifax", "nova scotia": "America/Halifax",
  nb: "America/Halifax", "new brunswick": "America/Halifax",
  pe: "America/Halifax", "prince edward island": "America/Halifax",
  qc: "America/Toronto", quebec: "America/Toronto",
  on: "America/Toronto", ontario: "America/Toronto",
  mb: "America/Winnipeg", manitoba: "America/Winnipeg",
  sk: "America/Regina", saskatchewan: "America/Regina",
  ab: "America/Edmonton", alberta: "America/Edmonton",
  bc: "America/Vancouver", "british columbia": "America/Vancouver",
  yt: "America/Whitehorse", yukon: "America/Whitehorse",
  nt: "America/Yellowknife", "northwest territories": "America/Yellowknife",
  nu: "America/Iqaluit", nunavut: "America/Iqaluit",
};

const AU_REGION_ZONES = {
  nsw: "Australia/Sydney", "new south wales": "Australia/Sydney",
  act: "Australia/Sydney", "australian capital territory": "Australia/Sydney",
  vic: "Australia/Melbourne", victoria: "Australia/Melbourne",
  qld: "Australia/Brisbane", queensland: "Australia/Brisbane",
  sa: "Australia/Adelaide", "south australia": "Australia/Adelaide",
  wa: "Australia/Perth", "western australia": "Australia/Perth",
  tas: "Australia/Hobart", tasmania: "Australia/Hobart",
  nt: "Australia/Darwin", "northern territory": "Australia/Darwin",
};

const BR_REGION_ZONES = {
  ac: "America/Rio_Branco", acre: "America/Rio_Branco",
  am: "America/Manaus", amazonas: "America/Manaus",
  rr: "America/Boa_Vista", roraima: "America/Boa_Vista",
  ro: "America/Porto_Velho", rondonia: "America/Porto_Velho",
  mt: "America/Cuiaba", "mato grosso": "America/Cuiaba",
  ms: "America/Campo_Grande", "mato grosso do sul": "America/Campo_Grande",
  pa: "America/Belem", para: "America/Belem",
  ap: "America/Belem", amapa: "America/Belem",
  pe: "America/Recife", pernambuco: "America/Recife",
  ce: "America/Fortaleza", ceara: "America/Fortaleza",
  ba: "America/Bahia", bahia: "America/Bahia",
};

const MX_REGION_ZONES = {
  bc: "America/Tijuana", "baja california": "America/Tijuana",
  son: "America/Hermosillo", sonora: "America/Hermosillo",
  bcs: "America/Mazatlan", "baja california sur": "America/Mazatlan",
  sin: "America/Mazatlan", sinaloa: "America/Mazatlan",
  nay: "America/Mazatlan", nayarit: "America/Mazatlan",
  chih: "America/Chihuahua", chihuahua: "America/Chihuahua",
  qroo: "America/Cancun", "quintana roo": "America/Cancun",
};

function isValidTimeZone(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value.trim() }).format();
    return true;
  } catch {
    return false;
  }
}

function getLocationCandidates(location) {
  if (!location || typeof location !== "object") return [];
  return [location.area, location.state, location.district, location.locality, location.city]
    .map(norm)
    .filter(Boolean);
}

function getCoordinates(location) {
  const lat = Number(location?.coordinates?.latitude);
  const lon = Number(location?.coordinates?.longitude);
  return {
    lat: Number.isFinite(lat) ? lat : null,
    lon: Number.isFinite(lon) ? lon : null,
  };
}

function resolveMultiZoneCountry(code, location) {
  const candidates = getLocationCandidates(location);
  const { lat, lon } = getCoordinates(location);

  if (code === "US") {
    for (const c of candidates) {
      if (US_STATE_ZONES[c]) return US_STATE_ZONES[c];
    }
    if (lat !== null && lon !== null) {
      if (lat < 24 && lon < -150) return "Pacific/Honolulu";
      if (lat > 52 && lon < -125) return "America/Anchorage";
      if (lon >= -85) return "America/New_York";
      if (lon >= -102) return "America/Chicago";
      if (lon >= -115) return "America/Denver";
      return "America/Los_Angeles";
    }
    return "America/New_York";
  }

  if (code === "CA") {
    for (const c of candidates) {
      if (CA_REGION_ZONES[c]) return CA_REGION_ZONES[c];
    }
    if (lon !== null) {
      if (lon >= -57) return "America/St_Johns";
      if (lon >= -67) return "America/Halifax";
      if (lon >= -90) return "America/Toronto";
      if (lon >= -102) return "America/Winnipeg";
      if (lon >= -110) return "America/Regina";
      if (lon >= -120) return "America/Edmonton";
      return "America/Vancouver";
    }
    return "America/Toronto";
  }

  if (code === "AU") {
    for (const c of candidates) {
      if (AU_REGION_ZONES[c]) return AU_REGION_ZONES[c];
    }
    if (lon !== null) {
      if (lon < 129) return "Australia/Perth";
      if (lon < 141) return lat !== null && lat > -26 ? "Australia/Darwin" : "Australia/Adelaide";
      if (lat !== null && lat > -29) return "Australia/Brisbane";
      return "Australia/Sydney";
    }
    return "Australia/Sydney";
  }

  if (code === "BR") {
    for (const c of candidates) {
      if (BR_REGION_ZONES[c]) return BR_REGION_ZONES[c];
    }
    if (lon !== null) {
      if (lon < -67) return "America/Rio_Branco";
      if (lon < -55) return "America/Manaus";
    }
    return "America/Sao_Paulo";
  }

  if (code === "MX") {
    for (const c of candidates) {
      if (MX_REGION_ZONES[c]) return MX_REGION_ZONES[c];
    }
    if (lon !== null) {
      if (lon < -114) return "America/Tijuana";
      if (lon < -105) return "America/Mazatlan";
      if (lon > -89) return "America/Cancun";
    }
    return "America/Mexico_City";
  }

  if (code === "RU") {
    for (const c of candidates) {
      if (c.includes("kaliningrad")) return "Europe/Kaliningrad";
      if (c.includes("samara")) return "Europe/Samara";
      if (c.includes("yekaterinburg") || c.includes("ekaterinburg")) return "Asia/Yekaterinburg";
      if (c.includes("novosibirsk") || c.includes("omsk")) return "Asia/Novosibirsk";
      if (c.includes("krasnoyarsk")) return "Asia/Krasnoyarsk";
      if (c.includes("irkutsk")) return "Asia/Irkutsk";
      if (c.includes("yakutsk")) return "Asia/Yakutsk";
      if (c.includes("vladivostok") || c.includes("khabarovsk")) return "Asia/Vladivostok";
      if (c.includes("kamchatka") || c.includes("magadan")) return "Asia/Kamchatka";
    }
    if (lon !== null) {
      if (lon < 23) return "Europe/Kaliningrad";
      if (lon < 45) return "Europe/Moscow";
      if (lon < 55) return "Europe/Samara";
      if (lon < 68) return "Asia/Yekaterinburg";
      if (lon < 86) return "Asia/Novosibirsk";
      if (lon < 100) return "Asia/Krasnoyarsk";
      if (lon < 117) return "Asia/Irkutsk";
      if (lon < 135) return "Asia/Yakutsk";
      if (lon < 150) return "Asia/Vladivostok";
      return "Asia/Kamchatka";
    }
    return "Europe/Moscow";
  }

  if (code === "ID") {
    for (const c of candidates) {
      if (
        c.includes("bali") ||
        c.includes("makassar") ||
        c.includes("sulawesi") ||
        c.includes("nusa tenggara") ||
        c.includes("lombok") ||
        c.includes("east kalimantan") ||
        c.includes("kalimantan timur") ||
        c.includes("south kalimantan") ||
        c.includes("kalimantan selatan") ||
        c.includes("north kalimantan") ||
        c.includes("kalimantan utara")
      ) {
        return "Asia/Makassar";
      }
      if (c.includes("papua") || c.includes("maluku") || c.includes("jayapura") || c.includes("ambon")) {
        return "Asia/Jayapura";
      }
    }
    if (lon !== null) {
      if (lon < 114.5) return "Asia/Jakarta";
      if (lon < 127) return "Asia/Makassar";
      return "Asia/Jayapura";
    }
    return "Asia/Jakarta";
  }

  if (code === "ES") {
    for (const c of candidates) {
      if (
        c.includes("canary") ||
        c.includes("canarias") ||
        c.includes("tenerife") ||
        c.includes("las palmas") ||
        c.includes("gran canaria") ||
        c.includes("lanzarote") ||
        c.includes("fuerteventura")
      ) {
        return "Atlantic/Canary";
      }
    }
    if (lat !== null && lon !== null && lat < 30 && lon < -10) {
      return "Atlantic/Canary";
    }
    return "Europe/Madrid";
  }

  if (code === "PT") {
    for (const c of candidates) {
      if (c.includes("azores") || c.includes("acores") || c.includes("ponta delgada")) {
        return "Atlantic/Azores";
      }
      if (c.includes("madeira") || c.includes("funchal")) {
        return "Atlantic/Madeira";
      }
    }
    if (lon !== null && lon < -20) return "Atlantic/Azores";
    if (lat !== null && lon !== null && lat < 35 && lon < -12) return "Atlantic/Madeira";
    return "Europe/Lisbon";
  }

  if (code === "CD") {
    for (const c of candidates) {
      if (
        c.includes("lubumbashi") ||
        c.includes("katanga") ||
        c.includes("kivu") ||
        c.includes("goma") ||
        c.includes("bukavu") ||
        c.includes("kisangani")
      ) {
        return "Africa/Lubumbashi";
      }
    }
    if (lon !== null && lon >= 24) return "Africa/Lubumbashi";
    return "Africa/Kinshasa";
  }

  return COUNTRY_TIME_ZONES[code] || DEFAULT_TIME_ZONE;
}

function hasLocationCountry(location) {
  if (!location || typeof location !== "object") return false;
  return Boolean(resolveCountryCode(location.countryCode || location.country));
}

function resolveTimeZoneFromLocation(location, fallback = DEFAULT_TIME_ZONE) {
  const safeFallback = isValidTimeZone(fallback) ? fallback.trim() : DEFAULT_TIME_ZONE;
  if (!location || typeof location !== "object") return safeFallback;
  const code = resolveCountryCode(location.countryCode || location.country);
  if (!code) return safeFallback;
  const tz = resolveMultiZoneCountry(code, location);
  return isValidTimeZone(tz) ? tz : safeFallback;
}

function resolveVenueTimeZone(source, fallback = DEFAULT_TIME_ZONE) {
  const safeFallback = isValidTimeZone(fallback) ? fallback.trim() : DEFAULT_TIME_ZONE;
  if (!source || typeof source !== "object") return safeFallback;
  const explicit = [
    source.bookingTimeZone,
    source.timeZone,
    source.venueSnapshot?.timeZone,
    source.eventCenter?.timeZone,
  ].find(isValidTimeZone);
  if (explicit) return explicit.trim();

  const locations = [
    source.location,
    source.venueSnapshot?.location,
    source.eventCenter?.location,
  ];
  for (const loc of locations) {
    if (hasLocationCountry(loc)) {
      return resolveTimeZoneFromLocation(loc, safeFallback);
    }
  }
  return safeFallback;
}

function resolveEventTimeZone(event, fallback = DEFAULT_TIME_ZONE) {
  const safeFallback = isValidTimeZone(fallback) ? fallback.trim() : DEFAULT_TIME_ZONE;
  if (!event || typeof event !== "object") return safeFallback;
  const scheduleTz = isValidTimeZone(event.schedule?.timeZone)
    ? event.schedule.timeZone.trim()
    : null;
  if (scheduleTz) return scheduleTz;
  if (hasLocationCountry(event.location)) {
    return resolveTimeZoneFromLocation(event.location, safeFallback);
  }
  return safeFallback;
}

const formatterCache = new Map();
function getFormatter(timeZone) {
  const tz = isValidTimeZone(timeZone) ? timeZone.trim() : DEFAULT_TIME_ZONE;
  let fmt = formatterCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatterCache.set(tz, fmt);
  }
  return fmt;
}

function zonedWallClockToUtcMs(day, time = "00:00", timeZone = DEFAULT_TIME_ZONE) {
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return NaN;
  const endOfDay = time === "24:00";
  const normalizedTime = endOfDay ? "00:00" : time;
  if (!/^\d{2}:\d{2}$/.test(normalizedTime)) return NaN;
  const [h, m] = normalizedTime.split(":").map(Number);
  const minuteOffset = (endOfDay ? 1440 : h * 60 + m) * 60000;
  const wall = new Date(`${day}T00:00:00Z`).getTime() + minuteOffset;
  if (!Number.isFinite(wall)) return NaN;

  const fmt = getFormatter(timeZone);
  let utc = wall;
  for (let i = 0; i < 4; i++) {
    const p = Object.fromEntries(
      fmt.formatToParts(new Date(utc)).map((part) => [part.type, part.value]),
    );
    const local = Date.UTC(
      Number(p.year),
      Number(p.month) - 1,
      Number(p.day),
      Number(p.hour),
      Number(p.minute),
      Number(p.second),
    );
    const diff = wall - local;
    if (diff === 0) return utc;
    utc += diff;
  }
  return utc;
}

module.exports = {
  DEFAULT_TIME_ZONE,
  COUNTRY_TIME_ZONES,
  isValidTimeZone,
  hasLocationCountry,
  resolveTimeZoneFromLocation,
  resolveVenueTimeZone,
  resolveEventTimeZone,
  zonedWallClockToUtcMs,
};
