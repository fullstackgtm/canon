// A workspace that started with a spreadsheet connects its CRM later (docs/crm-later.md): the deals it had and the
// CRM's copies are settled into one, keep the work done here, follow the CRM from then on and come apart again.
import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createDriver } from "./driver.ts";
import { api, eventually, runId } from "./harness.ts";

type Canon = ReturnType<typeof createDriver>;
type Deal = { _id: string; streamId: string; name: string; amount?: number; stage: string; isWon: boolean; crmId?: string; crmProvider?: string; nextStep?: string; closeDate: string };

const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

async function bring(canon: Canon, object: "account" | "contact" | "deal", rows: string[][], fileName: string, from: { source?: string } = {}): Promise<string> {
  const body = rows.map((r) => r.join(",")).join("\n");
  const url = await canon.client.mutation(api.csvImports.generateUploadUrl, {});
  const { storageId } = await (await fetch(url, { method: "POST", headers: { "content-type": "text/csv" }, body })).json() as { storageId: string };
  await canon.client.mutation(api.csvImports.claimUpload, { storageId, sha256: createHash("sha256").update(body).digest("base64") });
  const { mapping } = await canon.client.action(api.csvImports.preview, { object, storageId, createCompanies: true, ...from });
  const { jobId } = await canon.client.action(api.csvImports.start, { object, storageId, mapping, createCompanies: true, fileName, ...from });
  const job = await eventually(`the ${object} import`, async () => {
    const j = await canon.client.query(api.csvImports.job, { jobId });
    return j && j.status !== "processing" && j.status !== "pending" && j;
  }, 120_000);
  assert.equal(job.status, "completed", JSON.stringify(job.failures));
  return jobId;
}

const dealsNamed = async (canon: Canon, id: string) => ((await canon.client.query(api.deals.list, {})) as Deal[]).filter((d) => d.name.endsWith(id));
/** Home lists a member's own open deals before anyone else's, so none is left for the scenarios that follow. */
const leave = async (canon: Canon, id: string) => canon.client.action(api.objects.bulkScoped, { object: "deal", op: "delete", streamIds: (await dealsNamed(canon, id)).map((d) => d.streamId) });
const pairs = async (canon: Canon) => canon.client.action(api.dealTwins.list, {});
const waiting = async (canon: Canon, provider: string) => ((await canon.client.query(api.dealTwins.waiting, {})) as Array<{ provider: string; count: number }>).find((w) => w.provider === provider)?.count ?? 0;

