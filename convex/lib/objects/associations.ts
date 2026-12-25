/**
 * Associations (CP3, docs/cp0-object-layer.md): typed edges between records,
 * each an edge stream on the ledger (registry.ts ASSOCIATION_OBJECT). Every
 * change is a `save`, so it gets a ledger entry, a hot row and history; this
 * module adds the rules that span edges (one primary company per contact, one
 * parent per company, no parent cycles) and keeps an index row per edge so a
 * record's edges are one indexed read. Everything runs in one transaction, so
 * moving the primary from one edge to another is atomic.
 *
 * Who owns a contact's companies: the register's `accountId` (set by imports,
 * CSV, CRM syncs and domain linking) is a contact's one company until a
 * person works its associations. The first edge change seeds an edge for that
 * company (`seed`), and from then on the edges are the truth and the record
 * service writes `accountId` from the primary edge (its projector, contract
 * 1.20.0), which upserts and domain linking no longer change. This is CP2a's
 * rule for fields ("worked accounts and contacts") applied to edges.
 *
 * Pure: written against EdgeStore so it runs in a Convex mutation
 * (convex/associations.ts) and in tests.
 */
import { project, type RevertedField, type EntryActor, type EntrySource, type LedgerEntry } from "./fold.ts";
import { associationDef, associationObjectDef, DEAL_ROLES, DEAL_SINGLE_ROLES, edgeOf, type AssociationName, type DealRole, type Edge, type ResolvedObjectDef } from "./registry.ts";
import { save, type ObjectStore, type SaveCommand, type SaveContext } from "./write.ts";

/** An edge's index row: the edge, its stream, and when the stream was created (the order a record's edges are listed in). */
export type EdgeRow = Edge & { originalToId?: string; streamId: string; createdAt: number };

export interface EdgeStore extends ObjectStore {
  companyOf?(orgId: string, id: string): Promise<string>;
  /** The edge stream for (association, from, to), active or removed. */
  findEdge(orgId: string, association: AssociationName, fromId: string, toId: string): Promise<EdgeRow | null>;
  /** Edges out of a record, active or removed, oldest first, at most `limit`. */
  edgesFrom(orgId: string, association: AssociationName, fromId: string, limit: number): Promise<EdgeRow[]>;
  /** Edges into a record, active or removed, oldest first, at most `limit`. */
  edgesTo(orgId: string, association: AssociationName, toId: string, limit: number): Promise<EdgeRow[]>;
  /** Write an edge's index row, keyed by its stream. */
  putEdge(orgId: string, row: EdgeRow): Promise<void>;
  /** The most recent removal or restoration, otherwise the entry that created the link. */
  lastLifecycle(streamId: string): Promise<LedgerEntry | null>;
  /** Where a CRM's value is kept when it differs from what a person decided in Canon. A CRM write of a CLAIMED association needs it. */
  disagreements?: DisagreementStore;
  /**
   * Whether an edge write attributed to a person (`userId`, at `at`) was a HubSpot import that person started, from
   * before the import wrote `association` as HubSpot (legacy attribution).
   */
  legacyHubspotImport?(orgId: string, association: AssociationName, userId: string, at: number): Promise<boolean>;
}

/** A CRM provider whose import or sync writes links. */
export type CrmProvider = "salesforce" | "hubspot";
const CRM_PROVIDERS: ReadonlySet<string> = new Set<CrmProvider>(["salesforce", "hubspot"]);

/**
 * The associations whose differing CRM values are kept, each with a page where a person sees and settles them.
 * Activity targets follow the same rule but keep none: no page edits what an activity is about.
 */
export const CLAIMED: ReadonlySet<AssociationName> = new Set<AssociationName>(["account_parent", "contact_account", "deal_contact"]);

/**
 * What one CRM record says about a link, kept because a person decided it otherwise in Canon (EdgeWriter.disagree).
 * `fromId` is the record the link is from: a company, a person or a deal. `toId` is the far end the CRM names: a
 * company's parent (null: none), a company the person is at (`primary`: as their primary company), a person on the
 * deal in role `label`.
 */
export type Disagreement = {
  association: "account_parent" | "contact_account" | "deal_contact";
  fromId: string;
  toId: string | null;
  primary?: true;
  label?: DealRole;
  provider: CrmProvider;
  ref: string;
  seenAt: number;
};
export type StoredDisagreement = Disagreement & { id: string };

/**
 * One kept disagreement per claim: a company's parent per CRM record; per CRM record and person, each company they are
 * at and their primary company; per CRM record and deal, each person's role.
 */
export const sameClaim = (a: Disagreement, b: Disagreement) =>
  a.association === b.association && a.fromId === b.fromId && a.ref === b.ref && Boolean(a.primary) === Boolean(b.primary)
  && (a.association === "account_parent" || a.primary === true || a.toId === b.toId);

export interface DisagreementStore {
  /** The disagreements kept for links from `fromId`, from every CRM record. */
  of(orgId: string, fromId: string): Promise<StoredDisagreement[]>;
  /** Keep `d`, in place of the stored one with the same claim (`replaces`). */
  put(orgId: string, d: Disagreement, replaces: string | null): Promise<void>;
  remove(orgId: string, id: string): Promise<void>;
}

/**
 * Who decides one facet of a link (EdgeWriter.crm): a CRM record (its source ref), Canon (a person on a record page,
 * an approved hierarchy move, an agent), or nobody yet (null: never decided, or the register's company a
 * contact's first edge was seeded with, which an import or CRM sync put there).
 */
export type LinkOwner = { by: "crm"; provider: CrmProvider; ref: string } | { by: "canon" } | null;

/** Edges one record may have per association; a read of them is one bounded index range. */
export const EDGES_PER_RECORD_MAX = 200;
/** How far up a company's parents a new parent is checked for a cycle. */
export const PARENT_DEPTH_MAX = 32;

/** `createdAt`: when the source made a link, for an edge this creates (a CRM import's own date); its writes are dated `now`. */
export type EdgeContext = { orgId: string; source: EntrySource; actor: EntryActor; now: number; createdAt?: number };

export type EdgeCommand =
  /** Link a contact to a company. The contact's first company is its primary; `primary` makes this one primary. */
  | { op: "link"; fromId: string; toId: string; primary?: boolean }
  /** Remove a contact's company. Removing the primary makes the oldest remaining company primary. */
  | { op: "unlink"; fromId: string; toId: string }
  | { op: "makePrimary"; fromId: string; toId: string }
  /** A company's one parent, replaced or (null) removed. */
  | { op: "setParent"; accountId: string; parentId: string | null }
  /**
   * Put a person on a deal in a role, or change their role (one per deal).
   * Giving a single-holder role (Executive, N-1, Champion, Signer) moves
   * whoever held it to `involved`. `reason` is Canon's, when a person accepted
   * its suggestion; without one the edge's reason is cleared.
   */
  | { op: "setRole"; dealId: string; contactId: string; role: DealRole; reason?: string }
  | { op: "removeFromDeal"; dealId: string; contactId: string }
  /** Make a new activity (its stream id) about each of these records: companies, people or deals, by id. */
  | { op: "target"; activityId: string; toIds: readonly string[] }
  /** Make an activity no longer about these records (a CRM import that moved it). */
  | { op: "untarget"; activityId: string; toIds: readonly string[] }
  /**
   * A CRM's only: the links from `fromId` this CRM record names, all of them (a re-import). Links it made and no
   * longer names are removed, except a person's companies, which a CRM only adds; what it said about the others is no
   * longer kept.
   */
  | { op: "keepOnly"; association: "contact_account" | "deal_contact" | "activity_target"; fromId: string; toIds: readonly string[] };

