import { z } from 'zod';
import { ConvexError } from 'convex/values';
import type { MutationCtx, QueryCtx } from '../../_generated/server';
import { requireUser, agentClientOf } from '../../lib';
import { accessFor, principalAccess, roleIn, roleBasesOf } from '../../permissions';
import { requireWritable, saveAsCaller, view, recordVisibleTo } from '../../objects';
import { installedModule, isEnabled, manifestOf } from './packages';
import { eraseDoc, systemScope } from './scope';
import { formProblems, normalizeSubmission, leadValuesFrom, withFieldKeys, type InboundForm } from '../../../modules/kernel/inboundForms.ts';
import { canSeeRecord, may, narrowsReads } from '../access';
import { baseRole } from '../roles';
import { internal } from '../../_generated/api';
import type { Doc, Id } from '../../_generated/dataModel';
import type { MatchCandidate, InboundMatch } from '../objects/inboundMatch.ts';
import { archivedContact, currentContact } from '../../dealCommittee';
import { managerIds, openEnquiry, settleEnquiry } from '../enquiries';
import { notifyMembers } from '../notifications';
import { linkAfterForm } from '../calendar/bookingLinks';
import { formsEnabled } from '../publicIntake';
const MODULE = '@canon/inbound';
const dead = () => new ConvexError('Form not found');
export async function publishForm(ctx: MutationCtx, args: { formKey: string }) {
  const user = await requireUser(ctx);
  if (await roleIn(ctx, user, user.orgId) !== 'admin') throw dead();
  const pkg = await installedModule(ctx, user.orgId, MODULE);
  if (!pkg || pkg.source.kind !== 'canon' || pkg.source.id !== 'inbound' || !(await isEnabled(ctx, user.orgId, MODULE))) throw dead();
  const scope = await systemScope(ctx, user.orgId, MODULE), form = await scope?.peek('forms', args.formKey);
  if (!form || form.data.status !== 'draft') throw new ConvexError('Only a draft form can be published.');
  const problems = [...new Set(formProblems(withFieldKeys(form.data)))];
  if (problems.length) throw new ConvexError(`Before publishing: ${problems.join('. ')}.`);
  await requireWritable(ctx, user, await accessFor(ctx, user), 'lead', 'create');
  const existing = await ctx.db.query('moduleFormLinks').withIndex('by_orgId_moduleId_formKey', q => q.eq('orgId', user.orgId).eq('moduleId', MODULE).eq('formKey', args.formKey)).unique();
  if (existing) throw new ConvexError('This form has already been published.');
  const publicId = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  await ctx.db.insert('moduleFormLinks', { orgId: user.orgId, moduleId: MODULE, formKey: args.formKey, publicId, createdBy: user._id, createdAt: Date.now() });
  return { publicId };
}
function supportsIntake(pkg: Parameters<typeof manifestOf>[0]): boolean {
  const m = manifestOf(pkg);
  const accepts = (name: string, fields: readonly string[]) => fields.every(field => m.ops[name]?.fields?.includes(field));
  return m.collections.submissions?.owner === 'assignee'
    && accepts('submissions.receive', ['assignee', 'candidates', 'accountOwner'])
    && accepts('submissions.resolve', ['outcome', 'leadId', 'personId', 'companyId', 'assignee', 'resolvedBy', 'resolvedAt']);
}
export async function resolveForm(ctx: QueryCtx | MutationCtx, publicId: string) {
  if (!formsEnabled() || !/^[A-Za-z0-9_-]{22}$/.test(publicId)) return null;
  const link = await ctx.db.query('moduleFormLinks').withIndex('by_publicId', q => q.eq('publicId', publicId)).unique();
  if (!link || link.moduleId !== MODULE) return null;
  const pkg = await installedModule(ctx, link.orgId, MODULE);
  if (!pkg || pkg.source.kind !== 'canon' || pkg.source.id !== 'inbound' || pkg.pending || !supportsIntake(pkg) || !(await isEnabled(ctx, link.orgId, MODULE))) return null;
  const scope = await systemScope(ctx, link.orgId, MODULE), form = await scope?.peek('forms', link.formKey);
  if (!scope || !form || form.data.status !== 'live' || form.data.publicId !== publicId || form.data.publishedBy !== link.createdBy || formProblems(withFieldKeys(form.data)).length) return null;
  const publisher = await ctx.db.get(link.createdBy);
  if (!publisher || await roleIn(ctx, publisher, link.orgId) !== 'admin') return null;
  const user = { ...publisher, orgId: link.orgId, role: 'admin' };
  const accesses = await principalAccess(ctx, link.orgId, [publisher._id]);
  if (!accesses) return null;
  try { await requireWritable(ctx as MutationCtx, user, accesses[0], 'lead', 'create'); } catch { return null; }
  return { link, scope, form, user, config: withFieldKeys(form.data) };
}
export async function formProjection(ctx: QueryCtx, publicId: string) {
  const found = await resolveForm(ctx, publicId);
  if (!found) return null;
  const { name, fields, hiddenParams } = found.config;
  return { name, fields, hiddenParams: hiddenParams ?? [] };
}
export type SubmitInput = { publicId: string; nonce: string; ipHash: string; userAgent: string; answers: Record<string, unknown>; params: Record<string, unknown> };
export async function admit(ctx: MutationCtx, args: SubmitInput) {
  const f = await resolveForm(ctx, args.publicId);
  if (!f) return { status: 404 as const };
  const normalized = normalizeSubmission(f.config, args.answers, args.params);
  const now = Date.now(), base = `form:${f.link.orgId}:${args.publicId}`;
  const replay = await ctx.db.query('moduleRateLimits').withIndex('by_key', q => q.eq('key', `${base}:nonce:${args.nonce}`)).unique();
  if (replay) return { status: 200 as const };
  for (const [key, ms, cap] of [[`${base}:ip:${args.ipHash}`,60000,10],[`${base}:hour`,3600000,600],[`${base}:day`,86400000,f.config.dailyCap ?? 500],[`form:${f.link.orgId}:day`,86400000,5000]] as const) {
    const row = await ctx.db.query('moduleRateLimits').withIndex('by_key', q => q.eq('key', key)).unique();
    const start = Math.floor(now / ms) * ms;
    if (row && row.windowStart === start && row.count >= cap) return { status: 429 as const };
  }
  for (const [key, ms] of [[`${base}:ip:${args.ipHash}`,60000],[`${base}:hour`,3600000],[`${base}:day`,86400000],[`form:${f.link.orgId}:day`,86400000]] as const) {
    const row = await ctx.db.query('moduleRateLimits').withIndex('by_key', q => q.eq('key', key)).unique(), start = Math.floor(now / ms) * ms;
    const next = { key, windowStart: start, count: row?.windowStart === start ? row.count + 1 : 1, expiresAt: start + ms };
    if (row) await ctx.db.patch(row._id, next); else await ctx.db.insert('moduleRateLimits', next);
  }
  return { status: 202 as const, orgId: f.link.orgId, version: f.form.version, email: normalized.values.email, companyName: normalized.values.company ?? '' };
}
const RECENT_MS = 10 * 60000;
/**
 * The row saying a submission with this email created a lead here in the last ten minutes. Matching reads the record
 * service before this transaction, so two submissions a moment apart both see no lead; this row is read and written in
 * the transaction, so only the first creates one. The key holds a digest, not the address.
 */