test("deals from a spreadsheet and by hand are settled with HubSpot's copies, keep their work, follow HubSpot and come apart", { timeout: 600_000 }, async () => {
  const canon = createDriver();
  const id = runId();
  const n = id.slice(-9);
  const co = (name: string) => `${name} Co ${id}`;
  await bring(canon, "account", [["Company", "Website"], [co("Alpha"), `alpha-${id}.example`], [co("Beta"), ""], [co("Gamma"), `gamma-${id}.example`]], `companies-${id}.csv`);
  await bring(canon, "contact", [["Full name", "Email", "Company"], [`Ann Later${id}`, `ann@alpha-${id}.example`, co("Alpha")], [`Bob Later${id}`, "", co("Beta")]], `people-${id}.csv`);
  const file = await bring(canon, "deal", [["Deal name", "Amount", "Close date", "Stage", "Company"],
    [`Alpha platform ${id}`, "10000", day(5), "Discovery", co("Alpha")],
    [`Beta rollout ${id}`, "20000", day(6), "Discovery", co("Beta")],
    [`Gamma pilot ${id}`, "30000", day(7), "Discovery", co("Gamma")],
    [`Gamma won ${id}`, "4000", day(-3), "Closed won", co("Gamma")]], `deals-${id}.csv`);
  const one = async (name: string, crm = false) => {
    const found = (await dealsNamed(canon, id)).filter((d) => d.name === `${name} ${id}` && Boolean(d.crmId) === crm);
    assert.equal(found.length, 1, `${name}, ${crm ? "HubSpot's" : "ours"}: ${JSON.stringify(found.map((d) => [d.name, d.crmId]))}`);
    return found[0];
  };

  // Some days of work: a next step, a note and a stage on one, and a deal typed in.
  const alpha = await one("Alpha platform");
  await canon.client.mutation(api.deals.updateNextStep, { dealId: alpha._id, nextStep: "Send the security answers" });
  await canon.client.action(api.activityTargets.logScoped, { object: "note", values: { body: `They want SSO ${id}` }, targets: [{ object: "deal", id: alpha.streamId }] });
  assert.equal((await canon.client.action(api.objects.writeScoped, { object: "deal", streamId: alpha.streamId, values: { stage: "proposal" } })).status, "applied");
  const alphaCo = (await canon.crm.findAccounts(co("Alpha")))[0];
  await canon.client.action(api.deals.createScoped, { name: `Alpha training ${id}`, amount: 700_00, closeDate: day(12), stage: "Discovery", companyId: alphaCo.id });

  const hub = (k: number, dealname: string, amount: string, dealstage: string, closedate: string) => ({ id: `${k}${n}`, properties: { dealname: `${dealname} ${id}`, amount, pipeline: "default", dealstage, closedate: `${closedate}T00:00:00Z`, hubspot_owner_id: "101" } });
  await canon.twins.reset({ hubspot: {
    portalId: Number(n),
    companies: ["Alpha", "Beta", "Gamma"].map((name, i) => ({ id: `${i + 1}${n}`, properties: { name: co(name), domain: `${name.toLowerCase()}-${id}.example` } })),
    contacts: [{ id: `4${n}`, properties: { firstname: "Ann", lastname: `Later${id}`, email: `ann@alpha-${id}.example` } }, { id: `5${n}`, properties: { firstname: "Bob", lastname: `Later${id}`, email: `bob@beta-${id}.example` } }],
    deals: [
      hub(6, "Alpha platform", "12000", "presentationscheduled", day(9)), hub(7, "Beta rollout", "20000", "qualifiedtobuy", day(6)), hub(8, "Gamma trial", "30000", "qualifiedtobuy", day(7)),
      hub(9, "Gamma won", "4000", "closedwon", day(-3)), hub(10, "Alpha seats", "500", "qualifiedtobuy", day(20)), hub(11, "Alpha training", "900", "qualifiedtobuy", day(12)),
    ],
    associations: {
      "contacts/companies": { [`4${n}`]: [`1${n}`], [`5${n}`]: [`2${n}`] },
      "deals/companies": { [`6${n}`]: [`1${n}`], [`7${n}`]: [`2${n}`], [`8${n}`]: [`3${n}`], [`9${n}`]: [`3${n}`], [`10${n}`]: [`1${n}`], [`11${n}`]: [`1${n}`] },
      "deals/contacts": { [`6${n}`]: [`4${n}`] },
    },
  } });
  let at = Date.now();
  await canon.hubspot.connectWithToken(`twin:${id}`);
  await canon.syncsSettled("hubspot", at);
  await canon.historyIn("hubspot", at);

  // Told how many, and offered in one place: a clear match needs the name and the company, and nothing else it could be.
  await eventually("the deals here twice to be counted", async () => (await waiting(canon, "hubspot")) >= 5, 60_000);
  const mine = async () => (await pairs(canon)).pairs.filter((p: any) => p.own.name.endsWith(id));
  const short = (name: string) => name.replace(` ${id}`, "");
  const offered = (rows: any[]) => rows.map((p) => [short(p.own.name), ...p.twins.map((t: any) => `${short(t.name)}${t.clear ? " (clear)" : ""}`)].join(" = ")).sort();
  const first = await mine();
  assert.deepEqual(offered(first), ["Alpha platform = Alpha platform (clear)", "Alpha training = Alpha training (clear)", "Beta rollout = Beta rollout", "Gamma pilot = Gamma trial", "Gamma won = Gamma won (clear)"]);
  const pair = (rows: any[], name: string) => { const p = rows.find((r) => short(r.own.name) === name); return { own: p.own.id, twin: p.twins[0].id }; };

  // Two that are different are remembered as that; the clear ones are joined at once; a pair that is not clear is refused there.
  await canon.client.action(api.dealTwins.dismiss, { pairs: [pair(first, "Gamma pilot")] });
  const bulk = await canon.client.action(api.dealTwins.join, { pairs: ["Alpha platform", "Alpha training", "Gamma won", "Beta rollout"].map((name) => pair(first, name)), onlyClear: true });
  assert.deepEqual([bulk.joined.length, bulk.failed.map((f: any) => f.own)], [3, [pair(first, "Beta rollout").own]], JSON.stringify(bulk));
  // An agent's way to the same join.
  const { own, twin } = pair(first, "Beta rollout");
  const beta = await canon.client.action(api.objects.callScoped, { object: "deal", method: "merge", id: own, args: { loserIds: [twin] } });
  assert.equal(beta.status, "applied", JSON.stringify(beta));

  const names = async () => (await dealsNamed(canon, id)).map((d) => `${short(d.name)}${d.crmId ? " *" : ""}`).sort();
  const settled = ["Alpha platform *", "Alpha seats *", "Alpha training *", "Beta rollout *", "Gamma pilot", "Gamma trial *", "Gamma won *"];
  assert.deepEqual(await names(), settled);
  const joined = await one("Alpha platform", true);
  // The deal they had, with its work; the CRM's money and date; the stage they set.
  assert.deepEqual([joined._id, joined.nextStep, joined.amount, joined.closeDate.slice(0, 10), joined.stage], [alpha._id, "Send the security answers", 1_200_000, day(9), "proposal"]);
  assert.equal((await one("Alpha training", true)).amount, 90_000, "an amount typed in when the deal was added is the CRM's now");
  const notes = async (streamId: string) => JSON.stringify(await canon.crm.timeline("deal", streamId)).includes(`They want SSO ${id}`);
  assert.equal(await notes(alpha.streamId), true);
  assert.deepEqual((await canon.crm.dealWithPeople(`Alpha platform ${id}`))?.people.length, 1, "the person HubSpot has on it came along");

  /** Sync with what HubSpot has now, changed records only or all of them. */
  const sync = async (full: boolean) => {
    at = Date.now();
    await eventually("a HubSpot sync to start", async () => (await canon.hubspot.syncAll(full)).started !== false, 60_000);
    await canon.syncsSettled("hubspot", at);
  };
  await canon.twins.hubspotUpsert("deals", [{ id: `6${n}`, properties: { amount: "15000", hs_lastmodifieddate: new Date().toISOString() } }]);
  await sync(false);
  await sync(true);
  assert.deepEqual(await names(), settled, "a later sync brings no copy back");
  assert.equal((await one("Alpha platform", true)).amount, 1_500_000);
  assert.equal((await one("Alpha platform", true)).stage, "proposal");
  await eventually("nothing left to settle", async () => (await waiting(canon, "hubspot")) === 0 || !(await mine()).length, 60_000);
  assert.deepEqual(await mine(), [], "nothing is offered again");

  // Undone, they are two again, each with its own; and it can be joined again.
  assert.deepEqual(await canon.client.action(api.recordMerges.undo, { mergeId: bulk.joined.find((j: any) => j.own === alpha.streamId).mergeId }), { kept: [] });
  const [ours, theirs] = [await one("Alpha platform"), await one("Alpha platform", true)];
  assert.deepEqual([ours._id, ours.amount, ours.stage, ours.nextStep, ours.closeDate.slice(0, 10)], [alpha._id, 1_000_000, "proposal", "Send the security answers", day(5)]);
  assert.deepEqual([theirs.amount, theirs.stage, theirs.nextStep ?? null], [1_500_000, "presentationscheduled", null]);
  assert.deepEqual([await notes(ours.streamId), await notes(theirs.streamId)], [true, false]);
  await sync(true);
  assert.deepEqual(await names(), [...settled, "Alpha platform"].sort());
  const apart = pair(await mine(), "Alpha platform");
  assert.equal((await canon.client.action(api.dealTwins.join, { pairs: [apart], onlyClear: true })).joined.length, 0, "a pair someone took apart is not joined with the clear ones");
  assert.equal((await canon.client.action(api.dealTwins.join, { pairs: [apart] })).joined.length, 1);

  // Taking the first file back leaves what is HubSpot's now.
  await canon.client.action(api.importUndo.start, { jobId: file });
  await eventually("the import to be undone", async () => (await canon.client.query(api.importUndo.forJob, { jobId: file }))?.undo?.state !== "running" && (await names()).length === settled.length - 1, 90_000);
  const { page } = await canon.client.query(api.importUndo.records, { jobId: file, kept: true, paginationOpts: { numItems: 20, cursor: null } });
  assert.deepEqual(page.map((r: any) => [short(r.name), r.reason]).sort(), [["Alpha platform", "A person changed it since"], ["Beta rollout", "It was merged with another record"], ["Gamma won", "It was merged with another record"]]);
  await sync(true);
  assert.deepEqual(await names(), settled.filter((name) => name !== "Gamma pilot"));

  // The company that came without a website is here twice, and so is the person there without an email: the first is listed
  // at once, the second once their companies are one.
  const dups = async (object: "account" | "contact") => (await canon.client.action(api.duplicates.list, { object })).cards.filter((c: any) => JSON.stringify(c).includes(id));
  const [company] = await dups("account");
  await canon.client.action(api.recordMerges.merge, { object: "account", survivorId: company.ids[0], loserIds: company.ids.slice(1), picks: {} });
  await eventually("the person to be listed", async () => (await dups("contact")).length === 1, 30_000);
  await leave(canon, id);
  await canon.hubspot.disconnect();
});