export type EdgeResult = { status: "applied" | "unchanged" } | { status: "invalid"; message: string };

/**
 * Apply one command. `seed` is the company the register lists for the contact
 * (its `viaAccountId ?? accountId`), read just before: when the contact has no edges yet, it
 * becomes the contact's first, primary edge before the command runs, as an
 * import from the register row.
 *
 * A command whose actor is an integration is a CRM's and goes through the CRM rule (EdgeWriter.crm): it writes only
 * what no person decided in Canon, and keeps the rest as a disagreement. Every other actor is Canon's.
 */
export async function applyEdgeCommand(store: EdgeStore, ctx: EdgeContext, cmd: EdgeCommand, seed?: string): Promise<EdgeResult> {
  const w = new EdgeWriter(store, ctx);
  if ("fromId" in cmd && cmd.op !== "keepOnly" && (cmd.fromId === "" || cmd.toId === "")) return { status: "invalid", message: "Name a contact and a company" };
  if (seed && "fromId" in cmd && cmd.op !== "keepOnly") await w.seedContactAccount(cmd.fromId, seed);
  if (store.companyOf) {
    const company = (id: string) => store.companyOf!(ctx.orgId, id);
    if ("toId" in cmd) cmd = { ...cmd, toId: await company(cmd.toId) };
    else if (cmd.op === "keepOnly" && cmd.association === CONTACT_ACCOUNT) cmd = { ...cmd, toIds: await Promise.all(cmd.toIds.map(company)) };
  }
  return ctx.actor.kind === "integration" ? w.crm(cmd) : w.canon(cmd);
}

export class MergeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MergeError";
  }
}

/** An edge's state as a merge's undo puts it back. */
export type EdgeState = {
  active: boolean;
  primary: boolean;
  link?: LinkOwner;
  fields?: RevertedField[];
  decisions?: string[];
  /** A person's role on a deal. */
  label?: string | null;
};
/** An edge stream a merge wrote, with its state before (null: the merge created it). */
export type TouchedEdge = {
  streamId: string;
  before: EdgeState | null;
  /** Its state right after the merge: an undo leaves an edge changed since then as it is. */
  after?: EdgeState;
};

export type RepointInput = {
  object: "account" | "contact" | "deal";
  survivorId: string;
  loserIds: readonly string[];
  /** Contacts whose company nobody has worked yet, with the company the register lists: seeded as their first edge first. */
  seeds: readonly { contactId: string; accountId: string }[];
  /** Activities that name a loser in their `accountId` or `contactId` lookup (they have no edge to it). */
  activityIds: readonly string[];
};

/** Edge streams one merge may write: what one transaction's writes are sized for. */
export const MERGE_EDGES_MAX = 600;

const mainFirst = (a: EdgeRow, b: EdgeRow) => Number(b.primary) - Number(a.primary);

/** Count both directions before promoting even the first party. One extra row detects a truncated range. */
export async function checkRepointSize(store: EdgeStore, org: string, m: RepointInput, deals: number, otherReads: number) {
  const limit = EDGES_PER_RECORD_MAX + 1;
  const refuse = () => { throw new MergeError("Move some links or deals to the surviving record before merging."); };
  const active = (rows: EdgeRow[]) => {
    if (rows.length >= limit) refuse();
    return rows.filter((row) => row.active);
  };
  const activities = new Set(m.activityIds);
  let pairs = 0, singles = 0;
  // Two stored links can show one company after a merge. Both still occupy index rows.
  const stored = new Set<string>(), shown = new Set<string>();
  const countCompanies = async (id: string) => {
    const rows = await store.edgesFrom(org, CONTACT_ACCOUNT, id, limit);
    if (rows.length >= limit) refuse();
    if (id === m.survivorId) for (const row of rows) stored.add(row.originalToId ?? row.toId);
    const links: Pick<EdgeRow, "toId" | "originalToId">[] = rows.filter(e => e.active).sort(mainFirst);
    const seed = !rows.length && m.seeds.find(s => s.contactId === id);
    if (seed) {
      const originalToId = seed.accountId;
      links.push({ originalToId, toId: store.companyOf ? await store.companyOf(org, originalToId) : originalToId });
      singles++;
    }
    for (const e of links) {
      if (shown.has(e.toId)) continue;
      if (id !== m.survivorId) singles++;
      stored.add(e.originalToId ?? e.toId);
      shown.add(e.toId);
    }
    if (stored.size >= limit) refuse();
  };
  if (m.object === "contact") await countCompanies(m.survivorId);
  for (const id of m.loserIds) {
    if (m.object === "deal") {
      singles += active(await store.edgesFrom(org, DEAL_CONTACT, id, limit)).length;
    } else if (m.object === "account") {
      pairs += active(await store.edgesTo(org, ACCOUNT_PARENT, id, limit)).length;
      singles += active(await store.edgesFrom(org, ACCOUNT_PARENT, id, limit)).length;
    } else {
      await countCompanies(id);
      singles += active(await store.edgesTo(org, DEAL_CONTACT, id, limit)).length;
    }
    for (const e of active(await store.edgesTo(org, ACTIVITY_TARGET, id, limit))) activities.add(e.fromId);
  }
  singles += activities.size;
  // Budget the two transactions separately. A pair reads two hot rows and owners plus its
  // index ranges. Undo also checks peers and reads the deal rows that merge already has.
  const merge = otherReads + 8 * pairs + 7 * singles + 3 * deals;
  const undo = 8 * pairs + 5 * singles + 4 * deals;
  const partyAndShardReads = 256 + 64 * (m.loserIds.length - 1);
  if (2 * pairs + singles > MERGE_EDGES_MAX || partyAndShardReads + Math.max(merge, undo) > 4096) refuse();
}

/**
 * A person's company edge stays on its original company. Reads follow that company's merges, so undo
 * needs no compensating edges and cannot reverse later edits. The loser's parent becomes
 * the survivor's when it has none; the loser's child companies move under the survivor. For people: each of
 * the loser's companies is the survivor's too, primary only when the survivor has none. Activities about a
 * loser are about the survivor too. For deals: the loser's people are on the survivor too, in the role they had unless
 * someone there holds it already. A loser's own edges stay: reads hide edges whose other end is deleted,
 * and undoing the merge shows them again. Returns every edge stream it wrote, with its state before.
 */
