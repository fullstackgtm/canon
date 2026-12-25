import assert from "node:assert/strict";
import test from "node:test";
import { columnFormats, type FileFormat } from "../convex/lib/objects/cellFormats.ts";
import { readRows } from "../convex/lib/objects/csvImport.ts";
import { resolveObjectDef, STANDARD_OBJECTS } from "../convex/lib/objects/registry.ts";
import { movedFormats, readMove } from "../convex/lib/objects/csvMove.ts";
import { importWorkspace } from "./support/importWorkspace.ts";

type Rec = Record<string, unknown>;

/** A move from another CRM (docs/crm-move.md), file by file through the real preview, start and run. */
async function workspace() {
  const w = importWorkspace();
  const { db } = w;
  await db.patch("ada", { email: "ada@canon.test" });
  // A read is a copy, as Convex hands out: a write must not change what was read before it.
  Object.assign(w.ctx.db, { get: async (id: string) => structuredClone(await db.get(id)) });
  /** Import one file of the move; what the review said, and what the import did. */
  const bring = async (object: string, lines: readonly string[], more: Rec = {}) => {
    const { jobId, detail } = await w.load(object, lines.join("\n"), { createCompanies: false, source: "pipedrive", sourceLabel: "Pipedrive", ...more });
    const left = db.rows("csvFailurePages").filter((p) => p.jobId === jobId).flatMap((p) => p.failures as { row: number; kind?: string; message: string }[]);
    return { jobId, detail: detail.split(" · ").slice(0, 3).join(" "), left: left.map((f) => `${f.kind ?? "error"} ${f.row}`), why: left.map((f) => f.message).join("; ") };
  };
  return { ...w, bring };
}

const companies = ["Organization - ID,Organization - Name,Organization - Website,Organization - Owner", "12,Summit,,Dana", "13,Summit,summit-uk.test,Dana", "14,Harbor,harbor.test,", "15,Harbor Export,harbor.test,"];
const people = ["Person - ID,Person - Last name,Person - First name,Person - Organization,Person - Organization ID,Person - Email - Work", "7,Kim,Alex,Summit,12,alex@summit.test", "8,Kim,Alex,Summit,13,alex@summit-uk.test", "9,Lee,Pat,Harbor,14,info@harbor.test", "10,Lee,Sam,Harbor,14,info@harbor.test"];
const dealHeader = "Deal - ID,Deal - Title,Deal - Value,Deal - Organization,Deal - Organization ID,Deal - Contact person,Deal - Contact person ID,Deal - Stage,Deal - Status,Deal - Expected close date,Deal - Deal created,Deal - Won time,Deal - Lost time";
const open = "52,Renewal,150,Summit,12,Alex Kim,7,Proposal,Open,2027-02-15,2026-11-20 09:00:00,,";
const deals = [dealHeader, "50,Renewal,100,Summit,12,Alex Kim,7,Proposal,Won,2026-03-31,2026-01-05 09:00:00,2026-03-14 16:20:00,", "51,Renewal,80,Summit,13,Alex Kim,8,Proposal,Lost,,2026-02-01 09:00:00,,2026-04-02 11:00:00", open, "54,Late,5,Ghost,99,,,Proposal,Open,2027-01-15,2026-12-01 09:00:00,,"];
const activityHeader = "Activity - ID,Activity - Type,Activity - Subject,Activity - Done,Activity - Due date,Activity - Marked as done time,Deal - ID,Person - ID,Organization - ID";
const activities = [activityHeader, "1,Call,Intro,Done,2026-02-03 15:00:00,2026-02-03 15:30:00,50,7,12", "2,Call,Chase,To do,2027-01-06,,52,7,12", "3,Task,Send contract,Done,2026-03-01,2026-03-02 10:00:00,51,8,13", "4,Task,Loose end,To do,2027-01-10,,,,"];

