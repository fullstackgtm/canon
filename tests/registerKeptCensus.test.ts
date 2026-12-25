/**
 * Census: what a workspace sees of its ledger entries is decided by one rule, lib/objects/registerKept.ts outwardBody.
 * A copy of a register row's value onto its stream (records:backfillContactEmailStatus) is no change of the record, and
 * neither is a change to a field the register still keeps (none since W4's narrow step). This lists every reader of
 * ledger entries and fails on one that is neither routed through the rule nor named here as internal, and checks what
 * the rule's pure consumers see.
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
  "convex/recordChanges.ts": "the change feed, through lib/recordWebhooks.ts eventOf",
  "convex/automations.ts": "automation triggers and replays, through lib/automations.ts mayTrigger and triggerFires",
  "convex/moduleJobs.ts": "module watches (readFeed)",
};
const RULE_IN: Record<string, string> = {
  "convex/recordWebhooks.ts": "convex/lib/recordWebhooks.ts",
  "convex/recordChanges.ts": "convex/lib/recordWebhooks.ts",
  "convex/automations.ts": "convex/lib/automations.ts",
};

/** Readers that fold, copy or check entries for Canon itself, and why a register-kept field is theirs to see. */
const INTERNAL: Record<string, string> = {
  "convex/ledgerFeed.ts": "the record service's projector, which writes back only REGISTER_COLUMNS",
  "convex/canon.ts": "whether a stream has entries, and its head version",
  "convex/canonEntities.ts": "whether a stream has started",
  "convex/lib/automaticMergeFacts.ts": "check who worked on a duplicate",
  "convex/recordMerges.ts": "a merge's fold of each record",
  "convex/associations.ts": "an edge's last entry",
  "convex/crmEntries.ts": "whether a call, note or meeting changed after HubSpot got it",
  "convex/crmEntryWrites.ts": "whether only people wrote a call, note or meeting",
  "convex/hubspotImport.ts": "an imported engagement's fold",
  "convex/lib/outbound/recipients.ts": "a contact's head version against its hot row",
  "convex/workspaceImport.ts": "a workspace import's copy of the ledger",
  "convex/lib/workspaceArchive/importRows.ts": "a workspace import's copy of the ledger",
  "convex/organizations.ts": "deleting a workspace",
  "convex/devObjects.ts": "the local stack's proof",
  "convex/dealHistory.ts": "deals only",
  "convex/stageHistory.ts": "deals only",
  "convex/dealCommittee.ts": "whether a person on a deal is archived",
  "convex/emailAccounts.ts": "a meeting's head version, as its invitation is sent",
  "convex/dealState.ts": "deals only",
  "convex/dealCopies.ts": "whether a person or an agent wrote a deal's links",
  "convex/deals.ts": "deals only",
  "convex/lib/buyerEvents.ts": "whether a person or a CRM made a deal's link to someone",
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
const status = (value: string): EntryBody => ({ kind: "assert", status: "accepted", assertions: [{ fieldId: "emailStatus" as never, value }] });
const copy = { kind: "import" as const, ref: "register:contact:con_1" };
const lookup = { kind: "enrichment" as const, ref: "hunter:call_1" };
const entry = (body: EntryBody, source: { kind: "import" | "enrichment"; ref: string }) => ({ object: "contact", version: 4, seq: 9, shard: 1, observedAt: 1_000, source, body });

test("a copy of the register's value onto a stream is no event, trigger or history entry", () => {
  assert.equal(outwardBody("contact", status("valid"), copy), null);
  assert.equal(eventOf(entry(status("valid"), copy), def, "con_1"), null);
  assert.equal(mayTrigger({ kind: "updated" }, def, 4, status("valid"), copy), false);
  // A promotion's seed from the row is an import too, but under `record:`: it opens the stream, a real creation.
  assert.notEqual(outwardBody("contact", status("valid"), { kind: "import", ref: "record:contact:con_1" }), null);
});

test("after the narrow step, a lookup's emailStatus is a change of the record like any other field", () => {
  const hit: EntryBody = { kind: "assert", status: "accepted", assertions: [{ fieldId: "email" as never, value: "a@b.co" }, { fieldId: "emailStatus" as never, value: "valid" }] };
  const event = eventOf(entry(hit, lookup), def, "con_1");
  assert.deepEqual([event?.event, event?.changedFields], ["record.updated", ["email", "emailStatus"]]);
  assert.equal(mayTrigger({ kind: "updated", field: "emailStatus" }, def, 4, status("invalid"), lookup), true);
  assert.equal(triggerFires({ kind: "updated" }, def, { emailStatus: "found" }, { emailStatus: "valid" }).fires, true);
});
