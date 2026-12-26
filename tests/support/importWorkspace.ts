/** A workspace that imports CSV files and undoes them, with the record service's lists read from the ledger as its projector writes them. */
import assert from "node:assert/strict";
import { importIdOf } from "../../convex/lib/objects/csvImport.ts";
import { linkedinKey } from "../../convex/lib/objects/duplicates.ts";
import { loadConvex, memoryDb } from "../convexHandlers.ts";

const handlers = loadConvex(["csvImports.ts", "crmMoves.ts", "importUndo.ts", "backgroundJobs.ts", "ledgerFeed.ts", "permissions.ts", "associations.ts", "objects.ts", "deals.ts", "agentIdentityData.ts", "canon.ts", "lib/objects/write.ts"], {
  "records.ts": (real) => ({ ...real, clientFor: ({ client }: { client: unknown }) => client }),
}, { process: { env: {} }, console: { ...console, log: () => {}, info: () => {} } });
const csv = handlers["csvImports.ts"];
const undo = handlers["importUndo.ts"];

type Values = Record<string, unknown>;
type RegisterRow = { id: string; values: Values; stream: string | null; updatedAt: number; accountId?: string; fieldUpdatedAt: Record<string, number> };
type Counts = Record<string, number>;
type Preview = { archive: Counts; restore: Counts; keep: number; partly: number; reasons: Array<{ reason: string; count: number }>; membersAdded: number; crm: string[] };