test("a move from another CRM keeps records apart by id, links them, and adds nothing the second time", async () => {
  const { db, bring, register } = await workspace();
  const first = await bring("account", companies, { valueMap: [{ field: "owner", from: "Dana", to: "ada@canon.test" }] });
  // Two companies with one name, and two that share a website: four records, one of them without the website.
  assert.equal(first.detail, "4 created 0 updated 0 unchanged");
  assert.deepEqual(first.left, ["warn 5"]);
  assert.equal((await bring("contact", people)).detail, "4 created 0 updated 0 unchanged");
  const companyOf = new Map(register("account").map((r) => [r.id, [r.values.name, r.values.domain ?? null]]));
  assert.deepEqual(register("contact").map((r) => [r.values.fullName, companyOf.get(r.accountId!)]), [
    ["Alex Kim", ["Summit", null]], ["Alex Kim", ["Summit", "summit-uk.test"]], ["Pat Lee", ["Harbor", "harbor.test"]], ["Sam Lee", ["Harbor", "harbor.test"]],
  ]);

  const sold = await bring("deal", deals);
  assert.equal(sold.detail, "4 created 0 updated 0 unchanged");
  assert.deepEqual(sold.left, ["warn 5"]);
  const day = (ms: unknown) => (ms === undefined ? null : new Date(ms as number).toISOString().slice(0, 10));
  assert.deepEqual(db.rows("deals").map((d) => [Number(d.amount) / 100, d.isWon ? "won" : d.isClosed ? "lost" : "open", day(d.closedAt), day(d.createdAt), companyOf.get(d.companyId as string)?.[1] ?? null]), [
    [100, "won", "2026-03-14", "2026-01-05", null], [80, "lost", "2026-04-02", "2026-02-01", "summit-uk.test"], [150, "open", null, "2026-11-20", null], [5, "open", null, "2026-12-01", null],
  ]);

  const history = await bring("activity", activities, { kind: "task" });
  assert.deepEqual([history.detail, history.left], ["3 created 0 updated 0 unchanged", ["error 5"]]);
  const statusOf = (id: unknown) => db.rows("ledgerEntries").filter((e) => e.streamId === id)
    .flatMap((e) => (e.body as { assertions?: { fieldId: string; value: unknown }[] }).assertions ?? []).findLast((a) => a.fieldId === "status")?.value ?? null;
  const types = () => db.rows("canonEntities").filter((e) => ["task", "call", "note", "meeting"].includes(e.entityType as string))
    .map((e) => [e.entityType, statusOf(e._id)]);
  // A call nobody made yet is a task; a finished task is completed, so it is never due.
  assert.deepEqual(types(), [["call", null], ["task", "not_started"], ["task", "completed"]]);

  const [entries, entities] = [db.rows("ledgerEntries").length, db.rows("canonEntities").length];
  for (const [object, lines, more] of [["account", companies, { valueMap: [{ field: "owner", from: "Dana", to: "ada@canon.test" }] }], ["contact", people, {}], ["deal", deals, {}], ["activity", activities, { kind: "task" }]] as const) {
    assert.match((await bring(object, [...lines], more)).detail, /^0 created 0 updated \d unchanged$/, object);
  }
  assert.deepEqual([db.rows("ledgerEntries").length, db.rows("canonEntities").length], [entries, entities]);

  // A later export: the missing company, the open deal won, the planned call made. Each is the record it was.
  await bring("account", ["Organization - ID,Organization - Name", "99,Ghost"]);
  assert.match((await bring("deal", [dealHeader, open.replace("Open", "Won").replace(/,,$/, ",2026-12-18 12:00:00,"), deals[4]])).detail, /^0 created 2 updated/);
  assert.equal(day(db.rows("deals")[2].closedAt), "2026-12-18");
  assert.equal(register("account").find((r) => r.id === db.rows("deals")[3].companyId)?.values.name, "Ghost");
  await bring("activity", [activityHeader, activities[2].replace("To do", "Done")], { kind: "task" });
  assert.deepEqual(types(), [["call", null], ["task", "completed"], ["task", "completed"]]);
});

test("a move survives archived records, day-first dates, shared emails and a lost stage", async () => {
  const { db, bring, register, archive, streamOf } = await workspace();
  await bring("account", ["Organization - ID,Organization - Name", "1,Alder", "2,Birch"]);
  await bring("contact", ["Person - ID,Person - Name,Person - Organization ID,Person - Email - Work", "7,Ana Ruiz,1,ana@alder.test"]);
  await archive("account", streamOf("Alder"));

  // Its own row is left out; what refers to it comes in without the link.
  assert.deepEqual((await bring("account", ["Organization - ID,Organization - Name", "1,Alder Group", "2,Birch"])).left, ["error 2"]);
  // Another record's email is not taken, even as a second one, and a row with no id never stands in for it.
  const people = await bring("contact", ["Person - ID,Person - Name,Person - Organization ID,Person - Email - Work,Person - Email - Other", "8,Bo Lind,1,bo@birch.test,ana@alder.test", ",Ana R,,ana@alder.test,"]);
  assert.deepEqual([people.detail, people.left], ["1 created 0 updated 0 unchanged", ["warn 2", "skip 3"]]);
  assert.match(people.why, /archived in Canon.*ana@alder\.test belongs to Ana Ruiz/);
  assert.equal(register("contact").find((r) => r.values.fullName === "Bo Lind")?.accountId, undefined);

  // A company of Canon's own is the row's with its website; another row with its name is another company.
  await bring("account", ["Organization - ID,Organization - Name,Organization - Website", "1,Cedar,cedar.test"], { source: "zoho" });
  await bring("account", ["Organization - ID,Organization - Name,Organization - Website", "3,Cedar,cedar.test", "4,Cedar,"]);
  assert.equal(register("account").filter((r) => r.values.name === "Cedar").length, 2);

  // The stage says lost, the dates are day first, and the columns name the company by id alone.
  await bring("deal", ["Deal - ID,Deal - Title,Deal - Organization ID,Deal - Stage,Deal - Won time,Deal - Lost time,Deal - Expected close date",
    "50,Pilot,2,Closed Lost,,13/04/2026 00:30:00+02:00,", "51,Rollout,2,Proposal,,,03/02/2027"]);
  assert.deepEqual(db.rows("deals").map((d) => [d.name, new Date(d.closeDate as number).toISOString().slice(0, 10), !!d.isClosed]), [["Pilot", "2026-04-13", true], ["Rollout", "2027-02-03", false]]);
});