export async function repointEdges(store: EdgeStore, ctx: EdgeContext, m: RepointInput): Promise<TouchedEdge[]> {
  const w = new EdgeWriter(store, ctx);
  w.touched = new Map();
  await w.repoint(m);
  return w.changes();
}

/** Undo repointEdges: each edge it wrote goes back to its state before, and edges it created are removed. */
export async function restoreEdges(store: EdgeStore, ctx: EdgeContext, touched: readonly TouchedEdge[]): Promise<string[]> {
  return new EdgeWriter(store, ctx).restore(touched);
}

/** An edge's state now, as `restoreEdges` compares and restores it, or null when the stream has none. */
export const edgeStateOf = (store: EdgeStore, orgId: string, streamId: string): Promise<EdgeState | null> =>
  new EdgeWriter(store, { orgId, source: { kind: "import", ref: "read" }, actor: { kind: "integration", id: "canon" }, now: 0 }).stateOf(streamId);

/** Whether an edge is still as an undo snapshot left it: nobody made, removed or decided it since. */
export const edgeUnchanged = (now: EdgeState, after: EdgeState): boolean =>
  now.active === after.active && now.primary === after.primary
  && (!after.decisions || (JSON.stringify(now.decisions) === JSON.stringify(after.decisions) && JSON.stringify(now.link) === JSON.stringify(after.link)));

/** A deal role set before edges (a `dealContacts` row, #225): who set it, when, and Canon's reason if accepted. */
export type LegacyDealRole = { contactId: string; role: DealRole; reason: string | null; setBy: string; at: number };

/**
 * Turn a deal's legacy roles into its first edges, each dated and attributed
 * as its row was. A deal that has any edge, active or removed, is left alone,
 * so this runs again harmlessly and never brings back a role someone removed.
 * Returns whether it wrote the deal's edges.
 */
export async function seedDealRoles(store: EdgeStore, orgId: string, dealId: string, rows: readonly LegacyDealRole[]): Promise<boolean> {
  if (!rows.length || (await store.edgesFrom(orgId, DEAL_CONTACT, dealId, 1)).length) return false;
  for (const r of [...rows].sort((a, b) => a.at - b.at)) {
    const ctx: EdgeContext = { orgId, source: { kind: "user", ref: `user:${r.setBy}` }, actor: { kind: "user", id: r.setBy }, now: r.at };
    await new EdgeWriter(store, ctx).setRole(dealId, r.contactId, r.role, r.reason);
  }
  return true;
}

const CONTACT_ACCOUNT = "contact_account" satisfies AssociationName;
const ACCOUNT_PARENT = "account_parent" satisfies AssociationName;
const DEAL_CONTACT = "deal_contact" satisfies AssociationName;
const ACTIVITY_TARGET = "activity_target" satisfies AssociationName;
/** Records one activity may be about. */
export const ACTIVITY_TARGETS_MAX = 8;
const applied: EdgeResult = { status: "applied" };
/**
 * The edge to `toId` among a record's edges, active or removed, read as one range (null: it has none). Undefined
 * when the range was cut at its cap, so the edge must be looked up.
 */
const known = (all: readonly EdgeRow[], toId: string): EdgeRow | null | undefined =>
  all.find((e) => (e.originalToId ?? e.toId) === toId) ?? (all.length < EDGES_PER_RECORD_MAX ? null : undefined);
/**
 * Of a contact's edges, the one that stands for `toId`: after merges several can show the same company. An active one
 * before a removed one, then the main one, then the one made to that company itself, so undoing a merge keeps it there.
 */
export function edgeShowing(all: readonly EdgeRow[], toId: string): EdgeRow | undefined {
  const shown = all.filter((e) => e.toId === toId);
  const active = shown.filter((e) => e.active);
  const from = active.length ? active : shown;
  return from.find((e) => e.primary) ?? from.find((e) => !e.originalToId) ?? from[0];
}
const unchanged: EdgeResult = { status: "unchanged" };

class EdgeWriter {
  private readonly def: ResolvedObjectDef = associationObjectDef();
  private changed = false;

  private readonly store: EdgeStore;
  private readonly ctx: EdgeContext;

  constructor(store: EdgeStore, ctx: EdgeContext) {
    this.store = store;
    this.ctx = ctx;
  }

  private result(): EdgeResult {
    return this.changed ? applied : unchanged;
  }

  private active(rows: readonly EdgeRow[]) {
    if (this.touched && rows.length > EDGES_PER_RECORD_MAX) throw new MergeError("This record has too many links to merge safely.");
    return rows.filter((r) => r.active);
  }

  /** Each edge stream a merge touched, with its state before (null: the merge created it). Unset outside merges. */
  touched: Map<string, EdgeState | null> | null = null;

  async changes(): Promise<TouchedEdge[]> {
    const out: TouchedEdge[] = [];
    for (const [streamId, before] of this.touched ?? []) {
      const after = await this.stateOf(streamId);
      if (!after) throw new MergeError("A link changed during the merge.");
      const { active, primary, link, decisions } = after;
      out.push({ streamId, before, after: { active, primary, link, decisions } });
    }
    return out;
  }

  async stateOf(streamId: string, flagsOnly = false) {
    const state = await this.store.getHotRow(streamId);
    if (!state) return null;
    const row = project(this.def, state);
    const edge = edgeOf(row.values, row.deletedAt);
    if (!edge) return null;
    const names = edge.association === CONTACT_ACCOUNT ? ["primary"] : edge.association === DEAL_CONTACT ? ["label", "reason"] : [];
    const fields = names.map((name) => ({ fieldId: this.def.byApiName.get(name)!.fieldId, fold: state.fields[name] ?? null }));
    // A nested undo restores the same decisions at a later stream version.
    const decisions = names.map((name) => row.meta[name]?.factId ?? "");
    const link = flagsOnly ? null
      : await this.linkOwner({ ...edge, streamId, createdAt: state.createdAt });
    return { ...edge, fields, decisions, link };
  }

  /** Save one change to an edge stream and rewrite its index row from the stream's new state. */
  private async write(cmd: SaveCommand, source: Pick<SaveContext, "source" | "actor"> = this.ctx): Promise<EdgeRow> {
    if (this.touched && this.touched.size >= MERGE_EDGES_MAX && (cmd.op === "create" || !this.touched.has(cmd.streamId))) {
      throw new MergeError(`A merge can change at most ${MERGE_EDGES_MAX} links. Merge fewer records at a time.`);
    }
    const saveCtx: SaveContext = { orgId: this.ctx.orgId, def: this.def, source: source.source, actor: source.actor, now: this.ctx.now };
    if (this.touched && cmd.op !== "create" && !this.touched.has(cmd.streamId)) this.touched.set(cmd.streamId, await this.stateOf(cmd.streamId));
    // Confirming a register or CRM primary is a new user decision even when the value stays the same.
    const dated = cmd.op === "create" && this.ctx.createdAt !== undefined ? { ...cmd, createdAt: this.ctx.createdAt } : cmd.op === "update" ? { ...cmd, reassert: true as const } : cmd;
    const r = await save(this.store, saveCtx, dated);
    if (this.touched && cmd.op === "create" && "streamId" in r && !this.touched.has(r.streamId)) this.touched.set(r.streamId, null);
    if (r.status === "invalid" || r.status === "conflict") throw new Error(`association save ${cmd.op} failed: ${JSON.stringify(r)}`);
    if (r.status === "applied" || r.status === "proposed") this.changed = true;
    const state = await this.store.getHotRow(r.streamId);
    const row = state && project(this.def, state);
    const edge = row && edgeOf(row.values, row.deletedAt);
    if (!state || !edge) throw new Error(`association stream ${r.streamId} has no edge`);
    const indexed: EdgeRow = { ...edge, streamId: r.streamId, createdAt: state.createdAt };
    if (this.touched && (cmd.op === "create" || cmd.op === "delete" || cmd.op === "restore")) {
      this.owners.set(r.streamId, await this.ownerBy(edge.association, source.source, this.ctx.now));
    }
    await this.store.putEdge(this.ctx.orgId, indexed);
    return indexed;
  }

