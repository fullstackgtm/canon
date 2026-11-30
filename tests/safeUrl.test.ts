import assert from "node:assert/strict";
import test from "node:test";
import { safeDecode, safeDomainUrl, safeHttpUrl, safeInternalPath } from "../convex/lib/safeUrl.ts";
import { serializeCsvRows } from "../src/lib/csv-export.ts";

test("only plain http(s) web addresses become outside links", () => {
  assert.equal(safeHttpUrl("https://acme.com/a?b=1"), "https://acme.com/a?b=1");
  assert.equal(safeHttpUrl("  http://acme.com "), "http://acme.com/");
  for (const bad of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,<b>", "vbscript:x", "//evil.com", "acme.com", "https://user:pw@acme.com", "https://user@acme.com", "", "   ", null, undefined, 42, {}]) {
    assert.equal(safeHttpUrl(bad), null, String(bad));
  }
});

test("a bare domain links as https only when it is one hostname", () => {
  assert.equal(safeDomainUrl("acme.com"), "https://acme.com/");
  assert.equal(safeDomainUrl("sub.acme.co.uk."), "https://sub.acme.co.uk/");
  for (const bad of ["acme", "acme.com/path", "evil.com@acme.com", "javascript:alert(1)", "acme .com", "https://acme.com", "acme.-com", "127.0.0.10", "", null]) assert.equal(safeDomainUrl(bad), null, String(bad));
});

test("an internal path stays on the site: no protocol-relative, backslash, scheme or control-character escapes", () => {
  for (const ok of ["/dashboard", "/dashboard/m/inbound/s/1?x=%2F#h", "/"]) assert.equal(safeInternalPath(ok), ok);
  for (const bad of ["//evil.com", "/\\evil.com", "/a\\b", "https://evil.com", "javascript:alert(1)", "dashboard", "/a\nb", "/a\tb", "", null, undefined]) {
    assert.equal(safeInternalPath(bad), null, JSON.stringify(bad));
  }
});

test("a malformed percent sequence decodes to itself instead of throwing", () => {
  assert.equal(safeDecode("a%7Cb"), "a|b");
  assert.equal(safeDecode("%E0%A4%A"), "%E0%A4%A");
  assert.equal(safeDecode("100%"), "100%");
});

test("a deals export neutralizes every formula prefix and keeps numbers and dates as they are", () => {
  const csv = serializeCsvRows([
    ["Deal", "Account", "Amount", "Close date"],
    ["=HYPERLINK(\"http://x\")", "+cmd|' /C calc'!A0", "-500.00", "2026-01-31"],
    ["@SUM(1)", "\tTab", "\rCR", "-2+3"],
  ]).split("\n");
  assert.equal(csv[1], `"'=HYPERLINK(""http://x"")",'+cmd|' /C calc'!A0,-500.00,2026-01-31`);
  assert.equal(csv[2].split(",")[0], "'@SUM(1)");
  assert.ok(csv[2].includes("'\tTab"));
  assert.ok(csv.join("\n").includes("'\rCR"));
  assert.ok(csv[2].endsWith(",'-2+3"));
});

test("a notification link (convex/lib/notifications.ts on write, the bell on render) is kept only as a path here", () => {
  const kept = ["/dashboard/m/inbound/s/1", "//evil.com/phish", "https://evil.com", "javascript:alert(1)", "/\\evil.com"].map(safeInternalPath);
  assert.deepEqual(kept, ["/dashboard/m/inbound/s/1", null, null, null, null]);
});
