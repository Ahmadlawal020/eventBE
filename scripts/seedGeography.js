require("dotenv").config({ path: require("path").resolve(__dirname, "../.env") });
const mongoose = require("mongoose");
const GeographicLocation = require("../models/management/geographicLocation.schema");
const { buildNigeriaSubdivisionDistricts } = require("../data/nigeriaLgas");

// Continents
const CONTINENTS = [
  { code: "CONT-AF", name: "Africa" },
  { code: "CONT-EU", name: "Europe" },
  { code: "CONT-NA", name: "North America" },
  { code: "CONT-AS", name: "Asia" },
  { code: "CONT-SA", name: "South America" },
  { code: "CONT-OC", name: "Oceania" },
  { code: "CONT-AN", name: "Antarctica" },
];

// Mapping of ISO-2 country codes to continent codes
const COUNTRY_CONTINENT_MAP = {
  // Africa
  DZ: "CONT-AF", AO: "CONT-AF", BJ: "CONT-AF", BW: "CONT-AF", BF: "CONT-AF", BI: "CONT-AF",
  CV: "CONT-AF", CM: "CONT-AF", CF: "CONT-AF", TD: "CONT-AF", KM: "CONT-AF", CG: "CONT-AF",
  CD: "CONT-AF", CI: "CONT-AF", DJ: "CONT-AF", EG: "CONT-AF", GQ: "CONT-AF", ER: "CONT-AF",
  SZ: "CONT-AF", ET: "CONT-AF", GA: "CONT-AF", GM: "CONT-AF", GH: "CONT-AF", GN: "CONT-AF",
  GW: "CONT-AF", KE: "CONT-AF", LS: "CONT-AF", LR: "CONT-AF", LY: "CONT-AF", MG: "CONT-AF",
  MW: "CONT-AF", ML: "CONT-AF", MR: "CONT-AF", MU: "CONT-AF", MA: "CONT-AF", MZ: "CONT-AF",
  NA: "CONT-AF", NE: "CONT-AF", NG: "CONT-AF", RW: "CONT-AF", ST: "CONT-AF", SN: "CONT-AF",
  SC: "CONT-AF", SL: "CONT-AF", SO: "CONT-AF", ZA: "CONT-AF", SS: "CONT-AF", SD: "CONT-AF",
  TZ: "CONT-AF", TG: "CONT-AF", TN: "CONT-AF", UG: "CONT-AF", ZM: "CONT-AF", ZW: "CONT-AF",

  // Europe
  AL: "CONT-EU", AD: "CONT-EU", AT: "CONT-EU", BY: "CONT-EU", BE: "CONT-EU", BA: "CONT-EU",
  BG: "CONT-EU", HR: "CONT-EU", CY: "CONT-EU", CZ: "CONT-EU", DK: "CONT-EU", EE: "CONT-EU",
  FI: "CONT-EU", FR: "CONT-EU", DE: "CONT-EU", GR: "CONT-EU", HU: "CONT-EU", IS: "CONT-EU",
  IE: "CONT-EU", IT: "CONT-EU", LV: "CONT-EU", LI: "CONT-EU", LT: "CONT-EU", LU: "CONT-EU",
  MT: "CONT-EU", MD: "CONT-EU", MC: "CONT-EU", ME: "CONT-EU", NL: "CONT-EU", MK: "CONT-EU",
  NO: "CONT-EU", PL: "CONT-EU", PT: "CONT-EU", RO: "CONT-EU", RU: "CONT-EU", SM: "CONT-EU",
  RS: "CONT-EU", SK: "CONT-EU", SI: "CONT-EU", ES: "CONT-EU", SE: "CONT-EU", CH: "CONT-EU",
  UA: "CONT-EU", GB: "CONT-EU", VA: "CONT-EU",

  // North America
  AG: "CONT-NA", BS: "CONT-NA", BB: "CONT-NA", BZ: "CONT-NA", CA: "CONT-NA", CR: "CONT-NA",
  CU: "CONT-NA", DM: "CONT-NA", DO: "CONT-NA", SV: "CONT-NA", GD: "CONT-NA", GT: "CONT-NA",
  HT: "CONT-NA", HN: "CONT-NA", JM: "CONT-NA", MX: "CONT-NA", NI: "CONT-NA", PA: "CONT-NA",
  KN: "CONT-NA", LC: "CONT-NA", VC: "CONT-NA", TT: "CONT-NA", US: "CONT-NA", PR: "CONT-NA",

  // South America
  AR: "CONT-SA", BO: "CONT-SA", BR: "CONT-SA", CL: "CONT-SA", CO: "CONT-SA", EC: "CONT-SA",
  GY: "CONT-SA", PY: "CONT-SA", PE: "CONT-SA", SR: "CONT-SA", UY: "CONT-SA", VE: "CONT-SA",

  // Asia
  AF: "CONT-AS", AM: "CONT-AS", AZ: "CONT-AS", BH: "CONT-AS", BD: "CONT-AS", BT: "CONT-AS",
  BN: "CONT-AS", KH: "CONT-AS", CN: "CONT-AS", GE: "CONT-AS", HK: "CONT-AS", IN: "CONT-AS",
  ID: "CONT-AS", IR: "CONT-AS", IQ: "CONT-AS", IL: "CONT-AS", JP: "CONT-AS", JO: "CONT-AS",
  KZ: "CONT-AS", KW: "CONT-AS", KG: "CONT-AS", LA: "CONT-AS", LB: "CONT-AS", MY: "CONT-AS",
  MV: "CONT-AS", MN: "CONT-AS", MM: "CONT-AS", NP: "CONT-AS", KP: "CONT-AS", KR: "CONT-AS",
  OM: "CONT-AS", PK: "CONT-AS", PS: "CONT-AS", PH: "CONT-AS", QA: "CONT-AS", SA: "CONT-AS",
  SG: "CONT-AS", LK: "CONT-AS", SY: "CONT-AS", TW: "CONT-AS", TJ: "CONT-AS", TH: "CONT-AS",
  TL: "CONT-AS", TR: "CONT-AS", TM: "CONT-AS", AE: "CONT-AS", UZ: "CONT-AS", VN: "CONT-AS",
  YE: "CONT-AS",

  // Oceania
  AU: "CONT-OC", FJ: "CONT-OC", KI: "CONT-OC", MH: "CONT-OC", FM: "CONT-OC", NR: "CONT-OC",
  NZ: "CONT-OC", PW: "CONT-OC", PG: "CONT-OC", WS: "CONT-OC", SB: "CONT-OC", TO: "CONT-OC",
  TV: "CONT-OC", VU: "CONT-OC",
};

