/** The exports people bring in (convex/lib/calls/pastedCall.ts), as each tool writes them. All people and companies are made up. */
import assert from "node:assert/strict";
import test from "node:test";
import { readPastedCall, type PastedCall } from "../convex/lib/calls/pastedCall.ts";

const NOW = Date.parse("2026-12-25T12:00:00Z");
function read(text: string, fileName?: string): PastedCall {
  const r = readPastedCall(text, { now: NOW, ...(fileName ? { fileName } : {}) });
  assert.ok(r.ok, r.ok ? "" : r.reason);
  return r.call;
}
const SAID = "Priya Shah: Thanks for making time. We run payroll by hand.\nSam Lee: What does that cost you: roughly?\nPriya Shah: About 40 hours a month.";
const names = (c: PastedCall) => c.speakers.map((s) => s.name);

test("the common exports read as the same turns", () => {
  const exports: Array<[string, string, string?]> = [
    ["Zoom .vtt", `WEBVTT\n\n1\n00:00:01.000 --> 00:00:04.000\nPriya Shah: Thanks for making time.\n\n2\n00:00:04.500 --> 00:00:06.000\nPriya Shah: We run payroll by hand.\n\n3\n00:00:07.000 --> 00:00:09.000\nSam Lee: What does that cost you: roughly?\n\n4\n00:01:10.000 --> 00:01:12.000\nPriya Shah: About 40 hours a month.\n`, "GMT20261221-150233_Recording.transcript.vtt"],
    ["Teams .vtt", `WEBVTT\n\n8f1c-1/12-0\n00:00:01.000 --> 00:00:04.000\n<v Priya Shah>Thanks for making time.\nWe run payroll by hand.</v>\n\n8f1c-1/13-0\n00:00:07.000 --> 00:00:09.000\n<v Sam Lee>What does that cost you: roughly?</v>\n\n8f1c-1/14-0\n00:01:10.000 --> 00:01:12.000\n<v Priya Shah>About 40 hours a month.</v>\n`],
    [".srt", `1\r\n00:00:01,000 --> 00:00:04,000\r\nPriya Shah: Thanks for making time.\r\nWe run payroll by hand.\r\n\r\n2\r\n00:00:07,000 --> 00:00:09,000\r\nSam Lee: What does that cost you: roughly?\r\n\r\n3\r\n00:01:10,000 --> 00:01:12,000\r\nPriya Shah: About 40 hours a month.\r\n`],
    ["Zoom captions", `[Priya Shah] 10:02:33\nThanks for making time.\nWe run payroll by hand.\n\n[Sam Lee] 10:02:41\nWhat does that cost you: roughly?\n\n[Priya Shah] 10:03:44\nAbout 40 hours a month.`],
    ["Google Meet", `Northwind intro (2026-12-21 10:02 GMT-5) - Transcript\nAttendees\nPriya Shah, Sam Lee\nTranscript\n00:00:00\n\nPriya Shah: Thanks for making time. We run payroll by hand.\nSam Lee: What does that cost you: roughly?\n00:01:00\n\nPriya Shah: About 40 hours a month.\nTranscription ended after 00:20:11`],
    ["Teams .docx text", `Priya Shah   0:03\nThanks for making time.\nWe run payroll by hand.\n\nSam Lee   0:12\nWhat does that cost you: roughly?\n\nPriya Shah   1:10\nAbout 40 hours a month.`],
    ["Fathom", `Northwind intro - December 21\nVIEW RECORDING - 32 mins (No highlights): https://fathom.example/share/abc\n\n---\n\n0:03 - Priya Shah (Northwind)\n  Thanks for making time. We run payroll by hand.\n\n0:12 - Sam Lee\n  What does that cost you: roughly?\n\n1:10 - Priya Shah (Northwind)\n  About 40 hours a month.`],
    ["Otter", `Priya Shah  0:03  \nThanks for making time. We run payroll by hand.\n\nSam Lee  0:12  \nWhat does that cost you: roughly?\n\nPriya Shah  1:10  \nAbout 40 hours a month.\n\nTranscribed by https://otter.ai`],
    ["Fireflies", `Northwind intro\nDate: Dec 21, 2026\n\nPriya Shah 00:03\nThanks for making time. We run payroll by hand.\n\nSam Lee 00:12\nWhat does that cost you: roughly?\n\nPriya Shah 01:10\nAbout 40 hours a month.`],
    ["timed lines", `[00:00:03] Priya Shah: Thanks for making time. We run payroll by hand.\n[00:00:12] Sam Lee: What does that cost you: roughly?\n[00:01:10] Priya Shah: About 40 hours a month.`],
    ["Markdown", `**Priya Shah:** Thanks for making time. We run payroll by hand.\n\n**Sam Lee:** What does that cost you: roughly?\n\n**Priya Shah:** About 40 hours a month.`],
    ["plain", SAID],
  ];
  for (const [tool, text, file] of exports) {
    const call = read(text, file);
    assert.equal(call.kind, "transcript", tool);
    assert.equal(call.text.replaceAll("Priya Shah (Northwind)", "Priya Shah"), SAID, tool);
    assert.deepEqual(names(call), ["Priya Shah", "Sam Lee"], tool);
    // What it gives comes back the same when it is read again.
    assert.equal(read(call.text).text, call.text, tool);
  }
});