  /** Make (association, from, to) an active edge with `primary`, creating or re-adding its stream. */
  private async ensure(association: AssociationName, fromId: string, toId: string, primary: boolean, source?: Pick<SaveContext, "source" | "actor">, known?: EdgeRow | null, removedStays = true): Promise<EdgeRow> {
    const existing = known !== undefined ? known : await this.store.findEdge(this.ctx.orgId, association, fromId, toId);
    const flag = associationDef(association).primary ? { primary } : {};
    if (!existing) return this.write({ op: "create", values: { association, fromId, toId, ...flag } }, source);
    let row = existing;
    if (removedStays && !row.active && this.touched && (await this.linkOwner(row))?.by === "canon") return row;
    if (!row.active) row = await this.write({ op: "restore", streamId: row.streamId }, source);
    if (associationDef(association).primary && !this.touched && row.primary !== primary) row = await this.write({ op: "update", streamId: row.streamId, values: { primary } }, source);
    return row;
  }

  /** The edge (from, to), from the record's edges already read when they hold it. */
  private async edgeIn(all: readonly EdgeRow[], association: AssociationName, fromId: string, toId: string): Promise<EdgeRow | null> {
    const k = known(all, toId);
    return k !== undefined ? k : this.store.findEdge(this.ctx.orgId, association, fromId, toId);
  }

  private async setPrimaryFlag(row: EdgeRow, primary: boolean) {
    if (row.primary !== primary) await this.write({ op: "update", streamId: row.streamId, values: { primary } });
  }

  async seedContactAccount(contactId: string, accountId: string) {
    const any = await this.store.edgesFrom(this.ctx.orgId, CONTACT_ACCOUNT, contactId, 1);
    if (any.length) return;
    const seeded = await this.ensure(CONTACT_ACCOUNT, contactId, accountId, true, {
      source: { kind: "import", ref: `record:contact:${contactId}` }, actor: { kind: "integration", id: "register" },
    });
    // A seeded edge is what the contact already had (its register company), so a merge's undo keeps it as seeded.
    if (this.touched) this.touched.set(seeded.streamId, await this.stateOf(seeded.streamId));
  }

  // The source holds the original decision. The suffix keeps the change off the CRM outbox.
  private carried(owner: LinkOwner) {
    const source: EntrySource = owner?.by === "crm"
      ? { kind: owner.provider, ref: `${owner.ref}${this.ctx.source.ref.match(/:(?:un)?merge:.+$/)?.[0] ?? ""}` }
      : owner ? this.ctx.source : { kind: "import", ref: this.ctx.source.ref };
    return { source, actor: this.ctx.actor };
  }

  // Replacing the fold preserves the original decision and date, even when a higher-ranked value
  // already exists. Mark the source so projecting this change never queues a CRM write.
  private async putFields(streamId: string, fields: RevertedField[], primary?: { factId: string; value: boolean }) {
    const suffix = this.ctx.source.ref.match(/:(?:un)?merge:(.+)$/)!;
    const marked = fields.map(({ fieldId, fold }) => ({
      fieldId, fold: fold && { ...fold, candidates: fold.candidates.map((fact) => ({
        ...fact, sourceRef: fact.sourceRef.split(/:(?:un)?merge:/)[0] + suffix[0],
        ...(fact.factId === primary?.factId ? { value: primary.value } : {}),
      })) },
    }));
    await this.write({ op: "revert", streamId, mergeId: suffix[1], fields: marked });
  }

  private async copyLink(edge: EdgeRow, fromId: string, toId: string, primary = false, removedStays = true) {
    const source = await this.stateOf(edge.streamId);
    if (!source) throw new MergeError("A link changed during the merge.");
    const link = this.carried(source.link);
    const existing = await this.store.findEdge(this.ctx.orgId, edge.association, fromId, toId);
    if (existing?.active && (!primary || existing.primary)) return;
    const row = edge.association === DEAL_CONTACT && !existing
      ? await this.write({ op: "create", values: { association: DEAL_CONTACT, fromId, toId, label: edge.label, reason: edge.reason ?? null } }, link)
      : await this.ensure(edge.association, fromId, toId, primary, link, existing, removedStays);
    if (row.active && source.fields.length) {
      const flag = edge.association === CONTACT_ACCOUNT ? { factId: source.decisions[0], value: primary } : undefined;
      await this.putFields(row.streamId, source.fields, flag);
    }
  }