// All universally recognized countries and territories (ISO 3166-1 alpha-2)
const ALL_COUNTRIES = [
  { code: "AF", name: "Afghanistan" },
  { code: "AL", name: "Albania" },
  { code: "DZ", name: "Algeria" },
  { code: "AD", name: "Andorra" },
  { code: "AO", name: "Angola" },
  { code: "AG", name: "Antigua and Barbuda" },
  { code: "AR", name: "Argentina" },
  { code: "AM", name: "Armenia" },
  { code: "AU", name: "Australia" },
  { code: "AT", name: "Austria" },
  { code: "AZ", name: "Azerbaijan" },
  { code: "BS", name: "Bahamas" },
  { code: "BH", name: "Bahrain" },
  { code: "BD", name: "Bangladesh" },
  { code: "BB", name: "Barbados" },
  { code: "BY", name: "Belarus" },
  { code: "BE", name: "Belgium" },
  { code: "BZ", name: "Belize" },
  { code: "BJ", name: "Benin" },
  { code: "BT", name: "Bhutan" },
  { code: "BO", name: "Bolivia" },
  { code: "BA", name: "Bosnia and Herzegovina" },
  { code: "BW", name: "Botswana" },
  { code: "BR", name: "Brazil" },
  { code: "BN", name: "Brunei" },
  { code: "BG", name: "Bulgaria" },
  { code: "BF", name: "Burkina Faso" },
  { code: "BI", name: "Burundi" },
  { code: "CV", name: "Cabo Verde" },
  { code: "KH", name: "Cambodia" },
  { code: "CM", name: "Cameroon" },
  { code: "CA", name: "Canada" },
  { code: "CF", name: "Central African Republic" },
  { code: "TD", name: "Chad" },
  { code: "CL", name: "Chile" },
  { code: "CN", name: "China" },
  { code: "CO", name: "Colombia" },
  { code: "KM", name: "Comoros" },
  { code: "CG", name: "Congo" },
  { code: "CD", name: "Congo, Democratic Republic of the" },
  { code: "CR", name: "Costa Rica" },
  { code: "CI", name: "Cote d'Ivoire" },
  { code: "HR", name: "Croatia" },
  { code: "CU", name: "Cuba" },
  { code: "CY", name: "Cyprus" },
  { code: "CZ", name: "Czech Republic" },
  { code: "DK", name: "Denmark" },
  { code: "DJ", name: "Djibouti" },
  { code: "DM", name: "Dominica" },
  { code: "DO", name: "Dominican Republic" },
  { code: "EC", name: "Ecuador" },
  { code: "EG", name: "Egypt" },
  { code: "SV", name: "El Salvador" },
  { code: "GQ", name: "Equatorial Guinea" },
  { code: "ER", name: "Eritrea" },
  { code: "EE", name: "Estonia" },
  { code: "SZ", name: "Eswatini" },
  { code: "ET", name: "Ethiopia" },
  { code: "FJ", name: "Fiji" },
  { code: "FI", name: "Finland" },
  { code: "FR", name: "France" },
  { code: "GA", name: "Gabon" },
  { code: "GM", name: "Gambia" },
  { code: "GE", name: "Georgia" },
  { code: "DE", name: "Germany" },
  { code: "GH", name: "Ghana" },
  { code: "GR", name: "Greece" },
  { code: "GD", name: "Grenada" },
  { code: "GT", name: "Guatemala" },
  { code: "GN", name: "Guinea" },
  { code: "GW", name: "Guinea-Bissau" },
  { code: "GY", name: "Guyana" },
  { code: "HT", name: "Haiti" },
  { code: "HN", name: "Honduras" },
  { code: "HK", name: "Hong Kong" },
  { code: "HU", name: "Hungary" },
  { code: "IS", name: "Iceland" },
  { code: "IN", name: "India" },
  { code: "ID", name: "Indonesia" },
  { code: "IR", name: "Iran" },
  { code: "IQ", name: "Iraq" },
  { code: "IE", name: "Ireland" },
  { code: "IL", name: "Israel" },
  { code: "IT", name: "Italy" },
  { code: "JM", name: "Jamaica" },
  { code: "JP", name: "Japan" },
  { code: "JO", name: "Jordan" },
  { code: "KZ", name: "Kazakhstan" },
  { code: "KE", name: "Kenya" },
  { code: "KI", name: "Kiribati" },
  { code: "KP", name: "Korea, North" },
  { code: "KR", name: "Korea, South" },
  { code: "KW", name: "Kuwait" },
  { code: "KG", name: "Kyrgyzstan" },
  { code: "LA", name: "Laos" },
  { code: "LV", name: "Latvia" },
  { code: "LB", name: "Lebanon" },
  { code: "LS", name: "Lesotho" },
  { code: "LR", name: "Liberia" },
  { code: "LY", name: "Libya" },
  { code: "LI", name: "Liechtenstein" },
  { code: "LT", name: "Lithuania" },
  { code: "LU", name: "Luxembourg" },
  { code: "MG", name: "Madagascar" },
  { code: "MW", name: "Malawi" },
  { code: "MY", name: "Malaysia" },
  { code: "MV", name: "Maldives" },
  { code: "ML", name: "Mali" },
  { code: "MT", name: "Malta" },
  { code: "MH", name: "Marshall Islands" },
  { code: "MR", name: "Mauritania" },
  { code: "MU", name: "Mauritius" },
  { code: "MX", name: "Mexico" },
  { code: "FM", name: "Micronesia" },
  { code: "MD", name: "Moldova" },
  { code: "MC", name: "Monaco" },
  { code: "MN", name: "Mongolia" },
  { code: "ME", name: "Montenegro" },
  { code: "MA", name: "Morocco" },
  { code: "MZ", name: "Mozambique" },
  { code: "MM", name: "Myanmar" },
  { code: "NA", name: "Namibia" },
  { code: "NR", name: "Nauru" },
  { code: "NP", name: "Nepal" },
  { code: "NL", name: "Netherlands" },
  { code: "NZ", name: "New Zealand" },
  { code: "NI", name: "Nicaragua" },
  { code: "NE", name: "Niger" },
  { code: "NG", name: "Nigeria" },
  { code: "MK", name: "North Macedonia" },
  { code: "NO", name: "Norway" },
  { code: "OM", name: "Oman" },
  { code: "PK", name: "Pakistan" },
  { code: "PW", name: "Palau" },
  { code: "PS", name: "Palestine" },
  { code: "PA", name: "Panama" },
  { code: "PG", name: "Papua New Guinea" },
  { code: "PY", name: "Paraguay" },
  { code: "PE", name: "Peru" },
  { code: "PH", name: "Philippines" },
  { code: "PL", name: "Poland" },
  { code: "PT", name: "Portugal" },
  { code: "PR", name: "Puerto Rico" },
  { code: "QA", name: "Qatar" },
  { code: "RO", name: "Romania" },
  { code: "RU", name: "Russia" },
  { code: "RW", name: "Rwanda" },
  { code: "KN", name: "Saint Kitts and Nevis" },
  { code: "LC", name: "Saint Lucia" },
  { code: "VC", name: "Saint Vincent and the Grenadines" },
  { code: "WS", name: "Samoa" },
  { code: "SM", name: "San Marino" },
  { code: "ST", name: "Sao Tome and Principe" },
  { code: "SA", name: "Saudi Arabia" },
  { code: "SN", name: "Senegal" },
  { code: "RS", name: "Serbia" },
  { code: "SC", name: "Seychelles" },
  { code: "SL", name: "Sierra Leone" },
  { code: "SG", name: "Singapore" },
  { code: "SK", name: "Slovakia" },
  { code: "SI", name: "Slovenia" },
  { code: "SB", name: "Solomon Islands" },
  { code: "SO", name: "Somalia" },
  { code: "ZA", name: "South Africa" },
  { code: "SS", name: "South Sudan" },
  { code: "ES", name: "Spain" },
  { code: "LK", name: "Sri Lanka" },
  { code: "SD", name: "Sudan" },
  { code: "SR", name: "Suriname" },
  { code: "SE", name: "Sweden" },
  { code: "CH", name: "Switzerland" },
  { code: "SY", name: "Syria" },
  { code: "TW", name: "Taiwan" },
  { code: "TJ", name: "Tajikistan" },
  { code: "TZ", name: "Tanzania" },
  { code: "TH", name: "Thailand" },
  { code: "TL", name: "Timor-Leste" },
  { code: "TG", name: "Togo" },
  { code: "TO", name: "Tonga" },
  { code: "TT", name: "Trinidad and Tobago" },
  { code: "TN", name: "Tunisia" },
  { code: "TR", name: "Turkey" },
  { code: "TM", name: "Turkmenistan" },
  { code: "TV", name: "Tuvalu" },
  { code: "UG", name: "Uganda" },
  { code: "UA", name: "Ukraine" },
  { code: "AE", name: "United Arab Emirates" },
  { code: "GB", name: "United Kingdom" },
  { code: "US", name: "United States" },
  { code: "UY", name: "Uruguay" },
  { code: "UZ", name: "Uzbekistan" },
  { code: "VU", name: "Vanuatu" },
  { code: "VA", name: "Vatican City" },
  { code: "VE", name: "Venezuela" },
  { code: "VN", name: "Vietnam" },
  { code: "YE", name: "Yemen" },
  { code: "ZM", name: "Zambia" },
  { code: "ZW", name: "Zimbabwe" },
];

