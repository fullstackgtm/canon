import { getDocumentSize } from "convex/values";
import { z } from "zod";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { displayedCompanyEdge } from "../associations";
import { shardHeads } from "../ledgerFeed";
import { registerStreamOf, view } from "../objects";
import { checkDismissals, DismissedPair } from "../recordMerges";
import { ID, normalizeEmail } from "./canon/identity";
import { contactHasShare } from "./modules/visitors";
import { mergedAwayEntity } from "./mergedAway";
import { MergeError } from "./objects/associations";
import { linkedinKey } from "./objects/duplicates";
import { automaticMerge, contained, personReferences, type Person } from "./objects/automaticMerge";
import { orgRecipe } from "./recipes";
import { suppressionFor } from "./suppressions/store";
import { webPersonNameKey } from "./tam/webPeople";

type OrgId = Id<"organizations">;
const register = z.looseObject({
  id: z.string().min(1), accountId: z.string().min(1), fullName: z.string(), updatedAt: z.number(),
  liveCompany: z.string().min(1), companyStream: z.string().nullable(), companyDomain: z.string(),
  stream: z.string().nullable(), ledgerVersion: z.number().nullable(), born: z.number(), origins: z.array(z.string()).min(1),
  source: z.string(), sfId: z.string().nullable(), custom: z.string().nullable(), accountLedger: z.boolean().nullable(),
  email: z.string().nullable(), linkedinUrl: z.string().nullable(), phone: z.string().nullable(), title: z.string().nullable(),
  additionalEmails: z.array(z.string()).nullable(), additionalPhones: z.array(z.string()).nullable(), emailStatus: z.string().nullable(),
  status: z.string(), ownerId: z.string().nullable(), leadStatus: z.string().nullable(), lifecycleStage: z.string().nullable(),
  version: z.number(), deletedAt: z.null(), mergedInto: z.null(),
});
type Row = z.infer<typeof register>;
const group = z.object({ size: z.number(), rows: z.array(register), linked: z.array(z.string()), through: z.record(z.string(), z.number()) });

const metadata = new Set(["id", "accountId", "viaAccountId", "viaTargetId", "accountLedger", "companyStream", "liveCompany", "companyDomain",
  "born", "origins", "updatedAt", "source", "version", "sfId", "stream", "ledgerVersion", "custom", "mergedInto", "deletedAt"]);
const fill = /^(?:pdl|quickenrich|leadsforge|icypeas|prospeo|crustdata|company_people:.+|domain|enrichment|canon_field|ledger)$/i;

