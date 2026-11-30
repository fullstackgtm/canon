import assert from "node:assert/strict";
import test from "node:test";
import { bareDomain } from "../engine/src/portable/domain.ts";
import { fnv1a, fnv1a32 } from "../engine/src/portable/hash.ts";
import { readSseEvents } from "../engine/src/portable/sse.ts";
import { normalizeAccountDomain } from "../engine/src/signals.ts";
import { judgeRunId } from "../engine/src/judge.ts";

test("fnv1a matches the FNV-1a 32-bit reference values the engine's ids were minted with", () => {
  assert.equal(fnv1a(""), "811c9dc5");
  assert.equal(fnv1a("a"), "e40c292c");
  assert.equal(fnv1a("foobar"), "bf9cf968");
  assert.equal(fnv1a32("a").toString(36), (0xe40c292c).toString(36));
  assert.equal(judgeRunId("run-1"), `jdg_${fnv1a("run-1")}`);
});

test("bareDomain trims, lowercases and strips the scheme, www and path, as the callers it replaced did", () => {
  assert.equal(bareDomain("  HTTPS://www.Acme.com/about?x=1 "), "acme.com");
  assert.equal(bareDomain("http://sub.acme.io"), "sub.acme.io");
  assert.equal(bareDomain("acme.com:8080/x"), "acme.com:8080");
  assert.equal(bareDomain(undefined), "");
  assert.equal(bareDomain("   "), "");
  assert.equal(normalizeAccountDomain("WWW.Acme.com/"), "acme.com");
});

test("readSseEvents yields each data line's JSON across chunk splits, skipping [DONE], blanks and junk", async () => {
  const text = 'event: message\ndata: {"n":1}\n\n: comment\ndata: [DONE]\ndata:\ndata: not json\ndata: {"n":2}\r\ndata: {"n":3}';
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < text.length; i += 7) controller.enqueue(encoder.encode(text.slice(i, i + 7)));
      controller.close();
    },
  });
  const events: unknown[] = [];
  for await (const event of readSseEvents(body)) events.push(event);
  assert.deepEqual(events, [{ n: 1 }, { n: 2 }, { n: 3 }]);
});
