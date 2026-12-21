const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const countriesData = require("../data/address/countries.json");
const countries = countriesData.countries || countriesData;
const locationTz = require("../services/locationTimeZone");
const { bookingSessions, dayOf, instant } = require("../services/bookingAttendance.service");
const { applyGuidanceDefaults } = require("../services/eventSettings.service");
const EventSettings = require("../models/management/eventSettings.schema");

const {
  COUNTRY_TIME_ZONES,
  DEFAULT_TIME_ZONE,
  isValidTimeZone,
  hasLocationCountry,
  resolveTimeZoneFromLocation,
  resolveVenueTimeZone,
  resolveEventTimeZone,
} = locationTz;

test("every country in countries.json resolves to a valid IANA time zone", () => {
  const codes = Object.keys(countries);
  assert.equal(codes.length, 252);
  for (const code of codes) {
    assert.ok(COUNTRY_TIME_ZONES[code], `Missing timezone mapping for ${code}`);
    assert.ok(isValidTimeZone(COUNTRY_TIME_ZONES[code]), `Invalid timezone ${COUNTRY_TIME_ZONES[code]} for ${code}`);
    assert.equal(
      resolveTimeZoneFromLocation({ countryCode: code }),
      COUNTRY_TIME_ZONES[code],
    );
  }
});

test("multi-timezone countries refine by state/locality and coordinates", () => {
  assert.equal(resolveTimeZoneFromLocation({ countryCode: "US", city: "New York", locality: "NY" }), "America/New_York");
  assert.equal(resolveTimeZoneFromLocation({ countryCode: "US", city: "Los Angeles", locality: "California" }), "America/Los_Angeles");
  assert.equal(resolveTimeZoneFromLocation({ countryCode: "US", city: "Chicago", area: "Illinois" }), "America/Chicago");
  assert.equal(resolveTimeZoneFromLocation({ countryCode: "US", coordinates: { latitude: 34.05, longitude: -118.24 } }), "America/Los_Angeles");
  assert.equal(resolveTimeZoneFromLocation({ countryCode: "CA", locality: "BC" }), "America/Vancouver");
  assert.equal(resolveTimeZoneFromLocation({ countryCode: "CA", locality: "Ontario" }), "America/Toronto");
  assert.equal(resolveTimeZoneFromLocation({ countryCode: "AU", locality: "WA" }), "Australia/Perth");
  assert.equal(resolveTimeZoneFromLocation({ countryCode: "AU", locality: "NSW" }), "Australia/Sydney");
  assert.equal(resolveTimeZoneFromLocation({ countryCode: "BR", locality: "AM" }), "America/Manaus");
  assert.equal(resolveTimeZoneFromLocation({ countryCode: "MX", locality: "BC" }), "America/Tijuana");
  assert.equal(resolveTimeZoneFromLocation({ countryCode: "GB", city: "London" }), "Europe/London");
  assert.equal(resolveTimeZoneFromLocation({ country: "Japan" }), "Asia/Tokyo");
  assert.equal(hasLocationCountry({ countryCode: "GB" }), true);
  assert.equal(hasLocationCountry({ city: "London" }), false);
});

test("venue and event timezone resolvers honor explicit tz before location fallback", () => {
  assert.equal(resolveVenueTimeZone({ bookingTimeZone: "Asia/Tokyo", timeZone: "Europe/London" }), "Asia/Tokyo");
  assert.equal(resolveVenueTimeZone({ location: { countryCode: "FR" } }), "Europe/Paris");
  assert.equal(resolveVenueTimeZone(null, "Europe/Berlin"), "Europe/Berlin");
  assert.equal(resolveVenueTimeZone(null), DEFAULT_TIME_ZONE);
  assert.equal(resolveEventTimeZone({ schedule: { timeZone: "Europe/London" }, location: { countryCode: "US", locality: "NY" } }), "Europe/London");
  assert.equal(resolveEventTimeZone({ location: { countryCode: "JP" } }), "Asia/Tokyo");
});

test("bookingAttendance uses venue or booking timezone including DST transitions", () => {
  // Europe/London summer (BST = UTC+1)
  assert.equal(dayOf("2027-06-15T23:30:00.000Z", "Europe/London"), "2027-06-16");
  assert.equal(new Date(instant("2027-06-15", 540, "Europe/London")).toISOString(), "2027-06-15T08:00:00.000Z");
  // Europe/London winter (GMT = UTC+0)
  assert.equal(new Date(instant("2027-01-15", 540, "Europe/London")).toISOString(), "2027-01-15T09:00:00.000Z");

  // America/New_York EDT (UTC-4) vs EST (UTC-5)
  assert.equal(dayOf("2027-06-15T02:00:00.000Z", "America/New_York"), "2027-06-14");
  const summerSessions = bookingSessions({
    bookingTimeZone: "America/New_York",
    bookingUnit: "hour",
    selectedDates: [{ date: "2027-06-15", startTime: "09:00", endTime: "12:00" }],
  });
  assert.equal(summerSessions[0].startsAt, "2027-06-15T13:00:00.000Z");
  assert.equal(summerSessions[0].endsAt, "2027-06-15T16:00:00.000Z");

  const winterSessions = bookingSessions({
    venueSnapshot: { timeZone: "America/New_York" },
    bookingUnit: "hour",
    selectedDates: [{ date: "2027-01-15", startTime: "09:00", endTime: "12:00" }],
  });
  assert.equal(winterSessions[0].startsAt, "2027-01-15T14:00:00.000Z");
  assert.equal(winterSessions[0].endsAt, "2027-01-15T17:00:00.000Z");
});

test("applyGuidanceDefaults derives schedule timeZone from location country", () => {
  const settings = new EventSettings().toObject();
  const defaulted = applyGuidanceDefaults(
    { location: { countryCode: "GB", city: "London" }, schedule: { timeZone: "Africa/Lagos" } },
    settings,
  );
  assert.equal(defaulted.schedule.timeZone, "Europe/London");

  const noCountry = applyGuidanceDefaults({ schedule: {} }, settings);
  assert.equal(noCountry.schedule.timeZone, "Africa/Lagos");
});

test("server and client locationTimeZone modules remain byte-identical", () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, "../services/locationTimeZone.js"), "utf8");
  const clientSrc = fs.readFileSync(path.join(__dirname, "../../munasaba/lib/locationTimeZone.js"), "utf8");
  assert.equal(serverSrc, clientSrc);
});