test("the header says what it was and when", () => {
  const day = (text: string, file?: string) => { const c = read(text, file); return [c.title, c.when?.day ?? null, c.when?.at === null || !c.when ? null : new Date(c.when.at).toISOString()]; };
  assert.deepEqual(day(SAID, "GMT20261221-150233_Recording.transcript.vtt"), [null, "2026-12-21", "2026-12-21T15:02:33.000Z"]);
  assert.deepEqual(day(`Northwind intro (2026-12-21 10:02 GMT-5) - Transcript\nAttendees\nPriya Shah, Sam Lee\nTranscript\n${SAID}`), ["Northwind intro", "2026-12-21", "2026-12-21T15:02:00.000Z"]);
  assert.deepEqual(day(`Northwind intro - December 28\nVIEW RECORDING - 32 mins\n---\n${SAID}`), ["Northwind intro", "2025-12-28", null]);
  assert.deepEqual(day(SAID, "Northwind intro 21 Dec 2026.txt").slice(1), ["2026-12-21", null]);
  // The letter of a time zone is no "p" of "pm".
  const minutes = (when: string) => read(`Date: ${when}\n${SAID}`).when?.minutes;
  assert.deepEqual(["2026-12-21 10:30 PST", "2026-12-21 14:30 AEST", "2026-12-21 2:30 p.m. PT", "2026-12-21 2:30PM", "2026-12-21 2:30p"].map(minutes), [630, 870, 870, 870, 870]);
  // A day over the first line is no speaker.
  const dated = `Harborline and Canon - intro\nDec 23, 2026 10:00 AM\n\n${SAID}`;
  assert.deepEqual(day(dated).slice(0, 2), ["Harborline and Canon - intro", "2026-12-23"]);
  assert.deepEqual(names(read(dated)), ["Priya Shah", "Sam Lee"]);
  // "Ok 12:30" under a speaker is what they said, not who spoke.
  assert.equal(read("Priya Shah  0:03\nShall we say noon?\n\nSam Lee  0:12\nOk 12:30\n\nPriya Shah  0:20\nGreat, see you then.").text, "Priya Shah: Shall we say noon?\nSam Lee: Ok 12:30\nPriya Shah: Great, see you then.");
  // Two days share this way of writing it, and a day that is still to come is not when it was held.
  assert.deepEqual(day(SAID, "call 03-04.txt")[1], null);
  assert.deepEqual(day(`Date: 03/04/2026\n${SAID}`)[1], null);
  assert.deepEqual(day(`Date: 2027-02-01\n${SAID}`)[1], null);
});

test("notes stay as written, and an address goes with the name it fits", () => {
  const notes = "Call with Priya Shah from Northwind\n\nBudget: 40k\nTimeline: before March\nNext steps: send pricing to priya.shah@northwind.example and ops@northwind.example";
  const call = read(notes);
  assert.equal(call.kind, "notes");
  assert.equal(call.text, notes);
  assert.deepEqual(call.speakers, []);
  assert.deepEqual(call.emails, ["priya.shah@northwind.example", "ops@northwind.example"]);
  assert.deepEqual(read(`Attendees: Priya Shah <priya@northwind.example>, Speaker 2\n\n${SAID}`).speakers[0], { name: "Priya Shah", email: "priya@northwind.example" });
  assert.deepEqual(names(read("Speaker 1: Hello there.\nSpeaker 2: Hi, good to meet you.\nSpeaker 1: Shall we start?")), []);
});

test("text that is no call is refused, and a long one says how much is kept", () => {
  for (const text of ["", "ok", "%PDF-1.7 abc", "a\0b\0c".repeat(20), "name,domain,owner\nNorthwind,northwind.example,Sam\nContoso,contoso.example,Ana", '{"a":[1,2,3]}', "<!DOCTYPE html><html><body>Hi</body></html>", "WEBVTT\n\n00:01.000 --> 00:02.000\n\n"]) {
    assert.equal(readPastedCall(text, { now: NOW }).ok, false, text.slice(0, 20));
  }
  const long = read(Array.from({ length: 4_000 }, (_, i) => `${i % 2 ? "Sam Lee" : "Priya Shah"}: Sentence number ${i} about payroll and what comes next.`).join("\n"));
  assert.ok(long.kept < long.characters && long.kept <= 128_000);
  assert.ok(/next\.$/.test(long.text));
});
