const { dayOf } = require("./bookingAttendance.service");
const { resolveVenueTimeZone } = require("./locationTimeZone");
const weekendDay = (value, timeZone) => [0, 6].includes(new Date(dayOf(value, timeZone) + "T12:00:00Z").getUTCDay());
function minimumDuration(venue, day) {
  const tz = resolveVenueTimeZone(venue);
  const hasWeekend = venue.weekendPricingEnabled !== false && venue.weekendPrice?.amount > 0;
  const price = weekendDay(day, tz) && hasWeekend ? venue.weekendPrice : venue.basePrice;
  return Math.max(1,
    venue.basePrice?.unit === "hour" ? Number(price?.minDuration || venue.basePrice?.minDuration || 1) : 1);
}
module.exports = { weekendDay, minimumDuration };
