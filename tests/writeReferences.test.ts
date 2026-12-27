/**
 * Census: a person's or an API caller's write names only active members and records the caller sees, checked in one
 * place, lib/recordReferences.ts referenceErrors. It lists every call of a writer that saves record values as a member
 * and fails on one it doesn't judge, so the next surface can't skip the check. tests/recordApiConformance.test.ts
 * proves the check through the record API's routes.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");
const WRITER = /\b(saveAsCaller|saveDealAsCaller|createDealAsUser|editRecord|userSaveContext)\(/g;

/** Calls on a caller's write path: each passes the caller's scope, so the writer checks the references. */
const CHECKED = [
  // objects.write, writeScoped, and objects.writeFor through writeParty: the record page, the record API, the MCP record
  // tools, and an action's edit of a company or person (records.editRecord admits the patch's references with `op`).
  "convex/objects.ts#writeAs",
  "convex/objects.ts#saveDealAsCaller", // Deal automation creation delegates to the same reference-checked writer.
  "convex/objects.ts#createBatchRows",
  "convex/objects.ts#createManyAdmitted", // scoped create batch admits each row before the shared single writer
  "convex/objects.ts#bulkAs", // a list's bulk edit (objects.bulk, bulkScoped)
  "convex/objects.ts#updateRowsAdmitted", // canon_records update_rows (objects.updateRowsScoped): each row's own values
  "convex/deals.ts#create", "convex/deals.ts#createAdmitted", // New deal, the API's and MCP's deal create (deals.createScoped)
  "convex/automations.ts#perform", // A create_record checks references; create_task derives its links from the run.
  "convex/activityTargets.ts#logAsUser", // Log activity, POST /api/v1/activities, canon_activities log
  "convex/addPerson.ts#keepPhone", // a number typed for a person: the phone fields only
  "convex/records.ts#bulkRegister", // a list's bulk edit of companies or people
  "convex/accountHierarchy.ts#changeFields", // an approved account hierarchy field fix, as the approver's own edit
];

/** Calls that are not a caller naming values, and why. */
const NOT_A_CALLER: Record<string, string> = {
  "convex/lib/modules/intake.ts#commit": "Canon intake maps only standard lead text and status/source; any owner comes from trusted matching and is checked by leadOwner for active membership and lead access",
  "convex/lib/modules/intake.ts#resolveSubmission": "stored normalized answers map only standard lead text; the optional owner is derived from a visibility-checked candidate and checked by leadOwner, never supplied as a caller value",
  "convex/objects.ts#saveAsCaller": "the writer itself",
  "convex/objects.ts#saveDealLinesAsCaller": "line items: their deal and product are checked by saveDealLinesAsCaller",
  "convex/objects.ts#lifecycle": "an archive or restore names no values",
  "convex/automations.ts#writeRecord": "an automation's action, as the rule's principal, with the values an admin saved on the rule",
  "convex/calendarEvents.ts#logEvent": "calendar sync",
  "convex/calendarEvents.ts#followLink": "calendar sync: a known meeting's start, end and outcome only, no record references",
  "convex/bookings.ts#holdTime": "a booked meeting: the time, the notes a visitor typed and the member whose link it is, no record they name",
  "convex/bookings.ts#landed": "the person who booked, with their company and deal, as the member's own reads found them",
  "convex/lib/calls/purge.ts#purgeCall": "deletes the meeting a call logged",
  "convex/granola.ts#logMeeting": "meeting sync: records it matched from the meeting",
  "convex/callSuggestions.ts#finish": "a deal Canon suggested from a call, with the company it matched",
  "convex/dealLineItems.ts#amountFromLines": "writes the deal's amount only",
  "convex/stageSuggestions.ts#accept": "writes the deal's stage only, a pipeline value the suggestion stored, never a caller's record reference",
  "convex/offerings.ts#createFromResearch": "the workspace's first offering, from its own signup research: text fields only, no record references",
  "convex/offerings.ts#saveWebsiteRefresh": "website refresh writes only scalar pricing and competitor fields from its own capture and discovery",
  "convex/dialer.ts#setOutcome": "the dialer's call record",
  "convex/dialer.ts#logActivity": "the dialer's call record",
  "convex/leadConversion.ts#finish": "conversion writes the records it created or matched itself",
  "convex/leadConversion.ts#personOfLead": "conversion copies the lead's own fields to the person it becomes",
  "convex/leadConversion.ts#convertAs": "conversion writes the records it created or matched itself",
  "convex/lib/researchEnrich.ts#writeAndCharge": "a research run's answer",
  "convex/companyBasics.ts#save": "values a person kept from a website read: industry, country and employees only, no record references",
  "convex/records.ts#findEmailAs": "a lookup's answer over an address an email failed at: email and its status only, no record references",
  "convex/reach.ts#takeGuess": "an address Canon worked out: the email and its status only, no record references",
  "convex/reachActions.ts#keep": "an address, profile or number a page shows: no record references",
  "convex/failedEmails.ts#sayOnPerson": "whether a person's address works: the email status only, no record references",
  "convex/firstEmails.ts#add": "the address someone wrote from, kept on the person already at that company: the email only, no record references",
  "convex/lib/researchEnrich.ts#saveDeparture": "a job change check's answer",
  "convex/moduleRecords.ts#applyMeeting": "a module proposal a person approved",
  "convex/moduleRecords.ts#applyRecordRows": "a module proposal a person approved",
  "convex/devPerfSeed.ts#seedDb": "the local stack's seed",
  "convex/devSeed.ts#seedDealProspectsDb": "the local stack's seed",
};