  /**
   * Give a merge's survivor the edges of the records merged into it (CP15a, repointEdges). Every edge
   * stream this writes is recorded in `touched` with its state before.
   */
  async repoint(m: RepointInput): Promise<void> {
    const losers = new Set(m.loserIds);
    const s = m.survivorId;
    if (m.object === "account") {
      for (const loser of m.loserIds) {
        // The loser's parent becomes the survivor's, when the survivor has none and it would not loop.
        const parent = this.active(await this.store.edgesFrom(this.ctx.orgId, ACCOUNT_PARENT, loser, EDGES_PER_RECORD_MAX + 1))[0];
        const survivorParent = this.active(await this.store.edgesFrom(this.ctx.orgId, ACCOUNT_PARENT, s, EDGES_PER_RECORD_MAX + 1))[0];
        if (parent && !survivorParent && parent.toId !== s && !losers.has(parent.toId) && !(await this.isAncestor(s, parent.toId))) {
          await this.copyLink(parent, s, parent.toId);
        }
        // The loser's child companies move under the survivor.
        for (const child of this.active(await this.store.edgesTo(this.ctx.orgId, ACCOUNT_PARENT, loser, EDGES_PER_RECORD_MAX + 1))) {
          if (child.fromId === s || losers.has(child.fromId) || (await this.isAncestor(child.fromId, s))) continue;
          await this.write({ op: "delete", streamId: child.streamId }, this.carried(await this.linkOwner(child)));
          // Moving the child from the survivor to this duplicate once removed its link here. It still needs a parent.
          await this.copyLink(child, child.fromId, s, false, false);
        }
      }
    } else if (m.object === "deal") {
      for (const loser of m.loserIds) {
        for (const e of this.active(await this.store.edgesFrom(this.ctx.orgId, DEAL_CONTACT, loser, EDGES_PER_RECORD_MAX + 1))) {
          const ours = this.active(await this.store.edgesFrom(this.ctx.orgId, DEAL_CONTACT, s, EDGES_PER_RECORD_MAX + 1));
          const taken = DEAL_SINGLE_ROLES.has(e.label as DealRole) && ours.some((x) => x.label === e.label && x.toId !== e.toId);
          if (!taken) await this.copyLink(e, s, e.toId);
          else {
            const there = await this.store.findEdge(this.ctx.orgId, DEAL_CONTACT, s, e.toId);
            const link = this.carried(await this.linkOwner(e));
            const values = { label: "involved" satisfies DealRole, reason: null };
            if (!there) await this.write({ op: "create", values: { association: DEAL_CONTACT, fromId: s, toId: e.toId, ...values } }, link);
            // Taken off by an undone merge, they come back, in no role another person has since.
            else if (!there.active) {
              const back = await this.ensure(DEAL_CONTACT, s, e.toId, false, link, there);
              if (back.active && back.label !== values.label) await this.write({ op: "update", streamId: back.streamId, values }, link);
            }
          }
        }
      }
    } else {
      for (const seed of m.seeds) await this.seedContactAccount(seed.contactId, seed.accountId);
      for (const loser of m.loserIds) {
        // Companies: each of the loser's companies is the survivor's too; its primary only when the survivor has none.
        const companies = this.active(await this.store.edgesFrom(this.ctx.orgId, CONTACT_ACCOUNT, loser, EDGES_PER_RECORD_MAX + 1));
        // Two original companies can now show as one. Keep the main link when deduplicating.
        for (const e of companies.sort(mainFirst)) {
          const ours = this.active(await this.store.edgesFrom(this.ctx.orgId, CONTACT_ACCOUNT, s, EDGES_PER_RECORD_MAX + 1));
          if (ours.some((x) => x.toId === e.toId)) continue;
          await this.copyLink(e, s, e.originalToId ?? e.toId, e.primary && !ours.some((x) => x.primary));
        }
        // Deal roles: the survivor takes the loser's role on each deal it is not on yet. The loser's edge stays,
        // hidden while it is merged, so a single role (one economic buyer) is never held twice where anyone reads it.
        for (const e of this.active(await this.store.edgesTo(this.ctx.orgId, DEAL_CONTACT, loser, EDGES_PER_RECORD_MAX + 1))) {
          await this.copyLink(e, e.fromId, s);
        }
      }
    }
    // Activities about a loser, by edge or by its lookup, are about the survivor too.
    const activities = new Map<string, LinkOwner>(m.activityIds.map((id) => [id, null]));
    for (const loser of m.loserIds) {
      for (const e of this.active(await this.store.edgesTo(this.ctx.orgId, ACTIVITY_TARGET, loser, EDGES_PER_RECORD_MAX + 1))) activities.set(e.fromId, await this.linkOwner(e));
    }
    for (const [activityId, owner] of activities) await this.ensure(ACTIVITY_TARGET, activityId, s, false, this.carried(owner));
  }

  // Version 1 snapshots restore only flags, directly from hot rows.
  async restore(touched: readonly TouchedEdge[]): Promise<string[]> {
    const rows = await Promise.all(touched.map(async (t) => {
      const after = t.after;
      const legacy = !after?.decisions;
      const now = await this.stateOf(t.streamId, legacy);
      const same = now && after && edgeUnchanged(now, after);
      const group = now && (now.association === CONTACT_ACCOUNT || now.association === ACCOUNT_PARENT)
        ? now.association + ":" + now.fromId : undefined;
      return { streamId: t.streamId, now, before: same ? t.before : undefined, legacy, group };
    }));
    // A later choice of main company or parent holds the entire set together.
    const held = new Set(rows.flatMap(({ group, before }) => group && before === undefined ? [group] : []));
    const restoring = new Set(touched.map((t) => t.streamId));
    for (const { now, group, before } of rows) {
      if (!group || !now || !before?.active || held.has(group) || !(before.primary || now.association === ACCOUNT_PARENT)) continue;
      const peers = await this.store.edgesFrom(this.ctx.orgId, now.association, now.fromId, EDGES_PER_RECORD_MAX + 1);
      if (peers.length > EDGES_PER_RECORD_MAX || peers.some((e) => !restoring.has(e.streamId) && e.active && (e.primary || e.association === ACCOUNT_PARENT))) held.add(group);
    }
    // A role one person holds goes back only when nobody else on the deal holds it once this is done.
    const heldRoles = new Set<string>();
    const settled = new Map(rows.map((r) => [r.streamId, r.before]));
    for (const { streamId, now, before } of rows) {
      if (now?.association !== DEAL_CONTACT || !before?.active || !before.label || !DEAL_SINGLE_ROLES.has(before.label as DealRole)) continue;
      const peers = await this.store.edgesFrom(this.ctx.orgId, DEAL_CONTACT, now.fromId, EDGES_PER_RECORD_MAX + 1);
      if (peers.length > EDGES_PER_RECORD_MAX || peers.some((e) => e.streamId !== streamId && e.active && e.label === before.label && settled.get(e.streamId) === undefined)) heldRoles.add(streamId);
    }
    const kept: string[] = [];
    for (const { streamId, now, before, legacy, group } of rows.sort((a, b) => Number(!!a.before?.primary) - Number(!!b.before?.primary))) {
      if (!now || before === undefined || (group && held.has(group)) || heldRoles.has(streamId)) {
        kept.push(`link:${streamId}`);
        continue;
      }
      const link = legacy ? this.ctx : this.carried(before?.link ?? null);
      if (before?.active && !now.active) await this.write({ op: "restore", streamId }, link);
      if (now.active || before?.active) {
        if (legacy) {
          const primary = !!before?.active && before.primary;
          if (now.primary !== primary) await this.write({ op: "update", streamId, values: { primary } });
        } else if (before?.fields?.length) await this.putFields(streamId, before.fields);
        else if (!before && now.association === CONTACT_ACCOUNT) {
          // Even a new link being removed needs an unowned primary decision with a merge ref.
          // The register uses that ref when a contact loses its last company.
          await this.putFields(streamId, now.fields.map(({ fieldId }) => ({
            fieldId, fold: {
              candidates: [{ fieldId, value: false, factId: `${streamId}@${this.ctx.source.ref}`, sourceKind: "import",
                sourceRef: this.ctx.source.ref, observedAt: 0, confidence: 1 }], pending: [], observed: [],
            },
          })));
        }
      }
      if (!before?.active && now.active) await this.write({ op: "delete", streamId }, link);
    }
    return kept;
  }