test("deals moved in with a file Salesforce exported are matched to Salesforce's by its ids", { timeout: 300_000 }, async () => {
  const canon = createDriver();
  const id = runId();
  // An org of its own, so that the first read is of everything, here and in the scenarios that follow. A seeded org has
  // the same ids whatever its domain: salesforce.e2e.ts uses the first ones, this the last.
  const cred = { domainUrl: `https://twin-${id}.my.salesforce.com`, clientId: "twin_sf_key", clientSecret: "twin_sf_secret" };
  await canon.twins.reset({ salesforce: { seed: 12, accounts: 4, contacts: 2, leads: 0, opportunities: 5, users: 1, domain: cred.domainUrl, clientId: cred.clientId, clientSecret: cred.clientSecret } });
  const seeded = await canon.twins.state("salesforce") as { accounts: Array<{ Id: string }>; opportunities: Array<{ Id: string }> };
  const account = seeded.accounts[3], opportunities = seeded.opportunities.slice(2);
  await canon.twins.salesforceEdit("Account", account.Id, { Name: `Later ${id}`, Website: `https://later-${id}.example` });
  for (const { Id } of seeded.opportunities.slice(0, 2)) await canon.twins.salesforceEdit("Opportunity", Id, { AccountId: null });
  const open = { AccountId: account.Id, StageName: "Prospecting", IsClosed: false, IsWon: false, CurrencyIsoCode: "USD" };
  await canon.twins.salesforceEdit("Opportunity", opportunities[0].Id, { ...open, Name: `Renamed since ${id}`, Amount: 5000, CloseDate: day(10) });
  await canon.twins.salesforceEdit("Opportunity", opportunities[1].Id, { ...open, Name: `Rollout ${id}`, Amount: 7000, CloseDate: day(20) });
  await canon.twins.salesforceEdit("Opportunity", opportunities[2].Id, { ...open, Name: `Rollout ${id}`, Amount: 8000, CloseDate: day(30) });
  // A report writes the 15 characters of an id that the API writes with 18.
  await bring(canon, "deal", [["Opportunity ID", "Opportunity Name", "Amount", "Close Date", "Stage", "Account Name"],
    [opportunities[0].Id.slice(0, 15), `Old name ${id}`, "4000", day(8), "prospecting", `Later ${id}`],
    [opportunities[1].Id.slice(0, 15), `Rollout ${id}`, "7000", day(20), "prospecting", `Later ${id}`]], `opportunities-${id}.csv`, { source: "salesforce" });
  // Typed in by hand, with the name of two of Salesforce's: a person has to say which.
  const [company] = await canon.crm.findAccounts(`Later ${id}`);
  await canon.client.action(api.deals.createScoped, { name: `Rollout ${id}`, amount: 800_000, closeDate: day(30), stage: "prospecting", companyId: company.id });

  const at = Date.now();
  await canon.salesforce.connectWithCredentials(cred);
  await canon.syncsSettled("salesforce", at);
  await eventually("Salesforce's deals here twice to be counted", async () => (await waiting(canon, "salesforce")) >= 3, 60_000);
  const found = (await pairs(canon)).pairs.filter((p: any) => p.own.name.endsWith(id));
  const offered = Object.fromEntries(found.map((p: any) => [`${p.own.name.replace(` ${id}`, "")} ${p.own.amount / 100}`, p.twins.map((t: any) => [t.amount / 100, t.reasons[0], t.clear])]));
  assert.deepEqual(offered, { "Old name 4000": [[5000, "id", true]], "Rollout 7000": [[7000, "id", true]], "Rollout 8000": [[8000, "name", false]] });
  // Salesforce moves one on first: Canon keeps its own account of a deal that moves, and that is no reason not to join it.
  await canon.twins.salesforceEdit("Opportunity", opportunities[1].Id, { StageName: "Qualification" });
  const moved = Date.now();
  await canon.salesforce.syncAll();
  await canon.syncsSettled("salesforce", moved);
  const all = found.map((p: any) => ({ own: p.own.id, twin: p.twins[0].id }));
  const out = await canon.client.action(api.dealTwins.join, { pairs: all });
  const unclear = all.filter((p: any) => out.failed.some((f: any) => f.own === p.own));
  assert.deepEqual([out.joined.length, unclear.length], [2, 1], "together, only the clear ones");
  assert.equal((await canon.client.action(api.dealTwins.join, { pairs: unclear })).joined.length, 1);
  const again = Date.now();
  await canon.salesforce.syncAll();
  await canon.syncsSettled("salesforce", again);
  assert.deepEqual((await dealsNamed(canon, id)).map((d) => [d.name.replace(` ${id}`, ""), d.crmId, d.amount]).sort(),
    [["Renamed since", opportunities[0].Id, 500_000], ["Rollout", opportunities[1].Id, 700_000], ["Rollout", opportunities[2].Id, 800_000]]);
  await leave(canon, id);
  await canon.salesforce.disconnect();
});
