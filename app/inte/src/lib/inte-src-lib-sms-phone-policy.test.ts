import assert from "node:assert/strict";
import test from "node:test";
import { parsePhoneNumberWithError } from "libphonenumber-js/max";
import { checkSmsPhonePolicy, readSmsAllowedCountries } from "../../../prod/src/lib/prod-src-lib-sms-phone-policy.js";

const allowedCountries = readSmsAllowedCountries("CH,DE,SE");

test("SMS phone policy: valid CH, DE and SE numbers pass their country rules", () => {
  for (const [phone, country] of [
    ["+41791234567", "CH"], ["+4915123456789", "DE"], ["+46701234567", "SE"]
  ] as const) {
    assert.deepEqual(checkSmsPhonePolicy(phone, allowedCountries), { allowed: true, phone, country });
  }
});

test("SMS phone policy: adding IT in ENV enables Italian rules without code changes", () => {
  const phone = "+393351234567";
  assert.deepEqual(checkSmsPhonePolicy(phone, allowedCountries), { allowed: false, reason: "country_not_allowed" });
  assert.deepEqual(checkSmsPhonePolicy(phone, readSmsAllowedCountries("CH,DE,SE,IT")), {
    allowed: true, phone, country: "IT"
  });
  assert.deepEqual(checkSmsPhonePolicy(phone, readSmsAllowedCountries("CH,DE,SE")), {
    allowed: false, reason: "country_not_allowed"
  });
});

test("SMS phone types: valid fixed-line, premium and toll-free numbers are rejected", () => {
  for (const [country, phone, numberType] of [
    ["CH", "+41446681800", "FIXED_LINE"],
    ["CH", "+41900123456", "PREMIUM_RATE"],
    ["CH", "+41800123456", "TOLL_FREE"],
    ["DE", "+4930123456", "FIXED_LINE"],
    ["SE", "+46812345678", "FIXED_LINE"]
  ] as const) {
    const parsed = parsePhoneNumberWithError(phone, { extract: false });
    assert.equal(parsed.isValid(), true, phone);
    assert.equal(parsed.getType(), numberType, phone);
    assert.deepEqual(checkSmsPhonePolicy(phone, readSmsAllowedCountries(country)), { allowed: false, reason: "phone_invalid" });
  }
});

test("SMS phone types: ambiguous fixed-line-or-mobile plans remain supported", () => {
  for (const [country, phone] of [["US", "+12025550123"], ["CA", "+14165550123"]] as const) {
    const parsed = parsePhoneNumberWithError(phone, { extract: false });
    assert.equal(parsed.getType(), "FIXED_LINE_OR_MOBILE");
    assert.deepEqual(checkSmsPhonePolicy(phone, readSmsAllowedCountries(country)), { allowed: true, phone, country });
  }
});

test("SMS phone policy: shared calling codes do not bypass country restrictions", () => {
  assert.deepEqual(checkSmsPhonePolicy("+14165550123", readSmsAllowedCountries("US")), {
    allowed: false, reason: "country_not_allowed"
  });
  assert.deepEqual(checkSmsPhonePolicy("+12025550123", readSmsAllowedCountries("CA")), {
    allowed: false, reason: "country_not_allowed"
  });
});

test("SMS phone policy: invalid national lengths and malformed input are rejected", () => {
  for (const phone of [
    "+4179123456", "+417912345678", "+4915", "+491512345678901",
    "+4670123456", "+467012345678", "+41000000000",
    "0791234567", "+41791234567 ext 1", "call +41791234567", "+41791234567x1", ""
  ]) {
    assert.deepEqual(checkSmsPhonePolicy(phone, allowedCountries), { allowed: false, reason: "phone_invalid" }, phone);
  }
});

test("SMS phone policy: foreign, non-geographic and empty-allowlist destinations are blocked", () => {
  for (const phone of ["+33612345678", "+12025550123", "+80012345678"]) {
    assert.deepEqual(checkSmsPhonePolicy(phone, allowedCountries), { allowed: false, reason: "country_not_allowed" });
  }
  assert.deepEqual(checkSmsPhonePolicy("+41791234567", []), { allowed: false, reason: "country_not_allowed" });
});
