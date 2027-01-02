const crypto = require("crypto");

// Produces a stable, 8-character referral code per user.
// "MN" prefix (2 chars) + last 6 uppercase base-36 digits = 8 chars total.
// When attempt > 0 (collision fallback), hashes `${id}:${attempt}` for a distinct code.
const codeForUser = (id, attempt = 0) => {
  if (attempt === 0) {
    return "MN" + BigInt("0x" + String(id)).toString(36).toUpperCase().slice(-6).padStart(6, "0");
  }
  const digestHex = crypto.createHash("sha256").update(`${id}:${attempt}`).digest("hex").slice(0, 12);
  return "MN" + BigInt("0x" + digestHex).toString(36).toUpperCase().slice(-6).padStart(6, "0");
};

module.exports = { codeForUser };