  /** `all`: the contact's edges, active or removed, when already read. */
  async link(contactId: string, accountId: string, primary: boolean, all?: EdgeRow[]): Promise<EdgeResult> {
    all ??= await this.store.edgesFrom(this.ctx.orgId, CONTACT_ACCOUNT, contactId, EDGES_PER_RECORD_MAX);
    const edges = this.active(all);
    const current = edgeShowing(edges, accountId);
    if (current) return primary ? this.choosePrimary(edges, current) : this.result();
    if (edges.length >= EDGES_PER_RECORD_MAX) return { status: "invalid", message: `A contact can have at most ${EDGES_PER_RECORD_MAX} companies` };
    const makePrimary = primary || !edges.some((e) => e.primary);
    // Demote first, so the contact never shows two primaries, even inside the transaction.
    if (makePrimary) for (const e of edges) await this.setPrimaryFlag(e, false);
    await this.ensure(CONTACT_ACCOUNT, contactId, accountId, makePrimary, undefined, known(all, accountId));
    return this.result();
  }

  async unlink(contactId: string, accountId: string): Promise<EdgeResult> {
    const edges = this.active(await this.store.edgesFrom(this.ctx.orgId, CONTACT_ACCOUNT, contactId, EDGES_PER_RECORD_MAX));
    const removed = new Set<EdgeRow>();
    for (const e of edges) {
      if (e.toId !== accountId) continue;
      if (this.ctx.actor.kind === "integration") {
        const owner = await this.linkOwner(e);
        if (owner?.by !== "crm" || owner.provider !== this.provider) continue;
      }
      await this.setPrimaryFlag(e, false);
      await this.write({ op: "delete", streamId: e.streamId });
      removed.add(e);
    }
    const rest = edges.filter(e => !removed.has(e));
    if (removed.size && rest.length && !rest.some((e) => e.primary)) {
      const oldest = [...rest].sort((a, b) => a.createdAt - b.createdAt)[0];
      await this.setPrimaryFlag(oldest, true);
    }
    return this.result();
  }

  async makePrimary(contactId: string, accountId: string): Promise<EdgeResult> {
    const edges = this.active(await this.store.edgesFrom(this.ctx.orgId, CONTACT_ACCOUNT, contactId, EDGES_PER_RECORD_MAX));
    const target = edgeShowing(edges, accountId);
    if (!target) return { status: "invalid", message: "That company is not linked to this contact" };
    return this.choosePrimary(edges, target);
  }

  private async choosePrimary(edges: readonly EdgeRow[], target: EdgeRow): Promise<EdgeResult> {
    if (target.primary) {
      if (this.ctx.actor.kind === "user" && (await this.fieldOwner(target, "primary"))?.by !== "canon") {
        await this.write({ op: "update", streamId: target.streamId, values: { primary: true } });
      }
      return this.result();
    }
    for (const e of edges) if (e !== target) await this.setPrimaryFlag(e, false);
    await this.setPrimaryFlag(target, true);
    return this.result();
  }

  async target(activityId: string, toIds: readonly string[]): Promise<EdgeResult> {
    const ends = [...new Set(toIds.filter(Boolean))];
    if (!activityId || !ends.length) return { status: "invalid", message: "Name an activity and a record it is about" };
    if (ends.length > ACTIVITY_TARGETS_MAX) return { status: "invalid", message: `An activity can be about at most ${ACTIVITY_TARGETS_MAX} records` };
    for (const toId of ends) await this.ensure(ACTIVITY_TARGET, activityId, toId, false);
    return this.result();
  }

  async untarget(activityId: string, toIds: readonly string[]): Promise<EdgeResult> {
    for (const toId of new Set(toIds)) {
      const edge = await this.store.findEdge(this.ctx.orgId, ACTIVITY_TARGET, activityId, toId);
      if (edge?.active) await this.write({ op: "delete", streamId: edge.streamId });
    }
    return this.result();
  }

  /** A Canon command: written as asked. */
  async canon(cmd: EdgeCommand): Promise<EdgeResult> {
    switch (cmd.op) {
      case "link": return this.link(cmd.fromId, cmd.toId, cmd.primary === true);
      case "unlink": return this.unlink(cmd.fromId, cmd.toId);
      case "makePrimary": return this.makePrimary(cmd.fromId, cmd.toId);
      case "setParent": return (await this.parentRefusal(cmd.accountId, cmd.parentId)) ?? this.writeParent(cmd.accountId, cmd.parentId);
      case "setRole": return this.setRole(cmd.dealId, cmd.contactId, cmd.role, cmd.reason ?? null);
      case "removeFromDeal": return this.removeFromDeal(cmd.dealId, cmd.contactId);
      case "target": return this.target(cmd.activityId, cmd.toIds);
      case "untarget": return this.untarget(cmd.activityId, cmd.toIds);
      case "keepOnly": return { status: "invalid", message: "Only a CRM import removes the links it no longer names" };
    }
  }

  /**
   * The CRM rule: the one place a CRM import or sync (actor `integration`, source the CRM record) writes links. A
   * person's intervention has priority. Each command is judged on the facets a person can decide about its links:
   * - a company's parent (`parent`): many-to-one, so one value, decided over all the company's parent links;
   * - whether a link exists (`link`), for each company a person is at, person on a deal and record an activity is about;
   * - which of a person's companies is primary (`primary`), and a person's role on a deal (`role`): the field on the link.
   * A facet Canon decides (linkOwner, fieldOwner) is not written over: what the CRM says instead is kept as a
   * disagreement, once per value, for a person to take or leave, and is cleared when the CRM agrees. A facet a CRM
   * decides, or nobody yet, follows the CRM. A CRM removes only a link it made itself: for a parent, that CRM record
   * (several CRM records can be one Canon company); otherwise, that CRM.
   */
  async crm(cmd: EdgeCommand): Promise<EdgeResult> {
    if (!CRM_PROVIDERS.has(this.ctx.source.kind)) throw new Error(`an integration's link write needs a CRM source, not ${this.ctx.source.kind}`);
    switch (cmd.op) {
      case "link": return this.crmLink(cmd.fromId, cmd.toId, cmd.primary === true);
      case "makePrimary": return this.crmLink(cmd.fromId, cmd.toId, true);
      case "unlink": return this.unlink(cmd.fromId, cmd.toId);
      case "setParent": return (await this.parentRefusal(cmd.accountId, cmd.parentId)) ?? this.crmSetParent(cmd.accountId, cmd.parentId);
      case "setRole": return this.crmSetRole(cmd.dealId, cmd.contactId, cmd.role);
      case "removeFromDeal": return (await this.crmOwns(DEAL_CONTACT, cmd.dealId, cmd.contactId)) ? this.removeFromDeal(cmd.dealId, cmd.contactId) : this.result();
      case "target": return this.crmTarget(cmd.activityId, cmd.toIds);
      case "untarget":
        for (const toId of new Set(cmd.toIds)) if (await this.crmOwns(ACTIVITY_TARGET, cmd.activityId, toId)) await this.untarget(cmd.activityId, [toId]);
        return this.result();
      case "keepOnly": return this.crmKeepOnly(cmd.association, cmd.fromId, cmd.toIds);
    }
  }

  private get provider(): CrmProvider {
    return this.ctx.source.kind as CrmProvider;
  }