// Key operational regional hierarchies (Subdivisions, Cities, Districts & Areas)
const REGIONAL_HIERARCHIES = [
  // ── NIGERIA (37: 36 States + FCT) ──
  {
    countryCode: "NG",
    subdivisions: [
      {
        code: "NG-AB",
        name: "Abia",
        cities: [
          { code: "NG-AB-ABA", name: "Aba" },
          { code: "NG-AB-UMU", name: "Umuahia" },
        ],
      },
      {
        code: "NG-AD",
        name: "Adamawa",
        cities: [
          { code: "NG-AD-YOL", name: "Yola" },
          { code: "NG-AD-MUB", name: "Mubi" },
        ],
      },
      {
        code: "NG-AK",
        name: "Akwa Ibom",
        cities: [
          { code: "NG-AK-UYO", name: "Uyo" },
          { code: "NG-AK-EKT", name: "Eket" },
        ],
      },
      {
        code: "NG-AN",
        name: "Anambra",
        cities: [
          { code: "NG-AN-AWK", name: "Awka" },
          { code: "NG-AN-ONI", name: "Onitsha" },
          { code: "NG-AN-NNW", name: "Nnewi" },
        ],
      },
      {
        code: "NG-BA",
        name: "Bauchi",
        cities: [{ code: "NG-BA-BAU", name: "Bauchi" }],
      },
      {
        code: "NG-BY",
        name: "Bayelsa",
        cities: [{ code: "NG-BY-YEN", name: "Yenagoa" }],
      },
      {
        code: "NG-BE",
        name: "Benue",
        cities: [{ code: "NG-BE-MAK", name: "Makurdi" }],
      },
      {
        code: "NG-BO",
        name: "Borno",
        cities: [{ code: "NG-BO-MAI", name: "Maiduguri" }],
      },
      {
        code: "NG-CR",
        name: "Cross River",
        cities: [{ code: "NG-CR-CAL", name: "Calabar" }],
      },
      {
        code: "NG-DE",
        name: "Delta",
        cities: [
          { code: "NG-DE-WAR", name: "Warri" },
          { code: "NG-DE-ASA", name: "Asaba" },
          { code: "NG-DE-SAP", name: "Sapele" },
        ],
      },
      {
        code: "NG-EB",
        name: "Ebonyi",
        cities: [{ code: "NG-EB-ABK", name: "Abakaliki" }],
      },
      {
        code: "NG-ED",
        name: "Edo",
        cities: [{ code: "NG-ED-BNN", name: "Benin City" }],
      },
      {
        code: "NG-EK",
        name: "Ekiti",
        cities: [{ code: "NG-EK-ADO", name: "Ado-Ekiti" }],
      },
      {
        code: "NG-EN",
        name: "Enugu",
        cities: [
          { code: "NG-EN-ENU", name: "Enugu" },
          { code: "NG-EN-NSU", name: "Nsukka" },
        ],
      },
      {
        code: "NG-FC",
        name: "Federal Capital Territory",
        cities: [
          {
            code: "NG-FC-ABJ",
            name: "Abuja",
            districts: [
              { code: "NG-FC-ABJ-WUS", name: "Wuse" },
              { code: "NG-FC-ABJ-MAI", name: "Maitama" },
              { code: "NG-FC-ABJ-GRK", name: "Garki" },
              { code: "NG-FC-ABJ-ASK", name: "Asokoro" },
              { code: "NG-FC-ABJ-GWP", name: "Gwarinpa" },
              { code: "NG-FC-ABJ-UTK", name: "Utako" },
            ],
          },
          { code: "NG-FC-GWG", name: "Gwagwalada" },
          { code: "NG-FC-KUJ", name: "Kuje" },
          { code: "NG-FC-BWR", name: "Bwari" },
        ],
      },
      {
        code: "NG-GO",
        name: "Gombe",
        cities: [{ code: "NG-GO-GOM", name: "Gombe" }],
      },
      {
        code: "NG-IM",
        name: "Imo",
        cities: [{ code: "NG-IM-OWE", name: "Owerri" }],
      },
      {
        code: "NG-JI",
        name: "Jigawa",
        cities: [{ code: "NG-JI-DUT", name: "Dutse" }],
      },
      {
        code: "NG-KD",
        name: "Kaduna",
        cities: [
          { code: "NG-KD-KAD", name: "Kaduna" },
          { code: "NG-KD-ZAR", name: "Zaria" },
        ],
      },
      {
        code: "NG-KN",
        name: "Kano",
        cities: [{ code: "NG-KN-KAN", name: "Kano" }],
      },
      {
        code: "NG-KT",
        name: "Katsina",
        cities: [{ code: "NG-KT-KAT", name: "Katsina" }],
      },
      {
        code: "NG-KE",
        name: "Kebbi",
        cities: [{ code: "NG-KE-BKB", name: "Birnin Kebbi" }],
      },
      {
        code: "NG-KO",
        name: "Kogi",
        cities: [{ code: "NG-KO-LOK", name: "Lokoja" }],
      },
      {
        code: "NG-KW",
        name: "Kwara",
        cities: [{ code: "NG-KW-ILO", name: "Ilorin" }],
      },
      {
        code: "NG-LA",
        name: "Lagos",
        cities: [
          {
            code: "NG-LA-LOS",
            name: "Lagos",
            districts: [
              { code: "NG-LA-LOS-VI", name: "Victoria Island" },
              { code: "NG-LA-LOS-LEK", name: "Lekki" },
              { code: "NG-LA-LOS-IKO", name: "Ikoyi" },
              { code: "NG-LA-LOS-SUR", name: "Surulere" },
              { code: "NG-LA-LOS-YAB", name: "Yaba" },
              { code: "NG-LA-LOS-ISL", name: "Lagos Island" },
              { code: "NG-LA-LOS-APA", name: "Apapa" },
            ],
          },
          { code: "NG-LA-IKJ", name: "Ikeja" },
          { code: "NG-LA-IKR", name: "Ikorodu" },
          { code: "NG-LA-BDG", name: "Badagry" },
          { code: "NG-LA-EPE", name: "Epe" },
        ],
      },
      {
        code: "NG-NA",
        name: "Nasarawa",
        cities: [
          { code: "NG-NA-LAF", name: "Lafia" },
          { code: "NG-NA-KEF", name: "Keffi" },
        ],
      },
      {
        code: "NG-NI",
        name: "Niger",
        cities: [
          { code: "NG-NI-MIN", name: "Minna" },
          { code: "NG-NI-SUL", name: "Suleja" },
        ],
      },
      {
        code: "NG-OG",
        name: "Ogun",
        cities: [
          { code: "NG-OG-ABK", name: "Abeokuta" },
          { code: "NG-OG-IJO", name: "Ijebu-Ode" },
          { code: "NG-OG-OTA", name: "Ota" },
          { code: "NG-OG-SAG", name: "Sagamu" },
        ],
      },
      {
        code: "NG-ON",
        name: "Ondo",
        cities: [
          { code: "NG-ON-AKU", name: "Akure" },
          { code: "NG-ON-OND", name: "Ondo" },
        ],
      },
      {
        code: "NG-OS",
        name: "Osun",
        cities: [
          { code: "NG-OS-OSO", name: "Osogbo" },
          { code: "NG-OS-IFE", name: "Ile-Ife" },
        ],
      },
      {
        code: "NG-OY",
        name: "Oyo",
        cities: [
          { code: "NG-OY-IBD", name: "Ibadan" },
          { code: "NG-OY-OGB", name: "Ogbomoso" },
          { code: "NG-OY-OYO", name: "Oyo" },
        ],
      },
      {
        code: "NG-PL",
        name: "Plateau",
        cities: [{ code: "NG-PL-JOS", name: "Jos" }],
      },
      {
        code: "NG-RI",
        name: "Rivers",
        cities: [
          { code: "NG-RI-PHC", name: "Port Harcourt" },
          { code: "NG-RI-OBA", name: "Obio-Akpor" },
          { code: "NG-RI-BNY", name: "Bonny" },
        ],
      },
      {
        code: "NG-SO",
        name: "Sokoto",
        cities: [{ code: "NG-SO-SOK", name: "Sokoto" }],
      },
      {
        code: "NG-TA",
        name: "Taraba",
        cities: [{ code: "NG-TA-JAL", name: "Jalingo" }],
      },
      {
        code: "NG-YO",
        name: "Yobe",
        cities: [{ code: "NG-YO-DAM", name: "Damaturu" }],
      },
      {
        code: "NG-ZA",
        name: "Zamfara",
        cities: [{ code: "NG-ZA-GUS", name: "Gusau" }],
      },
    ],
  },

  // ── EGYPT (27 Governorates) ──
  {
    countryCode: "EG",
    subdivisions: [
      {
        code: "EG-C",
        name: "Cairo Governorate",
        cities: [
          {
            code: "EG-C-CAI",
            name: "Cairo",
            districts: [
              { code: "EG-C-CAI-HEL", name: "Heliopolis" },
              { code: "EG-C-CAI-MAA", name: "Maadi" },
              { code: "EG-C-CAI-NSR", name: "Nasr City" },
              { code: "EG-C-CAI-ZAM", name: "Zamalek" },
              { code: "EG-C-CAI-DWT", name: "Downtown Cairo" },
            ],
          },
          { code: "EG-C-NCA", name: "New Cairo" },
          { code: "EG-C-HLW", name: "Helwan" },
        ],
      },
      {
        code: "EG-GZ",
        name: "Giza Governorate",
        cities: [
          {
            code: "EG-GZ-GIZ",
            name: "Giza",
            districts: [
              { code: "EG-GZ-GIZ-DOK", name: "Dokki" },
              { code: "EG-GZ-GIZ-MOH", name: "Mohandessin" },
              { code: "EG-GZ-GIZ-AGO", name: "Agouza" },
              { code: "EG-GZ-GIZ-HAR", name: "Haram" },
            ],
          },
          { code: "EG-GZ-6OC", name: "6th of October City" },
          { code: "EG-GZ-SHZ", name: "Sheikh Zayed City" },
        ],
      },
      {
        code: "EG-ALX",
        name: "Alexandria Governorate",
        cities: [
          { code: "EG-ALX-ALX", name: "Alexandria" },
          { code: "EG-ALX-BEA", name: "Borg El Arab" },
        ],
      },
      {
        code: "EG-ASN",
        name: "Aswan Governorate",
        cities: [{ code: "EG-ASN-ASW", name: "Aswan" }],
      },
      {
        code: "EG-AST",
        name: "Asyut Governorate",
        cities: [{ code: "EG-AST-ASY", name: "Asyut" }],
      },
      {
        code: "EG-BA",
        name: "Red Sea Governorate",
        cities: [
          { code: "EG-BA-HRG", name: "Hurghada" },
          { code: "EG-BA-ELG", name: "El Gouna" },
          { code: "EG-BA-MRS", name: "Marsa Alam" },
        ],
      },
      {
        code: "EG-BH",
        name: "Beheira Governorate",
        cities: [{ code: "EG-BH-DMN", name: "Damanhur" }],
      },
      {
        code: "EG-BNS",
        name: "Beni Suef Governorate",
        cities: [{ code: "EG-BNS-BNS", name: "Beni Suef" }],
      },
      {
        code: "EG-DK",
        name: "Dakahlia Governorate",
        cities: [{ code: "EG-DK-MAN", name: "Mansoura" }],
      },
      {
        code: "EG-DT",
        name: "Damietta Governorate",
        cities: [
          { code: "EG-DT-DAM", name: "Damietta" },
          { code: "EG-DT-NDM", name: "New Damietta" },
        ],
      },
      {
        code: "EG-FYM",
        name: "Faiyum Governorate",
        cities: [{ code: "EG-FYM-FAI", name: "Faiyum" }],
      },
      {
        code: "EG-GH",
        name: "Gharbia Governorate",
        cities: [
          { code: "EG-GH-TAN", name: "Tanta" },
          { code: "EG-GH-MHK", name: "El-Mahalla El-Kubra" },
        ],
      },
      {
        code: "EG-IS",
        name: "Ismailia Governorate",
        cities: [{ code: "EG-IS-ISM", name: "Ismailia" }],
      },
      {
        code: "EG-JS",
        name: "South Sinai Governorate",
        cities: [
          { code: "EG-JS-SSH", name: "Sharm El Sheikh" },
          { code: "EG-JS-DAH", name: "Dahab" },
        ],
      },
      {
        code: "EG-KB",
        name: "Qalyubia Governorate",
        cities: [
          { code: "EG-KB-BAN", name: "Banha" },
          { code: "EG-KB-SHK", name: "Shubra El Kheima" },
        ],
      },
      {
        code: "EG-KFS",
        name: "Kafr El Sheikh Governorate",
        cities: [{ code: "EG-KFS-KFS", name: "Kafr El Sheikh" }],
      },
      {
        code: "EG-KN",
        name: "Qena Governorate",
        cities: [{ code: "EG-KN-QEN", name: "Qena" }],
      },
      {
        code: "EG-LX",
        name: "Luxor Governorate",
        cities: [{ code: "EG-LX-LUX", name: "Luxor" }],
      },
      {
        code: "EG-MN",
        name: "Minya Governorate",
        cities: [{ code: "EG-MN-MIN", name: "Minya" }],
      },
      {
        code: "EG-MNF",
        name: "Monufia Governorate",
        cities: [{ code: "EG-MNF-SHB", name: "Shibin El Kom" }],
      },
      {
        code: "EG-MT",
        name: "Matrouh Governorate",
        cities: [
          { code: "EG-MT-MMT", name: "Marsa Matruh" },
          { code: "EG-MT-ELM", name: "El Alamein" },
        ],
      },
      {
        code: "EG-PTS",
        name: "Port Said Governorate",
        cities: [{ code: "EG-PTS-PSD", name: "Port Said" }],
      },
      {
        code: "EG-SHG",
        name: "Sohag Governorate",
        cities: [{ code: "EG-SHG-SOH", name: "Sohag" }],
      },
      {
        code: "EG-SHR",
        name: "Sharqia Governorate",
        cities: [
          { code: "EG-SHR-ZAG", name: "Zagazig" },
          { code: "EG-SHR-10R", name: "10th of Ramadan City" },
        ],
      },
      {
        code: "EG-SIN",
        name: "North Sinai Governorate",
        cities: [{ code: "EG-SIN-ARI", name: "Arish" }],
      },
      {
        code: "EG-SUZ",
        name: "Suez Governorate",
        cities: [{ code: "EG-SUZ-SUZ", name: "Suez" }],
      },
      {
        code: "EG-WAD",
        name: "New Valley Governorate",
        cities: [{ code: "EG-WAD-KHA", name: "Kharga" }],
      },
    ],
  },

  // ── MOROCCO (12 Regions) ──
  {
    countryCode: "MA",
    subdivisions: [
      {
        code: "MA-01",
        name: "Tanger-Tétouan-Al Hoceïma",
        cities: [
          { code: "MA-01-TNG", name: "Tangier" },
          { code: "MA-01-TET", name: "Tétouan" },
          { code: "MA-01-ALH", name: "Al Hoceïma" },
          { code: "MA-01-CHF", name: "Chefchaouen" },
          { code: "MA-01-LAR", name: "Larache" },
        ],
      },
      {
        code: "MA-02",
        name: "Oriental",
        cities: [
          { code: "MA-02-OUJ", name: "Oujda" },
          { code: "MA-02-NAD", name: "Nador" },
          { code: "MA-02-BRK", name: "Berkane" },
        ],
      },
      {
        code: "MA-03",
        name: "Fès-Meknès",
        cities: [
          { code: "MA-03-FES", name: "Fès" },
          { code: "MA-03-MEK", name: "Meknès" },
          { code: "MA-03-IFR", name: "Ifrane" },
          { code: "MA-03-TAZ", name: "Taza" },
        ],
      },
      {
        code: "MA-04",
        name: "Rabat-Salé-Kénitra",
        cities: [
          {
            code: "MA-04-RBA",
            name: "Rabat",
            districts: [
              { code: "MA-04-RBA-AGD", name: "Agdal" },
              { code: "MA-04-RBA-HAS", name: "Hassan" },
              { code: "MA-04-RBA-HYR", name: "Hay Riad" },
            ],
          },
          { code: "MA-04-SAL", name: "Salé" },
          { code: "MA-04-KEN", name: "Kénitra" },
          { code: "MA-04-TEM", name: "Témara" },
        ],
      },
      {
        code: "MA-05",
        name: "Béni Mellal-Khénifra",
        cities: [
          { code: "MA-05-BML", name: "Béni Mellal" },
          { code: "MA-05-KHB", name: "Khouribga" },
          { code: "MA-05-KHN", name: "Khénifra" },
        ],
      },
      {
        code: "MA-06",
        name: "Casablanca-Settat",
        cities: [
          {
            code: "MA-06-CAS",
            name: "Casablanca",
            districts: [
              { code: "MA-06-CAS-MAA", name: "Maârif" },
              { code: "MA-06-CAS-ANF", name: "Anfa" },
              { code: "MA-06-CAS-ADB", name: "Aïn Diab" },
              { code: "MA-06-CAS-SBR", name: "Sidi Bernoussi" },
            ],
          },
          { code: "MA-06-MOH", name: "Mohammedia" },
          { code: "MA-06-ELJ", name: "El Jadida" },
          { code: "MA-06-SET", name: "Settat" },
          { code: "MA-06-BER", name: "Berrechid" },
        ],
      },
      {
        code: "MA-07",
        name: "Marrakech-Safi",
        cities: [
          { code: "MA-07-RAK", name: "Marrakech" },
          { code: "MA-07-SAF", name: "Safi" },
          { code: "MA-07-ESU", name: "Essaouira" },
        ],
      },
      {
        code: "MA-08",
        name: "Drâa-Tafilalet",
        cities: [
          { code: "MA-08-ERR", name: "Errachidia" },
          { code: "MA-08-OZZ", name: "Ouarzazate" },
          { code: "MA-08-TIN", name: "Tinghir" },
          { code: "MA-08-ZAG", name: "Zagora" },
        ],
      },
      {
        code: "MA-09",
        name: "Souss-Massa",
        cities: [
          { code: "MA-09-AGA", name: "Agadir" },
          { code: "MA-09-INE", name: "Inezgane" },
          { code: "MA-09-TAR", name: "Taroudant" },
          { code: "MA-09-TIZ", name: "Tiznit" },
        ],
      },
      {
        code: "MA-10",
        name: "Guelmim-Oued Noun",
        cities: [
          { code: "MA-10-GUE", name: "Guelmim" },
          { code: "MA-10-TNT", name: "Tan-Tan" },
        ],
      },
      {
        code: "MA-11",
        name: "Laâyoune-Sakia El Hamra",
        cities: [
          { code: "MA-11-LAY", name: "Laâyoune" },
          { code: "MA-11-BOU", name: "Boujdour" },
        ],
      },
      {
        code: "MA-12",
        name: "Dakhla-Oued Ed-Dahab",
        cities: [{ code: "MA-12-DAK", name: "Dakhla" }],
      },
    ],
  },

  // ── ALGERIA (58 Wilayas) ──
  {
    countryCode: "DZ",
    subdivisions: [
      { code: "DZ-01", name: "Adrar", cities: [{ code: "DZ-01-ADR", name: "Adrar" }] },
      { code: "DZ-02", name: "Chlef", cities: [{ code: "DZ-02-CHL", name: "Chlef" }] },
      { code: "DZ-03", name: "Laghouat", cities: [{ code: "DZ-03-LAG", name: "Laghouat" }] },
      { code: "DZ-04", name: "Oum El Bouaghi", cities: [{ code: "DZ-04-OEB", name: "Oum El Bouaghi" }] },
      { code: "DZ-05", name: "Batna", cities: [{ code: "DZ-05-BAT", name: "Batna" }] },
      { code: "DZ-06", name: "Béjaïa", cities: [{ code: "DZ-06-BJA", name: "Béjaïa" }] },
      { code: "DZ-07", name: "Biskra", cities: [{ code: "DZ-07-BSK", name: "Biskra" }] },
      { code: "DZ-08", name: "Béchar", cities: [{ code: "DZ-08-BCH", name: "Béchar" }] },
      { code: "DZ-09", name: "Blida", cities: [{ code: "DZ-09-BLD", name: "Blida" }] },
      { code: "DZ-10", name: "Bouira", cities: [{ code: "DZ-10-BOU", name: "Bouira" }] },
      { code: "DZ-11", name: "Tamanrasset", cities: [{ code: "DZ-11-TAM", name: "Tamanrasset" }] },
      { code: "DZ-12", name: "Tébessa", cities: [{ code: "DZ-12-TEB", name: "Tébessa" }] },
      { code: "DZ-13", name: "Tlemcen", cities: [{ code: "DZ-13-TLM", name: "Tlemcen" }] },
      { code: "DZ-14", name: "Tiaret", cities: [{ code: "DZ-14-TIA", name: "Tiaret" }] },
      { code: "DZ-15", name: "Tizi Ouzou", cities: [{ code: "DZ-15-TZO", name: "Tizi Ouzou" }] },
      {
        code: "DZ-16",
        name: "Algiers",
        cities: [
          {
            code: "DZ-16-ALG",
            name: "Algiers",
            districts: [
              { code: "DZ-16-ALG-BZE", name: "Bab Ezzouar" },
              { code: "DZ-16-ALG-HYD", name: "Hydra" },
              { code: "DZ-16-ALG-ROU", name: "Rouiba" },
            ],
          },
        ],
      },
      { code: "DZ-17", name: "Djelfa", cities: [{ code: "DZ-17-DJE", name: "Djelfa" }] },
      { code: "DZ-18", name: "Jijel", cities: [{ code: "DZ-18-JIJ", name: "Jijel" }] },
      {
        code: "DZ-19",
        name: "Sétif",
        cities: [
          { code: "DZ-19-SET", name: "Sétif" },
          { code: "DZ-19-EUL", name: "El Eulma" },
        ],
      },
      { code: "DZ-20", name: "Saïda", cities: [{ code: "DZ-20-SAI", name: "Saïda" }] },
      { code: "DZ-21", name: "Skikda", cities: [{ code: "DZ-21-SKI", name: "Skikda" }] },
      { code: "DZ-22", name: "Sidi Bel Abbès", cities: [{ code: "DZ-22-SBA", name: "Sidi Bel Abbès" }] },
      { code: "DZ-23", name: "Annaba", cities: [{ code: "DZ-23-ANN", name: "Annaba" }] },
      { code: "DZ-24", name: "Guelma", cities: [{ code: "DZ-24-GUE", name: "Guelma" }] },
      {
        code: "DZ-25",
        name: "Constantine",
        cities: [
          { code: "DZ-25-CZL", name: "Constantine" },
          { code: "DZ-25-KHR", name: "El Khroub" },
        ],
      },
      { code: "DZ-26", name: "Médéa", cities: [{ code: "DZ-26-MED", name: "Médéa" }] },
      { code: "DZ-27", name: "Mostaganem", cities: [{ code: "DZ-27-MOS", name: "Mostaganem" }] },
      {
        code: "DZ-28",
        name: "M'Sila",
        cities: [
          { code: "DZ-28-MSL", name: "M'Sila" },
          { code: "DZ-28-BSA", name: "Bou Saâda" },
        ],
      },
      { code: "DZ-29", name: "Mascara", cities: [{ code: "DZ-29-MAS", name: "Mascara" }] },
      {
        code: "DZ-30",
        name: "Ouargla",
        cities: [
          { code: "DZ-30-OUA", name: "Ouargla" },
          { code: "DZ-30-HMS", name: "Hassi Messaoud" },
        ],
      },
      {
        code: "DZ-31",
        name: "Oran",
        cities: [
          { code: "DZ-31-ORN", name: "Oran" },
          { code: "DZ-31-ESS", name: "Es Sénia" },
          { code: "DZ-31-BED", name: "Bir El Djir" },
        ],
      },
      { code: "DZ-32", name: "El Bayadh", cities: [{ code: "DZ-32-ELB", name: "El Bayadh" }] },
      { code: "DZ-33", name: "Illizi", cities: [{ code: "DZ-33-ILL", name: "Illizi" }] },
      { code: "DZ-34", name: "Bordj Bou Arréridj", cities: [{ code: "DZ-34-BBA", name: "Bordj Bou Arréridj" }] },
      { code: "DZ-35", name: "Boumerdès", cities: [{ code: "DZ-35-BMD", name: "Boumerdès" }] },
      { code: "DZ-36", name: "El Tarf", cities: [{ code: "DZ-36-ELT", name: "El Tarf" }] },
      { code: "DZ-37", name: "Tindouf", cities: [{ code: "DZ-37-TIN", name: "Tindouf" }] },
      { code: "DZ-38", name: "Tissemsilt", cities: [{ code: "DZ-38-TIS", name: "Tissemsilt" }] },
      { code: "DZ-39", name: "El Oued", cities: [{ code: "DZ-39-ELO", name: "El Oued" }] },
      { code: "DZ-40", name: "Khenchela", cities: [{ code: "DZ-40-KHN", name: "Khenchela" }] },
      { code: "DZ-41", name: "Souk Ahras", cities: [{ code: "DZ-41-SKA", name: "Souk Ahras" }] },
      { code: "DZ-42", name: "Tipaza", cities: [{ code: "DZ-42-TIP", name: "Tipaza" }] },
      { code: "DZ-43", name: "Mila", cities: [{ code: "DZ-43-MIL", name: "Mila" }] },
      { code: "DZ-44", name: "Aïn Defla", cities: [{ code: "DZ-44-ADF", name: "Aïn Defla" }] },
      { code: "DZ-45", name: "Naâma", cities: [{ code: "DZ-45-NAA", name: "Naâma" }] },
      { code: "DZ-46", name: "Aïn Témouchent", cities: [{ code: "DZ-46-ATE", name: "Aïn Témouchent" }] },
      { code: "DZ-47", name: "Ghardaïa", cities: [{ code: "DZ-47-GHA", name: "Ghardaïa" }] },
      { code: "DZ-48", name: "Relizane", cities: [{ code: "DZ-48-REL", name: "Relizane" }] },
      { code: "DZ-49", name: "Timimoun", cities: [{ code: "DZ-49-TMN", name: "Timimoun" }] },
      { code: "DZ-50", name: "Bordj Badji Mokhtar", cities: [{ code: "DZ-50-BBM", name: "Bordj Badji Mokhtar" }] },
      { code: "DZ-51", name: "Ouled Djellal", cities: [{ code: "DZ-51-ODJ", name: "Ouled Djellal" }] },
      { code: "DZ-52", name: "Béni Abbès", cities: [{ code: "DZ-52-BAB", name: "Béni Abbès" }] },
      { code: "DZ-53", name: "In Salah", cities: [{ code: "DZ-53-INS", name: "In Salah" }] },
      { code: "DZ-54", name: "In Guezzam", cities: [{ code: "DZ-54-ING", name: "In Guezzam" }] },
      { code: "DZ-55", name: "Touggourt", cities: [{ code: "DZ-55-TGG", name: "Touggourt" }] },
      { code: "DZ-56", name: "Djanet", cities: [{ code: "DZ-56-DJA", name: "Djanet" }] },
      { code: "DZ-57", name: "El M'Ghair", cities: [{ code: "DZ-57-EMG", name: "El M'Ghair" }] },
      { code: "DZ-58", name: "El Meniaa", cities: [{ code: "DZ-58-ELM", name: "El Meniaa" }] },
    ],
  },

  // ── SENEGAL (14 Regions) ──
  {
    countryCode: "SN",
    subdivisions: [
      {
        code: "SN-DK",
        name: "Dakar",
        cities: [
          {
            code: "SN-DK-DKR",
            name: "Dakar",
            districts: [
              { code: "SN-DK-DKR-PLT", name: "Plateau" },
              { code: "SN-DK-DKR-ALM", name: "Almadies" },
              { code: "SN-DK-DKR-MSC", name: "Mermoz-Sacré-Cœur" },
              { code: "SN-DK-DKR-YOF", name: "Yoff" },
              { code: "SN-DK-DKR-PAS", name: "Parcelles Assainies" },
            ],
          },
          { code: "SN-DK-PIK", name: "Pikine" },
          { code: "SN-DK-GUE", name: "Guédiawaye" },
          { code: "SN-DK-RUF", name: "Rufisque" },
          { code: "SN-DK-DMN", name: "Diamniadio" },
        ],
      },
      {
        code: "SN-DB",
        name: "Diourbel",
        cities: [
          { code: "SN-DB-DBL", name: "Diourbel" },
          { code: "SN-DB-TUB", name: "Touba" },
          { code: "SN-DB-MBK", name: "Mbacké" },
        ],
      },
      {
        code: "SN-FK",
        name: "Fatick",
        cities: [
          { code: "SN-FK-FTK", name: "Fatick" },
          { code: "SN-FK-FDG", name: "Foundiougne" },
        ],
      },
      {
        code: "SN-KA",
        name: "Kaffrine",
        cities: [{ code: "SN-KA-KAF", name: "Kaffrine" }],
      },
      {
        code: "SN-KL",
        name: "Kaolack",
        cities: [
          { code: "SN-KL-KLK", name: "Kaolack" },
          { code: "SN-KL-NDR", name: "Nioro du Rip" },
        ],
      },
      {
        code: "SN-KE",
        name: "Kédougou",
        cities: [{ code: "SN-KE-KDG", name: "Kédougou" }],
      },
      {
        code: "SN-KD",
        name: "Kolda",
        cities: [
          { code: "SN-KD-KLD", name: "Kolda" },
          { code: "SN-KD-VEL", name: "Vélingara" },
        ],
      },
      {
        code: "SN-LG",
        name: "Louga",
        cities: [
          { code: "SN-LG-LUG", name: "Louga" },
          { code: "SN-LG-LNG", name: "Linguère" },
        ],
      },
      {
        code: "SN-MT",
        name: "Matam",
        cities: [
          { code: "SN-MT-MTM", name: "Matam" },
          { code: "SN-MT-OUR", name: "Ourossogui" },
        ],
      },
      {
        code: "SN-SL",
        name: "Saint-Louis",
        cities: [
          { code: "SN-SL-STL", name: "Saint-Louis" },
          { code: "SN-SL-RCT", name: "Richard-Toll" },
          { code: "SN-SL-DAG", name: "Dagana" },
        ],
      },
      {
        code: "SN-SE",
        name: "Sédhiou",
        cities: [{ code: "SN-SE-SDH", name: "Sédhiou" }],
      },
      {
        code: "SN-TC",
        name: "Tambacounda",
        cities: [
          { code: "SN-TC-TMB", name: "Tambacounda" },
          { code: "SN-TC-BAK", name: "Bakel" },
        ],
      },
      {
        code: "SN-TH",
        name: "Thiès",
        cities: [
          { code: "SN-TH-THS", name: "Thiès" },
          { code: "SN-TH-MBO", name: "Mbour" },
          { code: "SN-TH-SAL", name: "Saly" },
          { code: "SN-TH-TIV", name: "Tivaouane" },
        ],
      },
      {
        code: "SN-ZG",
        name: "Ziguinchor",
        cities: [
          { code: "SN-ZG-ZIG", name: "Ziguinchor" },
          { code: "SN-ZG-BIG", name: "Bignona" },
          { code: "SN-ZG-OUS", name: "Oussouye" },
        ],
      },
    ],
  },

  // ── UNITED KINGDOM ──
  {
    countryCode: "GB",
    subdivisions: [
      {
        code: "GB-ENG",
        name: "England",
        cities: [
          { code: "GB-LON", name: "London" },
          { code: "GB-MAN", name: "Manchester" },
          { code: "GB-BIR", name: "Birmingham" },
          { code: "GB-LEE", name: "Leeds" },
        ],
      },
      {
        code: "GB-SCT",
        name: "Scotland",
        cities: [
          { code: "GB-EDI", name: "Edinburgh" },
          { code: "GB-GLA", name: "Glasgow" },
        ],
      },
      {
        code: "GB-WLS",
        name: "Wales",
        cities: [{ code: "GB-CRD", name: "Cardiff" }],
      },
      {
        code: "GB-NIR",
        name: "Northern Ireland",
        cities: [{ code: "GB-BFS", name: "Belfast" }],
      },
    ],
  },

  // ── UNITED STATES ──
  {
    countryCode: "US",
    subdivisions: [
      {
        code: "US-NY",
        name: "New York",
        cities: [{ code: "US-NYC", name: "New York City" }, { code: "US-BUF", name: "Buffalo" }],
      },
      {
        code: "US-CA",
        name: "California",
        cities: [
          { code: "US-LAX", name: "Los Angeles" },
          { code: "US-SFO", name: "San Francisco" },
          { code: "US-SAN", name: "San Diego" },
        ],
      },
      {
        code: "US-TX",
        name: "Texas",
        cities: [{ code: "US-HOU", name: "Houston" }, { code: "US-AUS", name: "Austin" }, { code: "US-DAL", name: "Dallas" }],
      },
      {
        code: "US-FL",
        name: "Florida",
        cities: [{ code: "US-MIA", name: "Miami" }, { code: "US-ORL", name: "Orlando" }],
      },
      {
        code: "US-IL",
        name: "Illinois",
        cities: [{ code: "US-CHI", name: "Chicago" }],
      },
      {
        code: "US-GA",
        name: "Georgia",
        cities: [{ code: "US-ATL", name: "Atlanta" }],
      },
    ],
  },

  // ── UNITED ARAB EMIRATES ──
  {
    countryCode: "AE",
    subdivisions: [
      {
        code: "AE-DXB",
        name: "Dubai",
        cities: [{ code: "AE-DXBC", name: "Dubai City" }],
      },
      {
        code: "AE-AUH",
        name: "Abu Dhabi",
        cities: [{ code: "AE-AUHC", name: "Abu Dhabi City" }],
      },
      {
        code: "AE-SHJ",
        name: "Sharjah",
        cities: [{ code: "AE-SHJC", name: "Sharjah City" }],
      },
    ],
  },

  // ── SAUDI ARABIA ──
  {
    countryCode: "SA",
    subdivisions: [
      {
        code: "SA-01",
        name: "Riyadh Region",
        cities: [{ code: "SA-RUH", name: "Riyadh" }],
      },
      {
        code: "SA-02",
        name: "Makkah Region",
        cities: [{ code: "SA-JED", name: "Jeddah" }, { code: "SA-MAK", name: "Mecca" }],
      },
      {
        code: "SA-04",
        name: "Eastern Province",
        cities: [{ code: "SA-DMM", name: "Dammam" }, { code: "SA-KHB", name: "Khobar" }],
      },
    ],
  },

  // ── GHANA ──
  {
    countryCode: "GH",
    subdivisions: [
      {
        code: "GH-AA",
        name: "Greater Accra Region",
        cities: [{ code: "GH-ACC", name: "Accra" }, { code: "GH-TEM", name: "Tema" }],
      },
      {
        code: "GH-AH",
        name: "Ashanti Region",
        cities: [{ code: "GH-KMS", name: "Kumasi" }],
      },
    ],
  },

  // ── KENYA ──
  {
    countryCode: "KE",
    subdivisions: [
      {
        code: "KE-30",
        name: "Nairobi County",
        cities: [{ code: "KE-NBI", name: "Nairobi City" }],
      },
      {
        code: "KE-28",
        name: "Mombasa County",
        cities: [{ code: "KE-MBA", name: "Mombasa City" }],
      },
    ],
  },

  // ── SOUTH AFRICA (9 Provinces) ──
  {
    countryCode: "ZA",
    subdivisions: [
      {
        code: "ZA-EC",
        name: "Eastern Cape",
        cities: [
          { code: "ZA-EC-PLZ", name: "Gqeberha" },
          { code: "ZA-EC-ELS", name: "East London" },
          { code: "ZA-EC-MKH", name: "Makhanda" },
          { code: "ZA-EC-MTH", name: "Mthatha" },
        ],
      },
      {
        code: "ZA-FS",
        name: "Free State",
        cities: [
          { code: "ZA-FS-BFN", name: "Bloemfontein" },
          { code: "ZA-FS-WEL", name: "Welkom" },
        ],
      },
      {
        code: "ZA-GP",
        name: "Gauteng",
        cities: [
          {
            code: "ZA-GP-JNB",
            name: "Johannesburg",
            districts: [
              { code: "ZA-GP-JNB-RSB", name: "Rosebank" },
              { code: "ZA-GP-JNB-BRF", name: "Braamfontein" },
              { code: "ZA-GP-JNB-RDB", name: "Randburg" },
              { code: "ZA-GP-JNB-FRW", name: "Fourways" },
            ],
          },
          { code: "ZA-GP-PRY", name: "Pretoria" },
          { code: "ZA-GP-SOW", name: "Soweto" },
          { code: "ZA-GP-SND", name: "Sandton" },
          { code: "ZA-GP-MID", name: "Midrand" },
          { code: "ZA-GP-CEN", name: "Centurion" },
          { code: "ZA-GP-BEN", name: "Benoni" },
        ],
      },
      {
        code: "ZA-KZN",
        name: "KwaZulu-Natal",
        cities: [
          { code: "ZA-KZN-DUR", name: "Durban" },
          { code: "ZA-KZN-PMB", name: "Pietermaritzburg" },
          { code: "ZA-KZN-UMH", name: "Umhlanga" },
          { code: "ZA-KZN-RCB", name: "Richards Bay" },
        ],
      },
      {
        code: "ZA-LP",
        name: "Limpopo",
        cities: [
          { code: "ZA-LP-PLK", name: "Polokwane" },
          { code: "ZA-LP-TZN", name: "Tzaneen" },
          { code: "ZA-LP-MKP", name: "Mokopane" },
        ],
      },
      {
        code: "ZA-MP",
        name: "Mpumalanga",
        cities: [
          { code: "ZA-MP-MBL", name: "Mbombela" },
          { code: "ZA-MP-EML", name: "eMalahleni" },
          { code: "ZA-MP-SEC", name: "Secunda" },
        ],
      },
      {
        code: "ZA-NC",
        name: "Northern Cape",
        cities: [
          { code: "ZA-NC-KIM", name: "Kimberley" },
          { code: "ZA-NC-UPT", name: "Upington" },
        ],
      },
      {
        code: "ZA-NW",
        name: "North West",
        cities: [
          { code: "ZA-NW-RST", name: "Rustenburg" },
          { code: "ZA-NW-MHK", name: "Mahikeng" },
          { code: "ZA-NW-POT", name: "Potchefstroom" },
          { code: "ZA-NW-KLK", name: "Klerksdorp" },
        ],
      },
      {
        code: "ZA-WC",
        name: "Western Cape",
        cities: [
          {
            code: "ZA-WC-CPT",
            name: "Cape Town",
            districts: [
              { code: "ZA-WC-CPT-CTB", name: "City Bowl" },
              { code: "ZA-WC-CPT-SPT", name: "Sea Point" },
              { code: "ZA-WC-CPT-CMB", name: "Camps Bay" },
              { code: "ZA-WC-CPT-CNT", name: "Century City" },
              { code: "ZA-WC-CPT-CLR", name: "Claremont" },
            ],
          },
          { code: "ZA-WC-STB", name: "Stellenbosch" },
          { code: "ZA-WC-PRL", name: "Paarl" },
          { code: "ZA-WC-GRG", name: "George" },
        ],
      },
    ],
  },

  // ── CANADA ──
  {
    countryCode: "CA",
    subdivisions: [
      {
        code: "CA-ON",
        name: "Ontario",
        cities: [{ code: "CA-TOR", name: "Toronto" }, { code: "CA-OTT", name: "Ottawa" }],
      },
      {
        code: "CA-QC",
        name: "Quebec",
        cities: [{ code: "CA-MTL", name: "Montreal" }],
      },
      {
        code: "CA-BC",
        name: "British Columbia",
        cities: [{ code: "CA-VAN", name: "Vancouver" }],
      },
    ],
  },
];

