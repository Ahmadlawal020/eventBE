const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ALLOWED_PARENTS } = require("../services/management/geography.service");
const {
  CONTINENTS,
  COUNTRY_CONTINENT_MAP,
  ALL_COUNTRIES,
  REGIONAL_HIERARCHIES,
} = require("../scripts/seedGeography");

const CODE_PATTERN = /^[A-Z0-9_-]{2,40}$/;

test("ALLOWED_PARENTS enforces valid parent-child hierarchy levels", () => {
  assert.deepEqual(ALLOWED_PARENTS.continent, []);
  assert.deepEqual(ALLOWED_PARENTS.country, ["continent"]);
  assert.deepEqual(ALLOWED_PARENTS.subdivision, ["country"]);
  assert.deepEqual(ALLOWED_PARENTS.city, ["subdivision", "country"]);
  assert.deepEqual(ALLOWED_PARENTS.district, ["city", "subdivision"]);
  assert.deepEqual(ALLOWED_PARENTS.area, ["district", "city", "subdivision"]);

  assert.equal(ALLOWED_PARENTS.subdivision.includes("continent"), false);
  assert.equal(ALLOWED_PARENTS.subdivision.includes("city"), false);
  assert.equal(ALLOWED_PARENTS.city.includes("continent"), false);
  assert.equal(ALLOWED_PARENTS.city.includes("district"), false);
  assert.equal(ALLOWED_PARENTS.district.includes("country"), false);
  assert.equal(ALLOWED_PARENTS.area.includes("continent"), false);
});

test("seedGeography dataset has unique valid codes and complete country mappings", () => {
  const seenCodes = new Set();
  const continentCodes = new Set(CONTINENTS.map((c) => c.code.toUpperCase()));
  const countryCodes = new Set(ALL_COUNTRIES.map((c) => c.code.toUpperCase()));

  const recordCode = (code, label) => {
    const normalized = String(code || "").toUpperCase();
    assert.match(normalized, CODE_PATTERN, `${label} has invalid code: ${code}`);
    assert.equal(
      seenCodes.has(normalized),
      false,
      `Duplicate code detected for ${label}: ${normalized}`,
    );
    seenCodes.add(normalized);
  };

  for (const cont of CONTINENTS) {
    assert.ok(cont.name && cont.name.length <= 100);
    recordCode(cont.code, `continent ${cont.name}`);
  }

  for (const country of ALL_COUNTRIES) {
    assert.ok(country.name && country.name.length <= 100);
    const code = country.code.toUpperCase();
    recordCode(code, `country ${country.name}`);
    const contCode = COUNTRY_CONTINENT_MAP[code];
    assert.ok(
      contCode && continentCodes.has(contCode),
      `Country ${code} missing valid continent mapping (got ${contCode})`,
    );
  }

  for (const group of REGIONAL_HIERARCHIES) {
    const cc = group.countryCode.toUpperCase();
    assert.ok(countryCodes.has(cc), `Hierarchy country ${cc} not in ALL_COUNTRIES`);
    for (const sub of group.subdivisions) {
      assert.ok(sub.name && sub.name.length <= 100);
      recordCode(sub.code, `${cc} subdivision ${sub.name}`);
      assert.ok(
        Array.isArray(sub.cities) && sub.cities.length >= 1,
        `${cc} subdivision ${sub.code} must have at least 1 city`,
      );
      for (const city of sub.cities) {
        assert.ok(city.name && city.name.length <= 100);
        recordCode(city.code, `${sub.code} city ${city.name}`);
        for (const district of city.districts || []) {
          assert.ok(district.name && district.name.length <= 100);
          recordCode(district.code, `${city.code} district ${district.name}`);
          for (const area of district.areas || []) {
            assert.ok(area.name && area.name.length <= 100);
            recordCode(area.code, `${district.code} area ${area.name}`);
          }
        }
        for (const area of city.areas || []) {
          assert.ok(area.name && area.name.length <= 100);
          recordCode(area.code, `${city.code} area ${area.name}`);
        }
      }
      for (const district of sub.districts || []) {
        assert.ok(district.name && district.name.length <= 100);
        recordCode(district.code, `${sub.code} district ${district.name}`);
        for (const area of district.areas || []) {
          assert.ok(area.name && area.name.length <= 100);
          recordCode(area.code, `${district.code} area ${area.name}`);
        }
      }
    }
  }
});

test("seedGeography includes exact subdivision counts for target African countries", () => {
  const expected = {
    NG: 37,
    EG: 27,
    MA: 12,
    DZ: 58,
    SN: 14,
    ZA: 9,
  };

  for (const [countryCode, count] of Object.entries(expected)) {
    const group = REGIONAL_HIERARCHIES.find((g) => g.countryCode === countryCode);
    assert.ok(group, `Missing regional hierarchy for ${countryCode}`);
    assert.equal(
      group.subdivisions.length,
      count,
      `Expected ${count} subdivisions for ${countryCode}, got ${group.subdivisions.length}`,
    );
    for (const sub of group.subdivisions) {
      assert.ok(
        Array.isArray(sub.cities) && sub.cities.length >= 1,
        `${countryCode}/${sub.code} (${sub.name}) must have at least 1 city`,
      );
    }
  }
});

test("seedGeography includes all 774 Nigerian LGAs under their 37 states/FCT", () => {
  const ng = REGIONAL_HIERARCHIES.find((g) => g.countryCode === "NG");
  assert.ok(ng, "Missing NG hierarchy");
  assert.equal(ng.subdivisions.length, 37);

  let totalLgas = 0;
  const byCode = {};
  for (const sub of ng.subdivisions) {
    assert.ok(
      Array.isArray(sub.districts) && sub.districts.length >= 1,
      `NG/${sub.code} (${sub.name}) must include LGAs in sub.districts`,
    );
    const seenNames = new Set();
    for (const lga of sub.districts) {
      const normalized = lga.name.trim().toLowerCase();
      assert.equal(
        seenNames.has(normalized),
        false,
        `Duplicate LGA name in ${sub.code}: ${lga.name}`,
      );
      seenNames.add(normalized);
    }
    byCode[sub.code] = sub.districts;
    totalLgas += sub.districts.length;
  }

  assert.equal(totalLgas, 774, `Expected 774 total Nigerian LGAs, got ${totalLgas}`);
  assert.equal(byCode["NG-BA"].length, 20);
  assert.ok(byCode["NG-BA"].some((d) => d.name === "Gamawa"));
  assert.equal(byCode["NG-RI"].length, 23);
  assert.ok(byCode["NG-RI"].some((d) => d.name === "Okrika"));
  assert.equal(byCode["NG-LA"].length, 20);
  assert.equal(byCode["NG-KN"].length, 44);
  assert.equal(byCode["NG-FC"].length, 6);
});