  /** Who a source is, as an owner: a CRM record, nobody (the register's seeded company), or Canon. */
  private async ownerBy(association: AssociationName, source: EntrySource, at: number): Promise<LinkOwner> {
    if (CRM_PROVIDERS.has(source.kind)) return { by: "crm", provider: source.kind as CrmProvider, ref: source.ref.split(/:(?:un)?merge:/)[0] };
    if (source.kind === "import") return null;
    const userId = source.kind === "user" && source.ref.startsWith("user:") ? source.ref.slice("user:".length).split(/:(?:un)?merge:/)[0] : null;
    if (userId && (await this.store.legacyHubspotImport?.(this.ctx.orgId, association, userId, at))) return { by: "crm", provider: "hubspot", ref: "hubspot:legacy" };
    return { by: "canon" };
  }

  private readonly owners = new Map<string, LinkOwner>();
  private async linkOwner(edge: EdgeRow): Promise<LinkOwner> {
    if (this.owners.has(edge.streamId)) return this.owners.get(edge.streamId)!;
    const entry = await this.store.lastLifecycle(edge.streamId);
    const owner = entry ? await this.ownerBy(edge.association, entry.source, entry.observedAt) : null;
    if (this.touched) this.owners.set(edge.streamId, owner);
    return owner;
  }

  /** Who decides a field on an edge (a contact's primary flag, a deal role): the source of the value it shows, from its hot row. */
  private async fieldOwner(edge: EdgeRow, field: "primary" | "label"): Promise<LinkOwner> {
    const state = await this.store.getHotRow(edge.streamId);
    const factId = state && project(this.def, state).meta[field]?.factId;
    const fact = factId ? state.fields[field]?.candidates.find((c) => c.factId === factId) : undefined;
    return fact ? this.ownerBy(edge.association, { kind: fact.sourceKind, ref: fact.sourceRef }, fact.observedAt) : null;
  }

  /** Whether this CRM made the active edge (from, to), so it may remove it. */
  private async crmOwns(association: AssociationName, fromId: string, toId: string): Promise<boolean> {
    const edge = await this.store.findEdge(this.ctx.orgId, association, fromId, toId);
    if (!edge?.active) return false;
    const owner = await this.linkOwner(edge);
    return owner?.by === "crm" && owner.provider === this.provider;
  }

  private claim(c: Pick<Disagreement, "association" | "fromId" | "toId" | "primary" | "label">): Disagreement {
    return { ...c, provider: this.provider, ref: this.ctx.source.ref, seenAt: this.ctx.now };
  }

  private disagreementStore(): DisagreementStore {
    if (!this.store.disagreements) throw new Error("a CRM write of a claimed association needs a disagreement store");
    return this.store.disagreements;
  }

  /** Keep what the CRM says instead of what Canon decided, unless it is already kept with the same value. */
  private async disagree(d: Disagreement): Promise<void> {
    const store = this.disagreementStore();
    const kept = (await store.of(this.ctx.orgId, d.fromId)).find((k) => sameClaim(k, d));
    if (kept && kept.toId === d.toId && kept.label === d.label) return;
    await store.put(this.ctx.orgId, d, kept?.id ?? null);
  }

  /** The CRM agrees with Canon on this claim: nothing is kept for it. */
  private async agree(d: Disagreement): Promise<void> {
    const store = this.disagreementStore();
    for (const k of await store.of(this.ctx.orgId, d.fromId)) if (sameClaim(k, d)) await store.remove(this.ctx.orgId, k.id);
  }

  /**
   * A CRM lists a person at a company, first (`primary`) when it is their primary. A company a person removed them from
   * stays removed; a primary company a person chose stays primary. The person's first company is primary when they
   * have none, as on the record page.
   */
  private async crmLink(contactId: string, accountId: string, primary: boolean): Promise<EdgeResult> {
    const all = await this.store.edgesFrom(this.ctx.orgId, CONTACT_ACCOUNT, contactId, EDGES_PER_RECORD_MAX + 1);
    if (all.length > EDGES_PER_RECORD_MAX) return { status: "invalid", message: "Too many company links to check past removals." };
    const edges = this.active(all);
    const at = this.claim({ association: CONTACT_ACCOUNT, fromId: contactId, toId: accountId });
    if (!edges.some((e) => e.toId === accountId)) {
      // A removal on any original company still applies to the company shown today.
      for (const removed of all) {
        if (removed.toId !== accountId || (await this.linkOwner(removed))?.by !== "canon") continue;
        await this.disagree(at);
        return this.result();
      }
    }
    const primaryNow = edges.find((e) => e.primary);
    const asPrimary = { ...at, primary: true as const };
    const takesPrimary = primary && (!primaryNow || primaryNow.toId === accountId || (await this.fieldOwner(primaryNow, "primary"))?.by !== "canon");
    const result = await this.link(contactId, accountId, takesPrimary, all);
    if (result.status === "invalid") return result;
    await this.agree(at);
    if (primary) await (takesPrimary ? this.agree(asPrimary) : this.disagree(asPrimary));
    return result;
  }

  /**
   * A CRM puts a person on a deal in a role. A person a person removed from the deal stays off it, and a role a person
   * gave stays: the CRM's role is kept as a disagreement. A single-holder role a person gave someone else stays theirs,
   * and a newcomer the CRM gives it joins as involved.
   */
  private async crmSetRole(dealId: string, contactId: string, role: DealRole): Promise<EdgeResult> {
    if (!dealId || !contactId) return { status: "invalid", message: "Name a deal and a person" };
    if (!DEAL_ROLES.includes(role)) return { status: "invalid", message: `Unknown role ${role}` };
    const all = await this.store.edgesFrom(this.ctx.orgId, DEAL_CONTACT, dealId, EDGES_PER_RECORD_MAX);
    const edges = this.active(all);
    const current = edges.find((e) => e.toId === contactId);
    const said = this.claim({ association: DEAL_CONTACT, fromId: dealId, toId: contactId, label: role });
    if (current?.label === role) {
      await this.agree(said);
      return this.result();
    }
    const removed = current ? null : await this.edgeIn(all, DEAL_CONTACT, dealId, contactId);
    const holder = DEAL_SINGLE_ROLES.has(role) ? edges.find((e) => e.toId !== contactId && e.label === role) : undefined;
    const keptOff = removed !== null && (await this.linkOwner(removed))?.by === "canon";
    const keptRole = !keptOff && current !== undefined && (await this.fieldOwner(current, "label"))?.by === "canon";
    const keptHolder = !keptOff && !keptRole && holder !== undefined && (await this.fieldOwner(holder, "label"))?.by === "canon";
    if (!keptOff && !keptRole && !keptHolder) {
      const result = await this.setRole(dealId, contactId, role, null, all);
      if (result.status !== "invalid") await this.agree(said);
      return result;
    }
    await this.disagree(said);
    // Only the single role was a person's (someone else holds it): the CRM's newcomer still joins the deal, as involved.
    return keptHolder && !current ? this.setRole(dealId, contactId, "involved", null, all) : this.result();
  }