// Attach all 774 official Nigerian Local Government Areas (LGAs) as
// subdivision-level districts under each Nigerian state/FCT.
const nigeriaHierarchy = REGIONAL_HIERARCHIES.find((g) => g.countryCode === "NG");
if (nigeriaHierarchy) {
  for (const sub of nigeriaHierarchy.subdivisions) {
    sub.districts = buildNigeriaSubdivisionDistricts(sub.code);
  }
}

async function bulkUpsertLevel(items) {
  if (!items.length) return new Map();

  const ops = items.map(({ name, code, kind, parent, ancestors }) => {
    const normalizedCode = code.toUpperCase();
    return {
      updateOne: {
        filter: { code: normalizedCode },
        update: {
          $set: {
            name,
            code: normalizedCode,
            kind,
            ancestors,
            active: true,
          },
          $setOnInsert: {
            parent: parent || null,
          },
        },
        upsert: true,
      },
    };
  });

  await GeographicLocation.bulkWrite(ops, { ordered: false });

  const codes = items.map((item) => item.code.toUpperCase());
  const docs = await GeographicLocation.find({ code: { $in: codes } }).lean();
  const map = new Map();
  for (const doc of docs) map.set(doc.code, doc);
  return map;
}

async function seed() {
  const uri = process.env.DATABASE_URI;
  if (!uri) {
    console.error("No DATABASE_URI provided in environment.");
    process.exit(1);
  }

  console.log("Connecting to MongoDB...");
  await mongoose.connect(uri);
  console.log("Connected successfully.");

  // 1. Seed Continents
  console.log(`Seeding ${CONTINENTS.length} continents...`);
  const continentItems = CONTINENTS.map((cont) => ({
    name: cont.name,
    code: cont.code,
    kind: "continent",
    parent: null,
    ancestors: [],
  }));
  const continentMap = await bulkUpsertLevel(continentItems);
  const continentCount = continentItems.length;

  // 2. Seed Countries with Continent parent
  console.log(`Seeding ${ALL_COUNTRIES.length} countries under continents...`);
  const countryItems = ALL_COUNTRIES.map((c) => {
    const continentCode = COUNTRY_CONTINENT_MAP[c.code.toUpperCase()] || "CONT-AF";
    const continent = continentMap.get(continentCode);
    return {
      name: c.name,
      code: c.code,
      kind: "country",
      parent: continent ? continent._id : null,
      ancestors: continent ? [continent._id] : [],
    };
  });
  const countryMap = await bulkUpsertLevel(countryItems);
  const countryCount = countryItems.length;

  // 3. Seed Subdivisions
  const subdivisionItems = [];
  for (const group of REGIONAL_HIERARCHIES) {
    const country = countryMap.get(group.countryCode.toUpperCase());
    if (!country) {
      console.warn(`Country not found for code: ${group.countryCode}`);
      continue;
    }
    const continentId = country.parent;
    const countryAncestors = continentId ? [continentId, country._id] : [country._id];
    for (const sub of group.subdivisions) {
      subdivisionItems.push({
        name: sub.name,
        code: sub.code,
        kind: "subdivision",
        parent: country._id,
        ancestors: countryAncestors,
      });
    }
  }
  console.log(`Seeding ${subdivisionItems.length} subdivisions...`);
  const subdivisionMap = await bulkUpsertLevel(subdivisionItems);
  const subdivisionCount = subdivisionItems.length;

  // 4. Seed Cities + Subdivision-level Districts (e.g. Nigeria's 774 LGAs)
  const cityItems = [];
  const subDistrictItems = [];
  for (const group of REGIONAL_HIERARCHIES) {
    for (const sub of group.subdivisions) {
      const subDoc = subdivisionMap.get(sub.code.toUpperCase());
      if (!subDoc) continue;
      const subAncestors = [...subDoc.ancestors, subDoc._id];

      for (const city of sub.cities || []) {
        cityItems.push({
          name: city.name,
          code: city.code,
          kind: "city",
          parent: subDoc._id,
          ancestors: subAncestors,
        });
      }

      for (const district of sub.districts || []) {
        subDistrictItems.push({
          name: district.name,
          code: district.code,
          kind: "district",
          parent: subDoc._id,
          ancestors: subAncestors,
        });
      }
    }
  }
  console.log(
    `Seeding ${cityItems.length} cities and ${subDistrictItems.length} subdivision-level districts (LGAs)...`
  );
  const [cityMap, subDistrictMap] = await Promise.all([
    bulkUpsertLevel(cityItems),
    bulkUpsertLevel(subDistrictItems),
  ]);
  const cityCount = cityItems.length;

  // 5. Seed City-level Districts + Areas under Subdivision-level Districts
  const cityDistrictItems = [];
  const subDistrictAreaItems = [];
  for (const group of REGIONAL_HIERARCHIES) {
    for (const sub of group.subdivisions) {
      for (const city of sub.cities || []) {
        const cityDoc = cityMap.get(city.code.toUpperCase());
        if (!cityDoc) continue;
        const cityAncestors = [...cityDoc.ancestors, cityDoc._id];
        for (const district of city.districts || []) {
          cityDistrictItems.push({
            name: district.name,
            code: district.code,
            kind: "district",
            parent: cityDoc._id,
            ancestors: cityAncestors,
          });
        }
      }

      for (const district of sub.districts || []) {
        const distDoc = subDistrictMap.get(district.code.toUpperCase());
        if (!distDoc) continue;
        const distAncestors = [...distDoc.ancestors, distDoc._id];
        for (const area of district.areas || []) {
          subDistrictAreaItems.push({
            name: area.name,
            code: area.code,
            kind: "area",
            parent: distDoc._id,
            ancestors: distAncestors,
          });
        }
      }
    }
  }
  console.log(
    `Seeding ${cityDistrictItems.length} city-level districts and ${subDistrictAreaItems.length} district areas...`
  );
  const [cityDistrictMap] = await Promise.all([
    bulkUpsertLevel(cityDistrictItems),
    bulkUpsertLevel(subDistrictAreaItems),
  ]);
  const districtCount = subDistrictItems.length + cityDistrictItems.length;

  // 6. Seed Areas under City-level Districts or directly under Cities
  const lowerAreaItems = [];
  for (const group of REGIONAL_HIERARCHIES) {
    for (const sub of group.subdivisions) {
      for (const city of sub.cities || []) {
        const cityDoc = cityMap.get(city.code.toUpperCase());
        if (!cityDoc) continue;
        const cityAncestors = [...cityDoc.ancestors, cityDoc._id];

        for (const area of city.areas || []) {
          lowerAreaItems.push({
            name: area.name,
            code: area.code,
            kind: "area",
            parent: cityDoc._id,
            ancestors: cityAncestors,
          });
        }

        for (const district of city.districts || []) {
          const distDoc = cityDistrictMap.get(district.code.toUpperCase());
          if (!distDoc) continue;
          const distAncestors = [...distDoc.ancestors, distDoc._id];
          for (const area of district.areas || []) {
            lowerAreaItems.push({
              name: area.name,
              code: area.code,
              kind: "area",
              parent: distDoc._id,
              ancestors: distAncestors,
            });
          }
        }
      }
    }
  }
  if (lowerAreaItems.length) {
    console.log(`Seeding ${lowerAreaItems.length} city/district areas...`);
    await bulkUpsertLevel(lowerAreaItems);
  }
  const areaCount = subDistrictAreaItems.length + lowerAreaItems.length;

  const totalInDb = await GeographicLocation.countDocuments();

  console.log("======================================");
  console.log("Geographic Seeding with Continents Completed!");
  console.log(`- Continents: ${continentCount}`);
  console.log(`- Countries: ${countryCount}`);
  console.log(`- Subdivisions / States / Regions: ${subdivisionCount}`);
  console.log(`- Cities: ${cityCount}`);
  console.log(`- Districts (incl. LGAs): ${districtCount}`);
  console.log(`- Areas: ${areaCount}`);
  console.log(`- Total Records in Database: ${totalInDb}`);
  console.log("======================================");

  await mongoose.disconnect();
}

module.exports = {
  CONTINENTS,
  COUNTRY_CONTINENT_MAP,
  ALL_COUNTRIES,
  REGIONAL_HIERARCHIES,
  seed,
};

if (require.main === module) {
  seed().catch((err) => {
    console.error("Seeding error:", err);
    process.exit(1);
  });
}