export function importWorkspace(base: { account?: Record<string, Values>; contact?: Record<string, Values & { accountId?: string }> } = {}, defs: Values[] = []) {
  const db = memoryDb({
    objectDefs: defs.map((d) => ({ _id: `objectDefs:${d.apiName}`, orgId: "org", registryVersion: 1, updatedAt: 1, ...d })),
    users: [
      { _id: "ada", orgId: "org", name: "Ada", role: "manager", isActive: true, clerkUserId: "ada" },
      { _id: "rep", orgId: "org", name: "Rep", role: "manager", isActive: true, clerkUserId: "rep" },
      { _id: "boss", orgId: "org", name: "Boss", role: "admin", isActive: true, clerkUserId: "boss" },
    ],
  });
  let caller: string | null = "ada";
  let file = "";
  const queue: Array<{ ref: string; args: unknown; delay: number }> = [];
  const activities: Array<{ id: string; object: string; field: string; about: string }> = [];

  const idOf = (stream: string, object: string) => {
    const known = db.rows("canonExternalIds").find((x) => x.entityId === stream && x.provider === `record:${object}`)?.externalId;
    const from = db.rows("canonEntities").find((x) => x._id === stream)?.projectionId;
    const prefix = object === "account" ? "acc_" : "con_";
    return [known, from].map(String).find((id) => id.startsWith(prefix)) ?? `${prefix}${stream.replace(/\W/g, "")}`;
  };
  /** Every live company or person: its row from before, under what the ledger resolved. */
  function register(object: "account" | "contact"): RegisterRow[] {
    const rows = new Map<string, RegisterRow>(Object.entries<Values>(base[object] ?? {}).map(([id, { accountId, ...values }]): [string, RegisterRow] =>
      [id, { id, values: { ...values }, stream: null, updatedAt: 1, fieldUpdatedAt: accountId ? { accountId: 1 } : {}, ...(accountId ? { accountId: String(accountId) } : {}) }]));
    for (const hot of db.rows("recordRows").filter((r) => r.object === object)) {
      const id = idOf(String(hot.streamId), object);
      if ((hot.lifecycle as { status: string }).status !== "active") { rows.delete(id); continue; }
      const row = rows.get(id) ?? { id, values: {}, updatedAt: 1, fieldUpdatedAt: {} };
      const values = { ...row.values };
      for (const field of Object.keys(hot.fields as object)) {
        const value = (hot.values as Values)[field];
        if (value === undefined || value === null) delete values[field];
        else values[field] = value;
      }
      rows.set(id, { ...row, values, stream: String(hot.streamId) });
    }
    if (object === "contact") for (const row of rows.values()) {
      const links = db.rows("associations").filter((e) => e.association === "contact_account" && e.fromId === row.id);
      if (!links.length) continue;
      const at = links.find((e) => e.active && e.primary)?.toId;
      if (at) row.accountId = String(at);
      else delete row.accountId;
    }
    return [...rows.values()];
  }

  const invoke = async (ref: unknown, args: unknown) => {
    const [, module, name] = String(ref).split(".");
    const fn = handlers[`${module}.ts`]?.[name];
    assert.ok(fn, String(ref));
    // As Convex does, refuse a function that pages twice.
    let pages = 0;
    const query = (table: string) => {
      const chain = ctx.db.query(table);
      const { paginate } = chain;
      return Object.assign(chain, { paginate: (page: Parameters<typeof paginate>[0]) => {
        assert.ok(++pages <= 1, `${String(ref)} ran multiple paginated queries`);
        return paginate(page);
      } });
    };
    return fn.handler({ ...ctx, db: { ...ctx.db, query } }, args);
  };
  const ctx = {
    db: { ...db, system: { get: async (id: string) => (id === "file" ? { sha256: importIdOf("file", file) } : null) } },
    runQuery: invoke,
    runMutation: async (ref: unknown, args: unknown) => {
      const before = db.checkpoint();
      try { return await invoke(ref, args); } catch (error) { db.rollback(before); throw error; }
    },
    auth: { getUserIdentity: async () => caller && { subject: caller, tokenIdentifier: caller } },
    storage: { get: async () => new Blob([file]), delete: async () => {} },
    scheduler: { runAfter: async (delay: number, ref: unknown, args: unknown) => { queue.push({ ref: String(ref), args, delay }); return "scheduled"; } },
    client: {
      mode: "http",
      nudgeProjector: async (_org: string, heads: unknown) => heads,
      getContact: async (_org: string, id: string) => register("contact").find((r) => r.id === id) ?? null,
      csvCompanyContacts: async () => [],
      profileHolders: async (_org: string, keys: string[]) => keys.flatMap((key) => {
        const held = register("contact").filter((r) => linkedinKey(String(r.values.linkedinUrl ?? ""), "contact") === key);
        return held.length ? [{ key, id: held[0].id, people: held.length }] : [];
      }),
      registerIds: async (_org: string, object: string, streams: readonly string[]) => new Map(streams.map((s) => [s, idOf(s, object)])),
      listContacts: async (_org: string, req: { filter: { accountIds: string[] } }) => ({ rows: register("contact").filter((r) => r.accountId && req.filter.accountIds.includes(r.accountId)), nextCursor: null }),
      listObjects: async (_org: string, object: string, req: { filter: [{ field: string; value: string[] }] }) => ({
        rows: activities.filter((a) => a.object === object && a.field === req.filter[0].field && req.filter[0].value.includes(a.about)).map((a) => ({ id: a.id, values: { [a.field]: a.about } })), nextCursor: null,
      }),
      listRegister: async (_org: string, object: "account" | "contact", req: { filter: { field: string; op?: string; value: string[] }[] }) => {
        const { field, value } = req.filter[0];
        if (req.filter[0].op === "startsWith") return { rows: register(object).filter((r) => req.filter.some((f) => String(r.values[f.field] ?? "").toLowerCase().startsWith(String(f.value).toLowerCase()))) };
        return { rows: register(object).filter((r) => value.includes(String(field === "id" ? r.id : r.values[field])) || (field === "email" && ((r.values.additionalEmails as string[] | undefined) ?? []).some((e) => value.includes(e)))) };
      },
    },
  };

  /** Run what was scheduled for now. Watchdogs stay queued. */
  async function drain() {
    const who = caller;
    caller = null;
    for (let next = queue.findIndex((x) => x.delay === 0); next >= 0; next = queue.findIndex((x) => x.delay === 0)) {
      const [{ ref, args }] = queue.splice(next, 1);
      if (/^internal\.(csvImports|importUndo)\./.test(ref)) await ctx.runMutation(ref, args);
    }
    caller = who;
  }

  const as = (id: string) => { caller = id; };
  const upload = async (text: string) => {
    file = text;
    for (const claim of db.rows("csvUploads")) await db.delete(claim._id);
    await db.insert("csvUploads", { orgId: "org", storageId: "file" });
  };
  const review = async (object: string, text: string, options: Values = {}) => {
    await upload(text);
    return csv.preview.handler(ctx, { object, storageId: "file", createCompanies: true, ...options });
  };
  /** Import a file as one object. Answers the job's id and what it wrote. */
  const load = async (object: string, text: string, options: Values = {}) => {
    const { mapping } = await review(object, text, options);
    const { jobId } = await csv.start.handler(ctx, { object, mapping, storageId: "file", createCompanies: true, fileName: "list.csv", ...options });
    await drain();
    const job = (await db.get(jobId))!;
    assert.equal(job.status, "completed", String(job.error));
    return { jobId: jobId as string, detail: String(job.detail) };
  };
  const preview = async (jobId: string, only = false): Promise<Preview> => structuredClone(await undo.preview.handler(ctx, { jobId, only }));
  const begin = async (jobId: string, only = false) => (await undo.start.handler(ctx, { jobId, only })).undoJobId as string;
  /** Undo an import after checking that it does what its preview said. */
  const takeBack = async (jobId: string, only = false) => {
    const said = await preview(jobId, only);
    const undoJobId = await begin(jobId, only);
    await drain();
    const row = db.rows("csvImportUndos").at(-1)!;
    assert.equal(row.state, "done", String(row.error));
    assert.deepEqual(structuredClone({ archive: row.archived, restore: row.restored, keep: row.kept }), { archive: said.archive, restore: said.restore, keep: said.keep }, "the undo did what its preview said");
    return { ...said, undoJobId };
  };
  const streamOf = (title: string) => String(db.rows("recordRows").find((r) => r.title === title)!.streamId);
  /** A teammate's edit of a company or person on its page. */
  const edit = async (object: string, id: string, values: Values) => {
    const out = await ctx.runMutation("internal.objects.writeFor", { orgId: "org", userId: "boss", object, id, values, idempotencyKey: JSON.stringify([id, values]), admitted: [], unchecked: true });
    assert.equal(out.status, "applied", JSON.stringify(out));
  };
  /** What Canon's own background checks, or a CRM, save on a company or person. */
  const enrich = async (object: string, stream: string, values: Values, kind = "enrichment") => {
    const { partyStores } = handlers["canon.ts"] as any;
    const { save } = handlers["lib/objects/write.ts"] as any;
    const stores = partyStores(ctx);
    const out = await save(stores.objects, {
      orgId: "org", def: await stores.defWith("org", object, {}), source: { kind, ref: `${kind}:1` }, actor: { kind: "integration", id: "check" }, acceptedBy: { kind: "rule", rule: "check" }, now: Date.now(),
    }, { op: "update", streamId: stream, values });
    assert.equal(out.status, "applied", JSON.stringify(out));
  };
  const archive = (object: string, id: string) => ctx.runMutation("internal.objects.lifecycleFor", { orgId: "org", userId: "boss", object, id, op: "delete" });
  const kept = () => Object.fromEntries(db.rows("csvImportReceipts").filter((r) => r.state === "kept").map((r) => [String(r.name), String(r.reason)]));

  /** Their links, or for a person nobody has linked the company the register shows. */
  const companiesOf = (r: RegisterRow) => {
    const links = db.rows("associations").filter((e) => e.association === "contact_account" && e.fromId === r.id);
    return links.length ? links.filter((e) => e.active).map((e) => String(e.toId)).sort() : r.accountId ? [r.accountId] : [];
  };
  /** What someone sees: live companies and people with their values and companies, live deals and who is on them. */
  const seen = () => structuredClone({
    account: Object.fromEntries(register("account").map((r) => [r.id, r.values])),
    contact: Object.fromEntries(register("contact").map((r): [string, Values] => [r.id, { ...r.values, at: r.accountId ?? null, linked: companiesOf(r) }])),
    deal: Object.fromEntries(db.rows("deals").filter((d) => d.archivedAt === undefined).map((d) => [d._id, {
      name: d.name, amount: d.amount ?? null, stage: d.stage ?? null, closeDate: d.closeDate ?? null, owner: d.primaryRepId ?? null, company: d.companyId ?? null,
      people: db.rows("associations").filter((e) => e.association === "deal_contact" && e.active && db.rows("canonEntities").some((x) => x._id === e.fromId && x.projectionId === d._id)).map((e) => e.toId).sort(),
    }])),
  });
  return { db, ctx, as, load, review, preview, begin, takeBack, drain, kept, streamOf, idOf, edit, enrich, archive, seen, register, activities, queue, handlers, csv, undo };
}