  /** A CRM makes an activity about these records. One a person took it off stays off. */
  private async crmTarget(activityId: string, toIds: readonly string[]): Promise<EdgeResult> {
    const allowed: string[] = [];
    for (const toId of new Set(toIds.filter(Boolean))) {
      const edge = await this.store.findEdge(this.ctx.orgId, ACTIVITY_TARGET, activityId, toId);
      if (edge && !edge.active && (await this.linkOwner(edge))?.by === "canon") continue;
      allowed.push(toId);
    }
    if (!allowed.length) return toIds.length ? this.result() : this.target(activityId, toIds);
    return this.target(activityId, allowed);
  }

  /** See `keepOnly`. Links a person made or put back stay. */
  private async crmKeepOnly(association: "contact_account" | "deal_contact" | "activity_target", fromId: string, keep: readonly string[]): Promise<EdgeResult> {
    for (const e of association === CONTACT_ACCOUNT ? [] : await this.store.edgesFrom(this.ctx.orgId, association, fromId, EDGES_PER_RECORD_MAX)) {
      if (!e.active || keep.includes(e.toId)) continue;
      const owner = await this.linkOwner(e);
      if (owner?.by !== "crm" || owner.provider !== this.provider) continue;
      await (association === DEAL_CONTACT ? this.removeFromDeal(fromId, e.toId) : this.untarget(fromId, [e.toId]));
    }
    if (CLAIMED.has(association)) {
      const store = this.disagreementStore();
      for (const k of await store.of(this.ctx.orgId, fromId)) {
        if (k.association !== association || k.provider !== this.provider || k.toId === null) continue;
        const id = association === CONTACT_ACCOUNT && this.store.companyOf ? await this.store.companyOf(this.ctx.orgId, k.toId) : k.toId;
        if (!keep.includes(id)) await store.remove(this.ctx.orgId, k.id);
      }
    }
    return this.result();
  }

  /** Why a company cannot have this parent, or null. */
  private async parentRefusal(accountId: string, parentId: string | null): Promise<EdgeResult | null> {
    if (!accountId) return { status: "invalid", message: "Name a company" };
    if (parentId === accountId) return { status: "invalid", message: "A company cannot be its own parent" };
    if (parentId && (await this.isAncestor(accountId, parentId))) return { status: "invalid", message: "That company is already below this one" };
    return null;
  }

  private async writeParent(accountId: string, parentId: string | null): Promise<EdgeResult> {
    const parents = this.active(await this.store.edgesFrom(this.ctx.orgId, ACCOUNT_PARENT, accountId, EDGES_PER_RECORD_MAX));
    for (const p of parents) if (p.toId !== parentId) await this.write({ op: "delete", streamId: p.streamId });
    if (parentId && !parents.some((p) => p.toId === parentId)) await this.ensure(ACCOUNT_PARENT, accountId, parentId, false);
    return this.result();
  }

  /**
   * A company's parent now and who decides it: the owner of its active parent link, or with none active, of the one
   * removed last. Null when the company never had a parent.
   */
  private async parentOwner(accountId: string): Promise<{ current: string | null; owner: LinkOwner }> {
    const rows = await this.store.edgesFrom(this.ctx.orgId, ACCOUNT_PARENT, accountId, EDGES_PER_RECORD_MAX);
    const active = rows.find((r) => r.active);
    if (active) return { current: active.toId, owner: await this.linkOwner(active) };
    let latest: { row: EdgeRow; at: number } | null = null;
    for (const r of rows) {
      const life = (await this.store.getHotRow(r.streamId))?.lifecycle;
      const at = life?.status === "deleted" ? life.at : r.createdAt;
      if (!latest || at >= latest.at) latest = { row: r, at };
    }
    return { current: null, owner: latest ? await this.linkOwner(latest.row) : null };
  }

  /** A CRM sets or clears a company's parent (see crm). HubSpot never clears one; a CRM record clears only a link it made itself. */
  private async crmSetParent(accountId: string, parentId: string | null): Promise<EdgeResult> {
    const { current, owner } = await this.parentOwner(accountId);
    const said = this.claim({ association: ACCOUNT_PARENT, fromId: accountId, toId: parentId });
    if (current === parentId) {
      await this.agree(said);
      return unchanged;
    }
    if (owner?.by === "canon") {
      await this.disagree(said);
      return unchanged;
    }
    if (parentId === null && owner?.ref !== this.ctx.source.ref) return unchanged;
    return this.writeParent(accountId, parentId);
  }

  /** `all`: the deal's edges, active or removed, when already read. */
  async setRole(dealId: string, contactId: string, role: DealRole, reason: string | null, all?: EdgeRow[]): Promise<EdgeResult> {
    if (!dealId || !contactId) return { status: "invalid", message: "Name a deal and a person" };
    if (!DEAL_ROLES.includes(role)) return { status: "invalid", message: `Unknown role ${role}` };
    all ??= await this.store.edgesFrom(this.ctx.orgId, DEAL_CONTACT, dealId, EDGES_PER_RECORD_MAX);
    const edges = this.active(all);
    const current = edges.find((e) => e.toId === contactId);
    if (!current && edges.length >= EDGES_PER_RECORD_MAX) return { status: "invalid", message: `A deal can have at most ${EDGES_PER_RECORD_MAX} people` };
    if (DEAL_SINGLE_ROLES.has(role)) {
      for (const e of edges) {
        if (e.toId !== contactId && e.label === role) await this.write({ op: "update", streamId: e.streamId, values: { label: "involved", reason: null } });
      }
    }
    const values = { label: role, reason };
    if (current) {
      if (current.label !== role || current.reason !== reason) await this.write({ op: "update", streamId: current.streamId, values });
      return this.result();
    }
    const removed = await this.edgeIn(all, DEAL_CONTACT, dealId, contactId);
    if (!removed) {
      await this.write({ op: "create", values: { association: DEAL_CONTACT, fromId: dealId, toId: contactId, ...values } });
      return this.result();
    }
    await this.write({ op: "restore", streamId: removed.streamId });
    await this.write({ op: "update", streamId: removed.streamId, values });
    return this.result();
  }

  async removeFromDeal(dealId: string, contactId: string): Promise<EdgeResult> {
    const edge = await this.store.findEdge(this.ctx.orgId, DEAL_CONTACT, dealId, contactId);
    if (edge?.active) await this.write({ op: "delete", streamId: edge.streamId });
    return this.result();
  }

  /** Whether `accountId` is `candidate` or one of its parents' parents: then `candidate` cannot become its parent. */
  private async isAncestor(accountId: string, candidate: string): Promise<boolean> {
    let current = candidate;
    for (let depth = 0; depth < PARENT_DEPTH_MAX; depth++) {
      const up = this.active(await this.store.edgesFrom(this.ctx.orgId, ACCOUNT_PARENT, current, EDGES_PER_RECORD_MAX));
      if (!up.length) return false;
      current = up[0].toId;
      if (current === accountId) return true;
    }
    if (this.touched) throw new MergeError("This company hierarchy is too deep to merge safely.");
    return true;
  }
}