async function references(ctx: QueryCtx, orgId: OrgId, id: string) {
  const db = ctx.db;
  return (await Promise.all([
    db.query("sfConflicts").withIndex("by_orgId_and_recordId_and_field_and_status", q => q.eq("orgId", orgId).eq("recordId", id)).first(),
    db.query("workspaceProposals").withIndex("by_orgId_sourceRecord", q => q.eq("orgId", orgId).eq("sourceContext.recordId", id)).first(),
    db.query("patchOperations").withIndex("by_orgId_objectId", q => q.eq("orgId", orgId).eq("objectId", id)).first(),
    db.query("callSuggestions").withIndex("by_orgId_matchId", q => q.eq("orgId", orgId).eq("matchId", id)).first(),
    db.query("callSuggestions").withIndex("by_orgId_recordId", q => q.eq("orgId", orgId).eq("recordId", id)).first(),
    db.query("dealContacts").withIndex("by_orgId_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
    db.query("dealPlayPeople").withIndex("by_orgId_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
    db.query("audienceMembers").withIndex("by_orgId_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
    db.query("audienceAdditions").withIndex("by_orgId_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
    db.query("sequenceRecipientChecks").withIndex("by_orgId_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
    db.query("dialerDoNotCall").withIndex("by_orgId_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
    db.query("dialerQueueItems").withIndex("by_orgId_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
    db.query("dialerCalls").withIndex("by_orgId_and_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
    db.query("emailSends").withIndex("by_orgId_and_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
    db.query("linkedinEnrollments").withIndex("by_orgId_and_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
    db.query("conversationContacts").withIndex("by_orgId_and_contactId", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
    db.query("dealPlaySteps").withIndex("by_orgId_and_contactId_and_state", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
    db.query("sequenceEnrollments").withIndex("by_orgId_and_contactId_and_state", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
    db.query("suppressions").withIndex("by_orgId_and_contactId_and_state", q => q.eq("orgId", orgId).eq("contactId", id)).first(),
    db.query("dealPlayPeople").withIndex("by_orgId_reportsTo", q => q.eq("orgId", orgId).eq("reportsTo", id)).first(),
    contactHasShare(ctx, orgId, id),
    db.query("agentTurns").withIndex("by_orgId_routing_contactId", q => q.eq("orgId", orgId).eq("routing.contactId", id)).first(),
    db.query("outboundMessages").withIndex("by_orgId_mailboxContact", q => q.eq("orgId", orgId).eq("mailbox.prepared.recipient.contactId", id)).first(),
    db.query("outboundMessages").withIndex("by_orgId_refusedContact", q => q.eq("orgId", orgId).eq("mailboxRefusal.recipient.contactId", id)).first(),
    db.query("outboxRequests").withIndex("by_orgId_frozen_contactId", q => q.eq("orgId", orgId).eq("frozen.contactId", id)).first(),
    db.query("dealPlaySteps").withIndex("by_orgId_draft_contactId", q => q.eq("orgId", orgId).eq("draft.contactId", id)).first(),
    db.query("observations").withIndex("by_orgId_subjectContactId_observedAt", q => q.eq("orgId", orgId).eq("subject.contactId", id)).first(),
    ...["deal_contact", "activity_target"].map(a => db.query("associations").withIndex("by_orgId_association_toId",
      q => q.eq("orgId", orgId).eq("association", a).eq("toId", id)).first()),
  ])).some(Boolean);
}

async function suppressed(ctx: QueryCtx, orgId: OrgId, r: Row) {
  const addresses = [r.email, ...r.additionalEmails ?? []];
  const phones = [r.phone, ...r.additionalPhones ?? []];
  if (await ctx.db.query("webPeopleSuppressions").withIndex("by_domain_and_nameKey", q =>
    q.eq("domain", r.companyDomain).eq("nameKey", webPersonNameKey(r.fullName))).first()) return true;
  for (const email of addresses) {
    const blocked = await suppressionFor(ctx, orgId, { email: email ?? undefined, linkedinUrl: r.linkedinUrl ?? undefined }, "automated_outreach");
    if (blocked.email.blocked || blocked.linkedin.blocked) return true;
  }
  for (const phone of phones) if (phone && (await suppressionFor(ctx, orgId, { phone }, "automated_outreach")).voice.blocked) return true;
  return false;
}

async function live(ctx: QueryCtx, orgId: OrgId, object: "contact" | "account", id: string, stream: string | null) {
  if (await mergedAwayEntity(ctx, orgId, object, id)) throw new MergeError("Already merged");
  const linked = await registerStreamOf(ctx, orgId, object, id);
  const key = stream ? ctx.db.normalizeId("canonEntities", stream) : linked;
  if (stream && (!key || (linked && key !== linked))) throw new MergeError("Identity changed");
  if (!key) return null;
  const row = await view(ctx, orgId, key, 100, new Map(), true);
  if (!row || !row.complete || row.object !== object || row.lifecycle.status !== "active") throw new MergeError("Record unavailable");
  return row;
}

async function census(ctx: QueryCtx, orgId: OrgId, r: Row, employed: string) {
  if (2 + (r.additionalEmails?.length ?? 0) + (r.additionalPhones?.length ?? 0) > 25) throw new MergeError("Too many contact details");
  const row = await live(ctx, orgId, "contact", r.id, r.stream);
  if (row ? !r.stream || row.version !== r.ledgerVersion : r.ledgerVersion !== null) throw new MergeError("Waiting for the register");
  const edges = await ctx.db.query("associations").withIndex("by_orgId_association_fromId_toId", q =>
    q.eq("orgId", orgId).eq("association", "contact_account").eq("fromId", r.id)).take(51);
  const primary = edges.filter(e => e.active && e.primary);
  if (edges.length > 50 || ((edges.length || r.accountLedger) && primary.length !== 1)) throw new MergeError("Company link unclear");
  const company = primary.length ? (await displayedCompanyEdge(ctx, orgId, { ...primary[0], association: "contact_account", reason: primary[0].reason ?? null })).toId : r.accountId;
  if (company !== r.liveCompany) throw new MergeError("Company link changed");
  await live(ctx, orgId, "account", company, r.companyStream);
  const custom = r.custom ? z.record(z.string(), z.unknown()).parse(JSON.parse(r.custom)) : {};
  const values = Object.fromEntries(Object.entries(r).filter(([k]) => !metadata.has(k)));
  for (const [key, value] of Object.entries(custom)) {
    if (!key.startsWith("custom.")) throw new MergeError("Unknown custom field");
    values[key] = value;
  }
  const person: Person = { id: r.id, born: r.born, updatedAt: r.updatedAt, company, values };
  const gone = (key: string, value: unknown) => (key === employed || key === "custom.still_at_company") && value === false ||
    key === "custom.job_change" && !!value;
  const employment = await ctx.db.query("employmentChecks").withIndex("by_orgId_contactId", q =>
    q.eq("orgId", orgId).eq("contactId", r.id)).unique();
  if (employment && employment.phase !== "done") throw new MergeError("Waiting for an employer check");
  let left = (employment?.result?.kind === "moved" && employment.decision !== "dismissed") ||
    Object.entries(values).some(([k,v]) => gone(k,v));
  const filled = (origin: string) => fill.test(origin) || (!!row && (origin === "agent_run" || origin === "import"));
  let worked = !!employment?.decision || !!employment?.dismissed.length || r.sfId !== null || !!r.ownerId || !!edges.length || r.origins.some(o => !filled(o)) ||
    !filled(r.source.replace(/^ledger:/, "")) || await references(ctx, orgId, r.id) || await suppressed(ctx, orgId, r);
  if (row) {
    const stream = row.streamId;
    const ids = await ctx.db.query("canonExternalIds").withIndex("by_entityId", q => q.eq("entityId", stream)).take(51);
    const entries = await ctx.db.query("ledgerEntries").withIndex("by_streamId_version", q => q.eq("streamId", stream)).take(101);
    const facts = await ctx.db.query("facts").withIndex("by_entity_attribute_observedAt", q => q.eq("entityId", stream)).take(101);
    if (ids.length > 50 || facts.length > 100 || entries.length > 100 || entries.length !== row.version) throw new MergeError("Incomplete history");
    person.updatedAt = Math.max(r.updatedAt, ...entries.map(e => e.observedAt));
    const proposed = await ctx.db.query("proposalQueue").withIndex("by_orgId_streamId", q => q.eq("orgId", orgId).eq("streamId", stream)).first();
    const automatic = (kind: string, ref: string) =>
      (kind === "import" && /^(record:contact:|register:contact:|canon:stream$)/.test(ref)) ||
      kind === "enrichment" || kind === "canon_field" || (kind === "agent_run" && ref.startsWith("agent_run:research:"));
    const automation = await ctx.db.query("automationRuns").withIndex("by_orgId_streamId", q => q.eq("orgId", orgId).eq("streamId", stream)).first();
    worked ||= !!proposed || !!automation || ids.some(i => i.provider !== ID.recordContact && i.provider !== ID.email && !i.provider.startsWith("unique:contact.")) ||
      entries.some(e => (e.actor.kind !== "integration" && e.actor.kind !== "rule") || !!e.via ||
        (e.body.kind === "assert" && e.body.status === "proposed") || !automatic(e.source.kind, e.source.ref)) ||
      facts.some(f => f.actor.kind !== "integration" || f.status === "proposed" || !automatic(f.sourceKind, f.sourceRef));
    left ||= facts.some(f => gone(f.attribute, f.value));
    for (const [k,meta] of Object.entries(row.meta)) if (meta.factId && k !== "updatedAt" && k !== "createdAt") {
      left ||= gone(k, row.values[k]);
      if (k in values && !contained(k, values[k], row.values[k])) throw new MergeError("Register value changed");
      values[k] = row.values[k];
    }
  }
  const otherOwners = new Set<string>();
  for (const email of [r.email, ...r.additionalEmails ?? []]) if (email) {
    const owner = await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", q =>
      q.eq("orgId", orgId).eq("provider", ID.email).eq("externalId", normalizeEmail(email))).unique();
    if (owner && owner.entityId !== row?.streamId) otherOwners.add(owner.entityId);
  }
  const snapshot = { id: r.id, fullName: r.fullName, updatedAt: r.updatedAt, title: r.title ?? undefined, email: r.email ?? undefined,
    emailStatus: r.emailStatus ?? undefined, linkedinUrl: r.linkedinUrl ?? undefined };
  return { person, worked, left, otherOwners, party: row ? { recordId: r.id, streamId: row.streamId } : { recordId: r.id, snapshot } };
}

// Pending calls have opaque arguments. Keep the indexed read small enough to
// repeat inside the merge, where a new approval must still protect the copy.
async function pendingWork(ctx: QueryCtx, orgId: OrgId, ids: string[]) {
  const { check, linked } = personReferences(ids);
  // One plan can be 750 KB. Stop well before the 16 MB a transaction may read.
  let rows = 100, bytes = 4_000_000;
  async function inspect(pending: AsyncIterable<Doc<"pendingActions" | "patchPlans">>) {
    for await (const row of pending) {
      bytes -= getDocumentSize(row);
      if (--rows < 0 || bytes < 0) throw new MergeError("Too many pending changes to check");
      check(row);
    }
  }
  for (const status of ["pending", "approved"] as const) {
    await inspect(ctx.db.query("pendingActions").withIndex("by_orgId_status_expiresAt", q =>
      q.eq("orgId", orgId).eq("status", status).gt("expiresAt", Date.now())).order("desc"));
  }
  for (const status of ["draft", "pending_approval", "approved"] as const) {
    await inspect(ctx.db.query("patchPlans").withIndex("by_orgId_status", q =>
      q.eq("orgId", orgId).eq("status", status)));
  }
  return linked;
}

export async function inspectGroup(ctx: QueryCtx, orgId: OrgId, json: string) {
  const parsed = group.safeParse(JSON.parse(json));
  if (!parsed.success) return { reason: "Missing register data" };
  const { rows, size, linked, through } = parsed.data;
  for (const [shard, head] of Object.entries(await shardHeads(ctx, orgId))) {
    if (through[shard] !== head) return { reason: "Waiting for record projections" };
  }
  const employed = "custom." + ((await orgRecipe(ctx, orgId)).plays?.people.slugs.employed ?? "still_at_company");
  if (rows.length < 2) return { reason: "Incomplete group" };
  const pending = await pendingWork(ctx, orgId, rows.flatMap(r => r.stream ? [r.id, r.stream] : [r.id]));
  const worked = rows.filter(r => linked.includes(r.id) || pending.has(r.id) || (r.stream && (linked.includes(r.stream) || pending.has(r.stream))));
  const members = await Promise.all(rows.map(r => census(ctx, orgId, r, employed)));
  let dismissed = false;
  try {
    await checkDismissals(ctx, { orgId, object: "contact", survivor: members[0].party, losers: members.slice(1).map(m => m.party) });
  } catch (e) {
    if (!(e instanceof DismissedPair)) throw e;
    dismissed = true;
  }
  const decision = automaticMerge(members.map(m => m.person), {
    now: Date.now(), size, dismissed,
    worked: members.filter(m => m.worked || worked.some(r => r.id === m.person.id)).map(m => m.person.id),
    left: members.filter(m => m.left).map(m => m.person.id),
  });
  if ("reason" in decision) return decision;
  const party = (id: string) => members.find(m => m.person.id === id)!.party;
  const survivor = party(decision.survivorId);
  // Promotion resolves a register-only copy through its primary email. The
  // ordinary merge refuses two records that would become the same stream.
  const promoted = new Set<string>();
  for (const member of members) {
    for (const owner of member.otherOwners) if (!member.party.streamId || owner !== survivor.streamId) {
      return { reason: "An email has another owner" };
    }
    const email = member.party.snapshot?.email;
    if (email && promoted.has(normalizeEmail(email))) return { reason: "Shared primary email" };
    if (email) promoted.add(normalizeEmail(email));
  }
  const labels = [decision.survivorId, ...decision.loserIds].map(id => {
    const r = rows.find(row => row.id === id)!;
    const profile = linkedinKey(r.linkedinUrl, "contact");
    const created = new Date(r.born).toISOString().slice(0, 10);
    return [r.fullName, r.title, r.email, profile, created, r.source].flatMap(s => s ? [s.slice(0, 70)] : []).join(" · ");
  });
  const distinct = labels.map((label, i) => labels.indexOf(label) === labels.lastIndexOf(label) ? label : label + " · Copy " + (i + 1));
  return { ...decision, name: rows[0].fullName, labels: distinct, survivor, losers: decision.loserIds.map(party) };
}
