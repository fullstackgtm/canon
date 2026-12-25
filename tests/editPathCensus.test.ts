/**
 * Census for docs/object-contract.md W6: a person's edit of a company or person has one path, objects.ts writeParty
 * (objects.writeScoped, objects.writeFor, objects.writeAdmitted), and the old one is gone. It reads the source, so a
 * new caller of what W6 deleted, or a new record-service write of a person's edit, fails here with its file named.
 * `ports.records.edit` is the Salesforce sync engine's record port (engine/src/sync/salesforceSync/engine.ts), not
 * the deleted Convex action: it reaches POST records/edit through salesforceSync.ts registerRecordPort, named below.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");
/** The app's source: Convex functions, the dashboard, modules, the engine, recipes, the CLIs and scripts (not tests, docs or services). */
const sources = () => ["convex", "src", "modules", "engine/src", "recipes", "cli", "scripts"].flatMap((dir) => existsSync(join(ROOT, dir))
  ? readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" }).map((f) => `${dir}/${f}`)
    .filter((f) => /\.(tsx?|mjs)$/.test(f) && !f.includes("/_generated/") && !f.includes("node_modules")
      && statSync(join(ROOT, f)).isFile()) // a route folder can be named after its file (cli/canon.mjs)
  : []).map((path) => [path, readFileSync(join(ROOT, path), "utf8")] as const);

/** A call's enclosing top-level function, as tests/writeReferences.test.ts names call sites. */
function sitesOf(files: ReadonlyArray<readonly [string, string]>, call: RegExp): string[] {
  const out = new Set<string>();
  for (const [path, text] of files) {
    const starts = [...text.matchAll(/^(?:export )?(?:const|async function|function) (\w+)/gm)];
    for (const m of text.matchAll(call)) {
      if (/function\s*$/.test(text.slice(0, m.index))) continue;
      const at = starts.findLastIndex((s) => s.index! < m.index!);
      out.add(`${path}#${at >= 0 ? starts[at]![1] : "(top)"}`);
    }
  }
  return [...out].sort();
}

test("W6: nothing outside the one path names what the old edit path was", () => {
  const gone = /\b(editPartyRecord|recordEditPorts|RecordEditPorts|isPromotionRequired|PROMOTION_REQUIRED|REGISTER_CONTRACT|registerTakes|recordHasStream|isMergedAway)\b|promotion_required|kept_by_register_fallback|(?<!ports\.)\brecords\.edit\b|["'`]records:edit["'`]|\bapi\.records\.edit\b|internal\.canon\.(saveRecordEdit|checkRecordEdit)\b|\bsaveRecordEdit\b|\bcheckRecordEdit\b/;
  assert.deepEqual(sources().filter(([, text]) => gone.test(text)).map(([path]) => path), []);
});

test("W6: only objects.ts writes a person's edit of a company or person to the ledger (saveRecordEditIn, checkRecordEditIn)", () => {
  const files = sources();
  // canon.ts defines them; objects.ts writeParty is the one caller.
  assert.deepEqual(sitesOf(files, /\bsaveRecordEditIn\(/g), ["convex/objects.ts#writeParty"]);
  assert.deepEqual(sitesOf(files, /\bcheckRecordEditIn\(/g), ["convex/objects.ts#writeParty"]);
  // writeRecordEdit, the ledger write itself, has one caller: saveRecordEditIn.
  assert.deepEqual(sitesOf(files.filter(([p]) => p !== "convex/lib/canon/partyLedger.ts"), /\bwriteRecordEdit\(/g), ["convex/canon.ts#saveRecordEditIn"]);
  // And the mutations that run writeParty are called by the actions that read the register row first.
  // writeAsCaller is the one edit writeScoped and each updateRowsScoped row share.
  assert.deepEqual(sitesOf(files, /internal\.objects\.(writeFor|writeAdmitted)\b/g), ["convex/objects.ts#writeAsCaller", "convex/records.ts#editRecord", "convex/records.ts#writeLookup"]);
});

test("W6: what Convex still sends the record service's POST records/edit, by name", () => {
  // writeDeferred: an oversized history's row (until records:countOversizedHistories counts none on dev).
  // writeLookup: a lookup's verdict alone on a person nobody worked, which the register keeps (R3).
  // registerRecordPort: the Salesforce sync's inbound edit of an unlinked row, or of the fields only the row keeps.
  // createFakeRecordClient: the fake's own records/edit, over its tables.
  // Any `.edit(` call in Convex, the modules and the engine, whatever its receiver is named (the dashboard's
  // customization editor has an unrelated `ctx.edit`, and talks to no record service).
  const backend = sources().filter(([path]) => /^(convex|modules|engine\/src|cli)\//.test(path));
  assert.deepEqual(sitesOf(backend, /\.edit\(/g), [
    "convex/lib/recordClient.ts#createFakeRecordClient",
    "convex/records.ts#writeDeferred",
    "convex/records.ts#writeLookup",
    "convex/salesforceSync.ts#registerRecordPort",
    "engine/src/sync/salesforceSync/engine.ts#applyInboundToRecord",
  ]);
  // And nothing names the route itself but the HTTP clients: Convex's, the Salesforce sync engine's, and the Salesforce
  // scale simulation's test-data script, which drives a record service directly.
  // The public tree is exported without the scale simulation, so a file it leaves out is not expected there.
  assert.deepEqual(sources().filter(([, text]) => /records\/edit[`"']/.test(text)).map(([path]) => path).sort(), [
    "convex/lib/recordClient.ts", "engine/src/sync/salesforceSync/httpPorts.ts", "scripts/sf-test-data/scale-sim.ts",
  ].filter((path) => existsSync(join(ROOT, path))));
});

test("the fake client's records/edit takes exactly the fields the record service's does (S7)", async () => {
  const { EDITABLE_FIELDS } = await import("../services/record-service/src/contract.ts");
  const { RECORDS_EDIT_FIELDS } = await import("../convex/lib/recordEditFields.ts");
  for (const object of ["account", "contact"] as const) assert.deepEqual([...RECORDS_EDIT_FIELDS[object]].sort(), [...EDITABLE_FIELDS[object]].sort(), object);
});
