/**
 * Census: until the narrow step of docs/object-contract.md W4, a change to a field the register still keeps (a contact's
 * emailStatus) is no change of the record to anything a workspace sees. One rule decides it, lib/objects/registerKept.ts
 * outwardBody. This lists every reader of ledger entries and fails on one that is neither routed through the rule nor
 * named here as internal, and checks that the rule's pure consumers drop such a change.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { mayTrigger, triggerFires } from "../convex/lib/automations.ts";
import type { EntryBody } from "../convex/lib/objects/fold.ts";
import { resolveObjectDef, STANDARD_OBJECTS } from "../convex/lib/objects/registry.ts";
import { outwardBody } from "../convex/lib/objects/registerKept.ts";
import { eventOf } from "../convex/lib/recordWebhooks.ts";

const ROOT = join(import.meta.dirname, "..");

/** Readers that show a workspace its entries: each reads them through outwardBody. */
const OUTWARD: Record<string, string> = {
  "convex/objects.ts": "objects.history, a record's history",
  "convex/recordWebhooks.ts": "record webhooks, through lib/recordWebhooks.ts eventOf",
  "convex/automations.ts": "automation triggers and replays, through lib/automations.ts mayTrigger and triggerFires",
  "convex/moduleJobs.ts": "module watches (readFeed)",
};
const RULE_IN: Record<string, string> = {
  "convex/recordWebhooks.ts": "convex/lib/recordWebhooks.ts",
  "convex/automations.ts": "convex/lib/automations.ts",
};

/** Readers that fold, copy or check entries for Canon itself, and why a register-kept field is theirs to see. */
const INTERNAL: Record<string, string> = {
  "convex/ledgerFeed.ts": "the record service's projector, which writes back only REGISTER_COLUMNS",
  "convex/canon.ts": "whether a stream has entries, and its head version",
  "convex/canonEntities.ts": "whether a stream has started",
  "convex/recordMerges.ts": "a merge's fold of each record",
  "convex/associations.ts": "an edge's last entry",
  "convex/hubspotImport.ts": "an imported engagement's fold",
  "convex/lib/outbound/recipients.ts": "a contact's head version against its hot row",
  "convex/workspaceImport.ts": "a workspace import's copy of the ledger",
  "convex/lib/workspaceArchive/importRows.ts": "a workspace import's copy of the ledger",
  "convex/organizations.ts": "deleting a workspace",
  "convex/devObjects.ts": "the local stack's proof",
  "convex/dealHistory.ts": "deals only",
  "convex/stageHistory.ts": "deals only",
  "convex/dealState.ts": "deals only",
  "convex/deals.ts": "deals only",
  "convex/salesforceImportCanon.ts": "deals only",
  "convex/lib/modules/readinessCounts.ts": "deals only: counts deals that have stage history, for module readiness",
};

const sources = (dir: string) => readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
  .map((f) => `${dir}/${f}`).filter((f) => /\.ts$/.test(f) && !f.includes("/_generated/"));

test("every reader of ledger entries is routed through outwardBody or named as internal", () => {
  const readers = sources("convex").filter((f) => readFileSync(join(ROOT, f), "utf8").includes(`"ledgerEntries"`) && f !== "convex/schema.ts");
  const unnamed = readers.filter((f) => !(f in OUTWARD) && !(f in INTERNAL));
  assert.deepEqual(unnamed, [], "a new reader of ledger entries: route it through outwardBody, or name it in INTERNAL with why");
  for (const f of Object.keys(OUTWARD)) {
    assert.ok(readers.includes(f), `${f} no longer reads ledger entries: update the census`);
    assert.match(readFileSync(join(ROOT, RULE_IN[f] ?? f), "utf8"), /\boutwardBody\(/, `${f} must read entries through outwardBody`);
  }
});

const def = resolveObjectDef(STANDARD_OBJECTS.contact);
const verdict: EntryBody = { kind: "assert", status: "accepted", assertions: [{ fieldId: "emailStatus" as never, value: "valid" }] };
const mixed: EntryBody = { kind: "assert", status: "accepted", assertions: [{ fieldId: "emailStatus" as never, value: "valid" }, { fieldId: "title" as never, value: "CTO" }] };
const entry = (body: EntryBody) => ({ object: "contact", version: 4, seq: 9, shard: 1, observedAt: 1_000, body });

test("a change to a register-kept field alone is no event, trigger or history entry", () => {
  assert.equal(outwardBody("contact", verdict), null);
  assert.equal(eventOf(entry(verdict), def, "con_1"), null);
  assert.equal(mayTrigger({ kind: "updated" }, def, 4, verdict), false);
  assert.equal(mayTrigger({ kind: "updated", field: "emailStatus" }, def, 4, mixed), false);
  const decided: EntryBody = { kind: "decide", decisions: [{ status: "accepted", fact: { fieldId: "emailStatus", value: "valid" } }] } as never;
  assert.equal(outwardBody("contact", decided), null);
  // An account or deal has no register-kept field: its body passes through as it is.
  assert.equal(outwardBody("deal", verdict), verdict);
});

test("beside other changes, a register-kept field is left out of the event and the trigger's comparison", () => {
  const event = eventOf(entry(mixed), def, "con_1");
  assert.deepEqual([event?.event, event?.changedFields, event?.values], ["record.updated", ["title"], { title: "CTO" }]);
  assert.equal(mayTrigger({ kind: "updated" }, def, 4, mixed), true);
  // The title was said again unchanged and only emailStatus moved: no field the rule compares changed.
  assert.equal(triggerFires({ kind: "updated" }, def, { title: "CTO", emailStatus: "found" }, { title: "CTO", emailStatus: "valid" }).fires, false);
});
