import assert from "node:assert/strict";
import test from "node:test";
import { inCountry, textHref, textNumber } from "../convex/lib/textNumbers.ts";

test("a number opens a chat only once its country is known, and never an office line's", () => {
  const cases: Array<[raw: string, expected: string | null, to: string]> = [
    ["+44 (0)7700 900123", null, "+447700900123"], ["0044 7700 900123", "US", "+447700900123"], ["07700 900123", "GB", "+447700900123"],
    ["(415) 555-0177", "US", "+14155550177"], ["1-415-555-0177", "CA", "+14155550177"], ["06 30 123 4567", "HU", "+36301234567"],
    ["612 345 678", "ES", "+34612345678"], ["98765 43210", "IN", "+919876543210"], ["+52 1 55 1234 5678", null, "+525512345678"], ["+260 95 5123456", null, "+260955123456"], ["91 98765 43210", "IN", "+919876543210"],
  ];
  for (const [raw, expected, to] of cases) assert.deepEqual(textNumber(raw, expected), { to }, raw);
  // Nobody said where, or it reads as nothing there: a landline of that country may be a mobile of another.
  for (const [raw, expected] of [["07700 900123", null], ["07700 900123", "US"], ["020 7946 0123", "GB"]] as const) assert.deepEqual(textNumber(raw, expected), { problem: "country" }, raw);
  for (const raw of ["+44 7700 900123 ext 12", "+1 415 555 0177,,4", "+1 800 555 0177", "+44 20 7946 0123", "+49 800 1234567", "+12", "---", "call the front desk"]) assert.deepEqual(textNumber(raw, "GB"), { problem: "line" }, raw);
  assert.deepEqual(textNumber("(800) 555-0199", "US"), { problem: "line" });
  // Nor once a person says which country a landline is in.
  assert.deepEqual([inCountry("07700 900123", "GB"), inCountry("020 7946 0123", "GB")], ["+447700900123", null]);
  assert.equal(textHref("whatsapp", "+447700900123", "Hi & hello\n#1"), "https://wa.me/447700900123?text=Hi%20%26%20hello%0A%231");
});
