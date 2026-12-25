import assert from "node:assert/strict";
import { test } from "node:test";
import { typedDay } from "../src/lib/typed-day.ts";

test("a date typed with a two-digit year is saved in this century or the last, not the first", () => {
  assert.equal(typedDay("1/1/25"), "2025-01-01");
  assert.equal(typedDay("3-4-75"), "1975-03-04");
  assert.equal(typedDay("2/30/25"), null);
});