export async function recentLead(ctx: QueryCtx, orgId: string, email: string) {
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email))), b => b.toString(16).padStart(2, '0')).join('');
  const key = `form:${orgId}:email:${digest}`, now = Date.now();
  const row = await ctx.db.query('moduleRateLimits').withIndex('by_key', q => q.eq('key', key)).unique();
  const created = !!row && row.expiresAt > now;
  return { created, leadId: created ? row.leadId : undefined, mark: (writer: MutationCtx, leadId: string) => {
    const next = { key, count: 1, windowStart: now, expiresAt: now + RECENT_MS, leadId };
    return row ? writer.db.patch(row._id, next) : writer.db.insert('moduleRateLimits', next);
  } };
}
/** A lead that was converted is the person it became, so someone who wrote before lands on that person instead of in review. One archived or erased since is nobody: they start again as a new lead. */
export async function settledMatch(ctx: QueryCtx, orgId: Id<'organizations'>, match: InboundMatch | null): Promise<InboundMatch | null> {
  if (!match?.candidates.some(c => c.object === 'lead')) return match;
  const people = new Map<string, MatchCandidate>(), rest: MatchCandidate[] = [];
  let converted = false;
  for (const c of match.candidates) {
    const id = c.object === 'lead' ? ctx.db.normalizeId('canonEntities', c.id) : null;
    const became = id ? (await view(ctx, orgId, id, 4000, new Map()))?.values.convertedContactId : null;
    if (typeof became === 'string' && became) {
      converted = true;
      const person = await currentContact(ctx, orgId, became) ?? became;
      if (!people.has(person) && !(await archivedContact(ctx, orgId, person))) people.set(person, { object: 'person', id: person, reason: c.reason });
    } else if (c.object === 'person') people.set(c.id, c); else rest.push(c);
  }
  if (!converted) return match;
  const candidates = [...people.values(), ...rest];
  if (candidates.length > 1) return { by: 'ambiguous', candidates };
  const [person] = candidates;
  if (!person) return { by: 'none', candidates };
  return { by: 'email', personId: person.id, ...(person.ownerId ? { personOwner: person.ownerId } : {}), candidates };
}
/** Tell the people who run the workspace of an enquiry nobody owns, once each. The notice names nobody: Home says who, to whoever may see them. */
async function tellManagers(ctx: MutationCtx, orgId: Id<'organizations'>, formKey: string) {
  await notifyMembers(ctx, orgId, await boundedInboundRecipients(ctx, orgId, formKey, false, await managerIds(ctx, orgId)), {
    source: { kind: 'module', moduleId: MODULE }, subject: 'Someone filled in your website form', badge: 'Enquiry', message: 'Read what they wrote and answer them from Home.', link: '/dashboard/home',
  });
}
export async function commit(ctx: MutationCtx, args: SubmitInput, version: number, found: InboundMatch | null) {
  const f = await resolveForm(ctx, args.publicId);
  if (!f || f.form.version !== version) return { status: 404 };
  const base = `form:${f.link.orgId}:${args.publicId}:nonce:${args.nonce}`;
  if (await ctx.db.query('moduleRateLimits').withIndex('by_key', q => q.eq('key', base)).unique()) return { status: 200 };
  const n = normalizeSubmission(f.config, args.answers, args.params);
  await ctx.db.insert('moduleRateLimits', { key: base, count: 1, windowStart: Date.now(), expiresAt: Date.now() + 2 * 86400000 });
  const match = await settledMatch(ctx, f.link.orgId, found);
  let outcome = match?.by === 'ambiguous' ? 'needs_review' : 'received';
  let leadId = match && 'leadId' in match ? match.leadId : undefined;
  let assignee: string | undefined, duplicateOf: string | undefined;
  const personId = match && 'personId' in match ? match.personId : undefined;
  if (leadId || personId) assignee = await linkedAssignee(ctx, f.link.orgId, leadId, personId, match && 'personOwner' in match ? match.personOwner : undefined, match && 'accountOwner' in match ? match.accountOwner : undefined);
  if (!leadId && !personId && outcome !== 'needs_review') {
    const recent = await recentLead(ctx, f.link.orgId, n.values.email);
    if (recent.created) { outcome = 'duplicate'; duplicateOf = recent.leadId; }
    else {
      const owner = f.config.routeToAccountOwner && match && 'accountOwner' in match ? await leadOwner(ctx, f.link.orgId, match.accountOwner) : undefined;
      const saved = await saveAsCaller(ctx, f.user, 'lead', { op: 'create', values: { ...n.values, ...(owner ? { ownerId: owner } : {}) } }, { intake: { formKey: f.link.formKey } });
      if (saved.status === 'applied' || saved.status === 'unchanged') { leadId = saved.streamId; assignee = owner; await recent.mark(ctx, saved.streamId); }
      else outcome = 'failed';
    }
  }
  const receivedAt = Date.now();
  // A copy installed before 0.2.0 has no such field and would refuse the whole submission.
  const takesWho = f.scope.manifest.ops['submissions.receive'].fields?.includes('who');
  const submission = await f.scope.op('submissions.receive', { data: { formKey: f.link.formKey, answers: JSON.stringify(n.answers), ...(takesWho ? { who: [n.values.firstName, n.values.lastName === n.values.email ? '' : n.values.lastName].filter(Boolean).join(' ') || 'No name given' } : {}), utm: JSON.stringify(n.utm), hidden: JSON.stringify(n.hidden), outcome, ...(assignee ? { assignee } : {}), ...(match?.by === 'ambiguous' ? { candidates: match.candidates.slice(0,50).map(c => ({ object: c.object, id: c.id, reason: c.reason, ...(c.ownerId ? { ownerId: c.ownerId } : {}), url: `/dashboard/${c.object === 'company' ? 'accounts' : c.object === 'person' ? 'records/contact' : 'records/lead'}/${encodeURIComponent(c.id)}` })) } : {}), receivedAt, ipHash: args.ipHash, userAgent: args.userAgent.slice(0,400), ...(leadId ? { leadId } : {}), ...(personId ? { personId } : {}), ...(match && 'companyId' in match && match.companyId ? { companyId: match.companyId } : {}), ...(match && 'accountOwner' in match && match.accountOwner ? { accountOwner: match.accountOwner } : {}), ...(!match ? { matchUnavailable: true } : {}) } });
  if (!('key' in submission)) throw new Error('A submission is stored, never proposed');
  // The lead's owner sees a second message too, without a second notice.
  if (duplicateOf) assignee = await linkedAssignee(ctx, f.link.orgId, duplicateOf);
  const enquiry = await openEnquiry(ctx, { orgId: f.link.orgId, submission: submission.key, formKey: f.link.formKey, receivedAt, leadId: leadId ?? duplicateOf, contactId: personId, assignee });
  if (!assignee && (outcome === 'received' || outcome === 'failed')) await tellManagers(ctx, f.link.orgId, f.link.formKey);
  // On its own, so that no trouble with email can lose what they sent.
  await ctx.scheduler.runAfter(0, internal.enquiryEmail.tell, { id: enquiry });
  // The publisher's own link, whoever the submission went to: another name would say who is in Canon.
  const booking = await linkAfterForm(ctx, f.user);
  return { status: 200, message: f.config.message || 'Thank you. Your submission was received.', ...(f.config.redirect ? { redirect: f.config.redirect } : {}), ...(booking ? { booking } : {}) };
}

