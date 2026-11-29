const HONORIFICS = new Set([
  "MR",
  "MRS",
  "MS",
  "MISS",
  "DR",
  "PROF",
  "ENGR",
  "ALH",
  "ALHAJI",
  "ALHAJA",
  "CHIEF",
  "BARR",
  "HON",
  "REV",
  "PASTOR",
  "SIR",
  "LADY",
]);

function normalizeText(value) {
  if (typeof value !== "string") return "";
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/['’`]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function extractTokens(value) {
  const normalized = normalizeText(value);
  if (!normalized) return [];
  const rawTokens = normalized
    .split(" ")
    .filter((token) => token.length > 0 && !HONORIFICS.has(token));
  const substantive = rawTokens.filter((token) => token.length >= 2);
  return substantive.length > 0 ? substantive : rawTokens;
}

function buildPartCandidates(value) {
  const tokens = extractTokens(value);
  if (tokens.length > 1) {
    const joined = tokens.join("");
    return [...new Set([...tokens, joined])];
  }
  return tokens;
}

/**
 * Checks whether a resolved bank account holder name matches the user's legal
 * firstName + surname (requiring distinct token matches for both given name and surname).
 */
function evaluateBankAccountNameMatch({ accountName, firstName, surname }) {
  const cleanFirst = typeof firstName === "string" ? firstName.trim() : "";
  const cleanSurname = typeof surname === "string" ? surname.trim() : "";
  const legalFullName = [cleanFirst, cleanSurname].filter(Boolean).join(" ");

  const bankTokens = extractTokens(accountName);
  const firstCandidates = buildPartCandidates(cleanFirst);
  const surnameCandidates = buildPartCandidates(cleanSurname);

  if (!bankTokens.length || !firstCandidates.length || !surnameCandidates.length) {
    return {
      matches: false,
      legalFullName,
      resolvedAccountName: typeof accountName === "string" ? accountName.trim() : "",
    };
  }

  // Try assigning distinct bank token indices to firstName and surname
  let matches = false;
  for (let i = 0; i < bankTokens.length && !matches; i += 1) {
    const btFirst = bankTokens[i];
    const firstHit =
      firstCandidates.includes(btFirst) ||
      (i + 1 < bankTokens.length && firstCandidates.includes(btFirst + bankTokens[i + 1]));
    if (!firstHit) continue;

    for (let j = 0; j < bankTokens.length; j += 1) {
      if (i === j) continue;
      const btLast = bankTokens[j];
      const lastHit =
        surnameCandidates.includes(btLast) ||
        (j + 1 < bankTokens.length && j + 1 !== i && surnameCandidates.includes(btLast + bankTokens[j + 1]));
      if (lastHit) {
        matches = true;
        break;
      }
    }
  }

  return {
    matches,
    legalFullName,
    resolvedAccountName: typeof accountName === "string" ? accountName.trim() : "",
  };
}

module.exports = {
  evaluateBankAccountNameMatch,
  extractTokens,
};