test("a column the old CRM had is kept as a new field on the record its row is, and the next export finds it", async () => {
  const { db, bring, review } = await workspace();
  await db.patch("ada", { role: "admin" });
  const file = ["Deal - ID,Deal - Title,Deal - Stage,Deal - Expected close date,Deal - Renewal type,Person - Phone", "50,Pilot,Proposal,2027-01-15,Annual,555", "51,Pilot,Proposal,2027-01-15,Monthly,556"];
  const asked = await review("deal", file.join("\n"), { source: "pipedrive" });
  // The person's phone comes in with the people file, and the ID is the move's own: neither is offered.
  assert.equal(asked.columns.filter((c: { unknown: boolean }) => c.unknown).map((c: { column: number; labels: { deal: string } }) => `${c.column} ${c.labels.deal}`).join(), "4 Renewal type");
  // The value each record's ledger ends with.
  const kept = () => [...new Map(db.rows("ledgerEntries").flatMap((e) => ((e.body as { assertions?: { fieldId: string; value: unknown }[] }).assertions ?? [])
    .flatMap((x) => (x.fieldId === "custom.renewal_type" ? [[e.streamId, x.value] as const] : [])))).values()];
  assert.equal((await bring("deal", file, { newFields: [{ column: 4, label: "Renewal type", type: "text" }] })).detail, "2 created 0 updated 0 unchanged");
  assert.deepEqual(kept(), ["Annual", "Monthly"]);
  await bring("deal", [file[0], file[1], file[2].replace("Monthly", "Annual")]);
  assert.deepEqual(kept(), ["Annual", "Annual"]);
});

test("undoing a moved file gives up the ids it claimed, so the corrected file finds or makes the right records", async () => {
  const { bring, load, takeBack, seen, db } = await workspace();
  await load("account", "Name,Website\nElm,elm.test");
  const before = seen();
  const orgs = ["Organization - ID,Organization - Name,Organization - Website", "1,Elm Wrong,elm.test", "2,Fir,"];
  const sales = [dealHeader, "50,Pilot,10,Elm,1,,,Proposal,Open,2027-01-15,2026-12-01 09:00:00,,"];
  const calls = [activityHeader, "1,Call,Intro,Done,2026-02-03 15:00:00,2026-02-03 15:30:00,50,,1"];
  const claims = () => db.rows("canonExternalIds").filter((x) => String(x.provider).startsWith("move:")).length;
  for (let round = 0; round < 2; round++) {
    const files = [await bring("account", orgs), await bring("deal", sales), await bring("activity", calls, { kind: "task" })];
    assert.deepEqual(files.map((f) => f.detail), ["1 created 1 updated 0 unchanged", "1 created 0 updated 0 unchanged", "1 created 0 updated 0 unchanged"]);
    assert.equal(claims(), 4);
    for (const { jobId } of files.reverse()) await takeBack(jobId);
    assert.deepEqual(seen(), before);
  }
});

test("two amount columns matched to one field are each read their own way, and never as one figure", () => {
  const def = resolveObjectDef(STANDARD_OBJECTS.deal), mapping = ["name", "amount", "amount"];
  const amounts = (rows: string[][], chosen: FileFormat["chosen"] = [], cents = false) => {
    const records = [["Title", "Value", "Forecast"], ...rows];
    const formats = columnFormats([1, 2].map((column) => ({ column, field: "amount", kind: "number" as const, money: true })), records, { chosen });
    const none = { of: new Map(), any: false, archived: new Set<string>() };
    const moved = readMove({ object: "deal", mapping, records, valueMap: [], refs: { company: none, person: none, deal: none }, pipelines: [], now: 0, formats, cents });
    return readRows("deal", def, moved.mapping, moved.records, [], [], { formats: movedFormats(formats, moved.mapping) }).map((r) => (r.kind === "read" ? r.values.amount : r.kind));
  };
  assert.deepEqual(amounts([["A", "500", "900"], ["B", "500", "500"], ["C", "12.000,00", ""], ["D", "", "1,250.50"]]), ["error", 50_000, 1_200_000, 125_050]);
  const both = [["A", "12.000", ""], ["B", "", "12.000"], ["C", "", "12,000"]];
  assert.deepEqual(amounts(both), ["error", "error", "error"]);
  assert.deepEqual(amounts(both, [{ column: 1, as: "comma" }, { column: 2, as: "comma" }]), [1_200_000, 1_200_000, "error"]);
  assert.deepEqual(amounts([["A", "123,4", ""], ["B", "'-$1,200,000", ""], ["C", "$12000 CAD", ""]], [], true), [123, -1_200_000, 12_000]);
});