async function activePrincipal(ctx: QueryCtx, orgId: Id<'organizations'>, raw?: string) {
  if (!raw) return null;
  const id = ctx.db.normalizeId('users', raw), user = id ? await ctx.db.get(id) : null;
  const access = user?.isActive && !user.isHidden ? (await principalAccess(ctx, orgId, [raw]))?.[0] : null;
  return user && access ? { user: { ...user, orgId }, access } : null;
}
async function leadOwner(ctx: MutationCtx, orgId: Id<'organizations'>, raw?: string) {
  const principal = await activePrincipal(ctx, orgId, raw);
  if (!principal || !canSeeRecord(principal.access, 'lead', true, raw!) || !may(principal.access, 'lead', 'edit')) return undefined;
  try { await requireWritable(ctx, principal.user, principal.access, 'lead', 'edit', undefined, { ownerId: raw }); } catch { return undefined; }
  return raw;
}
async function linkedAssignee(ctx: MutationCtx, orgId: Id<'organizations'>, leadId?: string, personId?: string, personOwner?: string | null, accountOwner?: string) {
  if (leadId) {
    const id = ctx.db.normalizeId('canonEntities', leadId);
    const row = id ? await view(ctx, orgId, id, 4000, new Map()) : null;
    if (!row || row.object !== 'lead') return undefined;
    const raw = typeof row.values.ownerId === 'string' ? row.values.ownerId : accountOwner;
    const principal = await activePrincipal(ctx, orgId, raw);
    return principal && await recordVisibleTo(ctx, principal.access, orgId, id!) ? raw : undefined;
  }
  if (!personId) return undefined;
  const raw = personOwner || accountOwner, principal = await activePrincipal(ctx, orgId, raw);
  if (!principal || personOwner === undefined && narrowsReads(principal.access)) return undefined;
  return canSeeRecord(principal.access, 'contact', true, personOwner ?? null) ? raw : undefined;
}
export const resolveSubmissionInput = z.strictObject({ key: z.string().min(1).max(200), expect: z.number().int().positive(), action: z.enum(['link', 'create', 'dismiss']), candidateId: z.string().min(1).max(200).optional() });
export type ResolutionOwners = {
  candidate: { id: string; found: boolean; ownerId: string | null };
  company?: { id: string; found: boolean; ownerId: string | null };
};
export async function admitResolution(ctx: QueryCtx, args: z.infer<typeof resolveSubmissionInput>) {
  const user = await requireUser(ctx), role = await roleIn(ctx, user, user.orgId);
  if (await agentClientOf(ctx) || !role || !['admin','manager'].includes(baseRole(role, await roleBasesOf(ctx, user.orgId)))) throw new ConvexError('Only an admin or manager may resolve submissions.');
  const pkg = await installedModule(ctx, user.orgId, MODULE);
  if (!pkg || pkg.source.kind !== 'canon' || pkg.source.id !== 'inbound' || pkg.pending || !(await isEnabled(ctx, user.orgId, MODULE))) throw dead();
  if (!supportsIntake(pkg)) throw new ConvexError('Update Inbound on the Recipes page before resolving submissions.');
  const scope = await systemScope(ctx, user.orgId, MODULE), submission = await scope?.peek('submissions', args.key);
  if (!submission) throw new ConvexError('Submission not found');
  if (submission.version !== args.expect || submission.data.outcome !== 'needs_review') throw new ConvexError('Already resolved');
  const access = (await principalAccess(ctx, user.orgId, [user._id]))?.[0];
  if (!access) throw dead();
  const candidates = (submission.data.candidates ?? []) as MatchCandidate[];
  const candidate = args.candidateId ? candidates.slice(0,50).find(c => c.id === args.candidateId) : undefined;
  if (args.candidateId && !candidate || args.action === 'link' && (!candidate || candidate.object === 'company') || args.action === 'create' && candidate && candidate.object !== 'company') throw new ConvexError('Choose a stored candidate for this action.');
  return { user, role, scope, submission, access, candidate };
}
export async function resolveSubmission(ctx: MutationCtx, args: z.infer<typeof resolveSubmissionInput>, owners?: ResolutionOwners) {
  const { user, role, scope, submission, access, candidate } = await admitResolution(ctx, args);
  if (owners && owners.candidate.id !== args.candidateId) throw new ConvexError('Unexpected Canon preparation.');
  let candidateOwner: string | null | undefined;
  let accountOwner = typeof submission.data.accountOwner === 'string' ? submission.data.accountOwner : undefined;
  if (candidate && args.action !== 'dismiss') {
    if (candidate.object === 'lead') {
      const id = ctx.db.normalizeId('canonEntities', candidate.id);
      const lead = id ? await view(ctx, user.orgId, id, 4000, new Map()) : null;
      if (!lead || lead.object !== 'lead' || lead.lifecycle.status !== 'active' || lead.values.convertedAt != null) throw new ConvexError('That lead is no longer available. Choose another candidate or create a lead.');
      if (!id || !await recordVisibleTo(ctx, access, user.orgId, id)) throw new ConvexError('Your role cannot resolve to that record.');
    } else {
      if (!owners) throw new ConvexError('Submission resolution needs private Canon preparation.');
      if (!owners.candidate.found) throw new ConvexError('That record no longer exists. Choose another candidate.');
      candidateOwner = owners.candidate.ownerId;
      if (!canSeeRecord(access, candidate.object === 'person' ? 'contact' : 'account', true, candidateOwner)) throw new ConvexError('Your role cannot resolve to that record.');
      if (candidate.object === 'person' && typeof submission.data.companyId === 'string') {
        if (owners.company?.id !== submission.data.companyId) throw new ConvexError('Unexpected Canon preparation.');
        accountOwner = owners.company.found ? owners.company.ownerId ?? undefined : undefined;
      }
    }
  }
  const data: Record<string,unknown> = { outcome: 'dismissed', resolvedBy: user._id, resolvedAt: Date.now() };
  if (args.action === 'link') {
    const c = candidate!;
    data.outcome = 'linked'; data[c.object === 'lead' ? 'leadId' : 'personId'] = c.id;
    const assignee = await linkedAssignee(ctx, user.orgId, c.object === 'lead' ? c.id : undefined, c.object === 'person' ? c.id : undefined, candidateOwner, accountOwner);
    if (assignee) data.assignee = assignee;
  } else if (args.action === 'create') {
    await requireWritable(ctx, user, access, 'lead', 'create');
    const form = await scope!.peek('forms', String(submission.data.formKey));
    if (!form || !['live','archived'].includes(String(form.data.status)) || formProblems(withFieldKeys(form.data)).length) throw new ConvexError('The published form mapping is unavailable.');
    const config = withFieldKeys(form.data);
    const owner = config.routeToAccountOwner ? await leadOwner(ctx, user.orgId, candidateOwner ?? undefined) : undefined;
    const values = leadValuesFrom(config, JSON.parse(String(submission.data.answers)));
    const assignedValues = { ...values, ...(owner ? { ownerId: owner } : {}) };
    await requireWritable(ctx, user, access, 'lead', 'create', undefined, assignedValues);
    const saved = await saveAsCaller(ctx, { ...user, role }, 'lead', { op: 'create', values: assignedValues }, { intake: { formKey: String(submission.data.formKey) } });
    if (saved.status !== 'applied' && saved.status !== 'unchanged') throw new ConvexError('Lead could not be created.');
    data.outcome = 'received'; data.leadId = saved.streamId;
    if (candidate) data.companyId = candidate.id;
    if (owner) data.assignee = owner;
  }
  const resolved = await scope!.op('submissions.resolve', { key: args.key, expect: args.expect, data });
  await settleEnquiry(ctx, user, args.key, data as { leadId?: string; personId?: string; assignee?: string });
  return resolved;
}

