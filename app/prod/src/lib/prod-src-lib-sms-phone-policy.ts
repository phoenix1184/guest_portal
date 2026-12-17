import { getCountries, parsePhoneNumberWithError, type CountryCode } from "libphonenumber-js/max";

const supportedCountries = new Set<string>(getCountries());

export function readSmsAllowedCountries(value: string | undefined): readonly CountryCode[] {
  const countries = value?.split(",").map(country => country.trim().toUpperCase());
  if (!countries?.length || countries.some(country =>
    !/^[A-Z]{2}$/.test(country) || !supportedCountries.has(country)) ||
    new Set(countries).size !== countries.length) {
    throw new Error("SMS_ALLOWED_COUNTRIES must be a non-empty comma-separated list of supported country codes without duplicates");
  }
  return Object.freeze(countries as CountryCode[]);
}

export type SmsPhonePolicyResult =
  | { allowed: true; phone: string; country: CountryCode }
  | { allowed: false; reason: "phone_invalid" | "country_not_allowed" };

export function checkSmsPhonePolicy(
  phone: string, allowedCountries: readonly CountryCode[]
): SmsPhonePolicyResult {
  if (typeof phone !== "string" || !/^\+[1-9]\d{7,14}$/.test(phone)) {
    return { allowed: false, reason: "phone_invalid" };
  }
  try {
    const parsed = parsePhoneNumberWithError(phone, { extract: false });
    if (parsed.number !== phone || parsed.ext || !parsed.isPossible() || !parsed.isValid()) {
      return { allowed: false, reason: "phone_invalid" };
    }
    if (!parsed.country || !allowedCountries.includes(parsed.country)) {
      return { allowed: false, reason: "country_not_allowed" };
    }
    const numberType = parsed.getType();
    if (numberType !== "MOBILE" && numberType !== "FIXED_LINE_OR_MOBILE") {
      return { allowed: false, reason: "phone_invalid" };
    }
    return { allowed: true, phone: parsed.number, country: parsed.country };
  } catch {
    return { allowed: false, reason: "phone_invalid" };
  }
}