/** Source files under `dirs`, relative to the root: the tree as it is, so the public export's copy reads its own. */
const sources = (...dirs: string[]) => dirs.flatMap((dir) => existsSync(join(ROOT, dir))
  ? readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" }).map((f) => `${dir}/${f}`).filter((f) => /\.tsx?$/.test(f) && !f.includes("/_generated/") && !f.includes("node_modules"))
  : []);

function callSites(): Map<string, string> {
  const files = sources("convex", "modules");
  const sites = new Map<string, string>();
  for (const file of files) {
    const text = readFileSync(join(ROOT, file), "utf8");
    const starts = [...text.matchAll(/^(?:export )?(?:const|async function|function) (\w+)/gm)];
    for (const call of text.matchAll(WRITER)) {
      if (/function\s*$/.test(text.slice(0, call.index))) continue;
      const at = starts.findLastIndex((s) => s.index! < call.index!);
      const body = text.slice(starts[at]!.index, starts[at + 1]?.index ?? text.length);
      sites.set(`${file}#${starts[at]![1]}`, body);
    }
  }
  return sites;
}

test("every writer call on a caller's write path checks its references, and every other is accounted for", () => {
  const sites = callSites();
  const judged = new Set([...CHECKED, ...Object.keys(NOT_A_CALLER)]);
  assert.deepEqual([...sites.keys()].filter((k) => !judged.has(k)), [], "a new call of a writer: pass the caller's scope (lib/recordReferences.ts), or say here why it names no caller's values");
  assert.deepEqual([...judged].filter((k) => !sites.has(k) && existsSync(join(ROOT, k.split("#")[0]!))), [], "listed here but no longer a call of a writer");
  for (const site of CHECKED) assert.match(sites.get(site)!, /callerReferenceErrors|referenceErrors|references|admitted|"edit"/, `${site} passes no caller scope`);
});

test("the dashboard, the record API and the MCP tools write through objects.writeScoped and bulkScoped", () => {
  const direct = sources("src").filter((f) => f !== "src/lib/gtm-parity-baseline.ts" && /api\.objects\.(write|bulk)\b/.test(readFileSync(join(ROOT, f), "utf8")));
  assert.deepEqual(direct, []);
});