/** Anonymous intake can otherwise create an unbounded stream of notices to a workspace member. */
export async function boundedInboundRecipients(ctx: MutationCtx, orgId: Id<'organizations'>, formKey: string, review: boolean, recipients: readonly string[]) {
  const allowed: string[] = [], now = Date.now(), hour = 3600000, windowStart = Math.floor(now / hour) * hour;
  for (const recipient of recipients) {
    const key = review ? `form:${orgId}:notice:review:${formKey}:${recipient}` : `form:${orgId}:notice:assignee:${recipient}`;
    const row = await ctx.db.query('moduleRateLimits').withIndex('by_key', q => q.eq('key',key)).unique();
    const count = row?.windowStart === windowStart ? row.count : 0;
    if (count >= (review ? 1 : 10)) continue;
    const next = { key, windowStart, count: count + 1, expiresAt: windowStart + hour };
    if (row) await ctx.db.patch(row._id,next); else await ctx.db.insert('moduleRateLimits',next);
    allowed.push(recipient);
  }
  return allowed;
}

/** What one submission says, read as Canon: whoever shows it checks first that the viewer may see it (convex/enquiries.ts). */
export async function submissionReader(ctx: QueryCtx, orgId: Id<'organizations'>) {
  const pkg = await installedModule(ctx, orgId, MODULE);
  const scope = pkg?.source.kind === 'canon' && pkg.source.id === 'inbound' ? await systemScope(ctx, orgId, MODULE) : null;
  if (!scope) return null;
  const forms = new Map<string, Promise<InboundForm | null>>();
  const formOf = (key: string) => {
    if (!forms.has(key)) forms.set(key, scope.peek('forms', key).then(form => (form ? withFieldKeys(form.data) : null)));
    return forms.get(key)!;
  };
  return async (key: string) => {
    const row = await scope.peek('submissions', key);
    if (!row) return null;
    const form = await formOf(String(row.data.formKey));
    const said = JSON.parse(String(row.data.answers)) as Record<string, string>;
    const fields = form?.fields ?? Object.keys(said).map((k): InboundForm['fields'][number] => ({ key: k, label: k, kind: 'text' }));
    const answers = fields.flatMap(({ key: k, label, mapsTo, kind }) => said[k] ? [{ label, value: kind === 'checkbox' ? 'Yes' : said[k], mapsTo: mapsTo ?? null }] : []);
    return {
      form: form?.name ?? 'Website form', answers, person: form ? leadValuesFrom(form, said) : null,
      landed: { leadId: row.data.leadId as string | undefined, contactId: row.data.personId as string | undefined, assignee: row.data.assignee as string | undefined, receivedAt: Number(row.data.receivedAt) },
      review: row.data.outcome === 'needs_review' ? { key, version: row.version, candidates: (row.data.candidates ?? []) as MatchCandidate[] } : null,
    };
  };
}

/** Whether a workspace's website forms can take an answer here, and how far it has got with them. */
export async function formsSetup(ctx: QueryCtx, orgId: Id<'organizations'>) {
  const pkg = await installedModule(ctx, orgId, MODULE);
  return {
    moduleId: MODULE,
    module: !pkg ? 'none' as const : await isEnabled(ctx, orgId, MODULE) ? 'on' as const : 'off' as const,
    published: !!await ctx.db.query('moduleFormLinks').withIndex('by_orgId_moduleId_formKey', q => q.eq('orgId', orgId).eq('moduleId', MODULE)).first(),
  };
}
/** Delete what a person wrote, when the person is erased: from any installed copy, one that is off too. */
export async function forgetSubmission(ctx: MutationCtx, row: Doc<'enquiries'>) {
  const scope = await systemScope(ctx, row.orgId, MODULE, true);
  if (scope) await eraseDoc(ctx, scope, 'submissions', row.submission);
  if (await ctx.db.get(row._id)) await ctx.db.delete(row._id);
}
