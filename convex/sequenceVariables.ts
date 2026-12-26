import { VERIFICATION_CONFLICT, verificationIdentityMatches } from "./objects";
import { agentClientOf, requireUser } from "./lib";
import { holdCredits } from "./credits";
import { CREDIT_RATES, MICRO } from "./lib/creditPacks";
import { validAddress } from "./lib/email/compose";
import { mayWriteField, requireRowAccess, fieldLevel } from "./lib/access";
import { verifyExistingEmail } from "./lib/providers/emailFind";
import { requireWritableAgent } from "./agentIdentityData";
import { ConvexError, v } from "convex/values";
import { action, internalMutation, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { moduleScope } from "./lib/modules/scope";
import { currentContact } from "./dealCommittee";
import { callerClient, requireCaller, handedOverFor, lookupPreflight, registerReadOf, clientFor } from "./records";
import type { Id } from "./_generated/dataModel";
import { namesReview } from "../modules/kernel/reviews.ts";
import { renderVariables, variableFields, type VariableTemplate } from "./lib/sequences/variables";
import { answerSubject } from "./lib/email/replies";
import { IDS_PER_READ, inBatches } from "./contactHistory";
import { identifiersOf } from "./lib/contactRules";
import { arm, notToBeContacted, type Variant } from "../modules/kernel/sequences.ts";
import { SEQUENCES_MODULE, signVariableReview, type SequenceVariablePlan, type SequencePreflight } from "./lib/sequences/preflight";

export const plan = internalQuery({
  args: { module: v.string(), key: v.string() },
  handler: async (ctx, a): Promise<SequenceVariablePlan> => {
    const scope = await moduleScope(ctx, a.module);
    if (!scope) throw new ConvexError("Sequence unavailable.");
    if (!namesReview(scope.manifest, "sequence.variables.v1")) throw new ConvexError(`${scope.manifest.title} has no sequence to review.`);
    return scope.sequenceVariables(a.key);
  },
});
const check = { contactId: v.string(), fullName: v.string(), address: v.string(), emailStatus: v.string(), companyId: v.string(), companyName: v.string(), companyDomain: v.string(), companyOwnerId: v.optional(v.string()) };
export const saveChecks = internalMutation({
  args: { orgId: v.id("organizations"), sequenceKey: v.string(), checks: v.array(v.object(check)) },
  /** The contacts whose address the email checker has no verdict for yet, and when it can be asked again. */
  handler: async (ctx, a): Promise<Record<string, number>> => {
    const waiting: Record<string, number> = {};
    for (const check of a.checks) {
      const previous = await ctx.db.query("sequenceRecipientChecks").withIndex("by_orgId_and_sequenceKey_and_contactId", (q) => q.eq("orgId", a.orgId).eq("sequenceKey", a.sequenceKey).eq("contactId", check.contactId)).unique();
      const retryAt = check.emailStatus === "not_checked" && previous?.address === check.address && (previous.retryAt ?? 0) > Date.now() ? previous.retryAt : undefined;
      if (retryAt) waiting[check.contactId] = retryAt;
      const value = { ...check, orgId: a.orgId, sequenceKey: a.sequenceKey, checkedAt: Date.now(), ...(retryAt ? { retryAt } : {}) };
      if (previous) await ctx.db.replace(previous._id, value); else await ctx.db.insert("sequenceRecipientChecks", value);
    }
    return waiting;
  },
});
export const review = action({
  args: { module: v.string(), key: v.string() },
  handler: async (ctx, a): Promise<SequencePreflight> => {
    await requireWritableAgent(ctx);
    const caller = await requireCaller(ctx, { read: true });
    const plan: SequenceVariablePlan = await ctx.runQuery(internal.sequenceVariables.plan, a);
    if (plan.orgId !== caller.orgId || plan.userId !== caller.userId) throw new ConvexError("Sequence reader changed.");
    const client = callerClient(ctx, caller), fields = [...new Set(plan.templates.flatMap(variableFields))];
    const unchecked = new Map<string, string>();
    const canVerify = plan.address !== "none" && plan.moduleId === SEQUENCES_MODULE && mayWriteField(caller.access, "contact", "emailStatus") && fieldLevel(caller.access, "contact", "email") !== "hidden";
    const notChecked = (c: { emailStatus?: string }) => c.emailStatus == null || c.emailStatus === "not_checked";
    // A check just saved is on the contact's stream before the register row shows it, so an unchecked row is read as the stream has it.
    const readRecipient = async (id: string) => {
      const contact = await client.getContact(caller.orgId, id);
      if (!contact || !canVerify || !contact.email || !notChecked(contact)) return contact;
      const now = await ctx.runQuery(internal.objects.registerRowNow, { object: "contact", id, stream: contact.stream ?? null, version: contact.stream ? contact.ledgerVersion ?? 0 : 0 });
      if (now && "hidden" in now) return null;
      const { email, emailStatus } = now?.values ?? {};
      return typeof emailStatus === "string" && typeof email === "string" && email.trim() === contact.email.trim() ? { ...contact, emailStatus } : contact;
    };
    const samples: SequencePreflight["samples"] = [], failures: SequencePreflight["failures"] = [], checks = [];
    const read = new Map<string, NonNullable<Awaited<ReturnType<typeof readRecipient>>>>();
    for (const { contactId } of plan.recipients) { const contact = await readRecipient(contactId); if (contact) read.set(contactId, contact); }
    // Under what the caller may see of them, as everywhere a module's people are judged, and under who they are.
    const barred = new Set<string>();
    for (const batch of inBatches([...read.values()], IDS_PER_READ)) {
      const held = await ctx.runQuery(internal.suppressions.checkIdentifiers, { orgId: caller.orgId as Id<"organizations">, purpose: "automated_outreach", identifiers: batch.map((c) => ({ contactId: c.id, ...identifiersOf(c as unknown as Record<string, unknown>) })) });
      batch.forEach((c, i) => { if (notToBeContacted(held[i], plan.channels)) barred.add(c.id); });
    }
    for (const recipient of plan.recipients) {
      const contact = read.get(recipient.contactId);
      if (!contact) { failures.push({ ...recipient, problems: ["Required Canon recipient fields are unavailable or not visible."] }); continue; }
      if (canVerify && contact.email && validAddress(contact.email.trim()) && notChecked(contact)) unchecked.set(contact.id, contact.email);
      const company = fields.some((f) => f.startsWith("company.")) || fields.includes("to.firstName") && !contact.fullName?.trim() ? await client.get(caller.orgId, contact.accountId) : null;
      const values = { "to.name": contact.fullName, "to.firstName": contact.fullName?.trim().split(/\s+/)[0] ?? "", "to.email": contact.email ?? "", "company.name": company?.account.name ?? "", "company.domain": company?.account.domain ?? "" };
      const messages = plan.templates.flatMap((t) => (plan.senders.length ? plan.senders : [{ name: "", address: "" }]).map((s) => ({ step: t.step, variant: t.variant,
        ...renderVariables(t, { ...values, "sender.name": s.name, "sender.address": s.address }, contact.emailStatus, plan.address) })));
      const problems = [...new Set(messages.flatMap((m) => m.problems))];
      if (!plan.templates.length) problems.push(...renderVariables({ subject: "", body: "" }, values, contact.emailStatus, plan.address).problems);
      if (barred.has(contact.id)) problems.push("They're on your workspace's do-not-contact list.");
      if (samples.length < 5) samples.push({ key: recipient.key, name: recipient.name, messages });
      if (problems.length) failures.push({ key: recipient.key, version: recipient.version, name: recipient.name, problems });
      checks.push({ contactId: contact.id, fullName: contact.fullName ?? "", address: (contact.email ?? "").trim().toLowerCase(), emailStatus: contact.emailStatus ?? "not_checked", companyId: contact.accountId, companyName: company?.account.name ?? "", companyDomain: company?.account.domain ?? "", ...(company?.account.ownerId ? { companyOwnerId: company.account.ownerId } : {}) });
    }
    let waiting: SequencePreflight["waiting"] = null;
    if (plan.moduleId === SEQUENCES_MODULE) {
      const retries: Record<string, number> = await ctx.runMutation(internal.sequenceVariables.saveChecks, { orgId: caller.orgId as Id<"organizations">, sequenceKey: plan.sequenceKey, checks });
      const held = Object.entries(retries).filter(([id]) => unchecked.delete(id)).map(([, at]) => at);
      if (held.length) waiting = { recipients: held.length, retryAt: Math.max(...held) };
    }
    return { waiting, unchecked: Array.from(unchecked, ([contactId, email]) => ({ contactId, email })), recipients: plan.recipients.length, samples, failures, ready: !failures.length, token: failures.length ? null : await signVariableReview(plan) };
  },
});

/** One open email task, as `sequence.variables.v1` modules keep them, with the draft its step gives this person. */
export const taskDraft = internalQuery({
  args: { module: v.string(), task: v.string() },
  handler: async (ctx, a): Promise<TaskDraft | null> => {
    const user = await requireUser(ctx);
    const scope = await moduleScope(ctx, a.module);
    if (!scope || !namesReview(scope.manifest, "sequence.variables.v1")) return null;
    const task = await scope.peek("tasks", a.task);
    if (task?.data.kind !== "manual_email") return null;
    const stored = String(task.data.contact), contactId = await currentContact(ctx, scope.orgId, stored) ?? stored, back = `/dashboard/m/${encodeURIComponent(scope.slug)}/tasks`;
    const own = task.data.rep === user._id;
    if (task.data.state !== "open") return { contactId, back, own, open: false, thread: false, first: "", template: { subject: "", body: "" } };
    const steps = await scope.view("steps.forSequence", { sequence: String(task.data.sequence) });
    const ordered = (Array.isArray(steps) ? steps : []).map((s) => s.data).sort((x, y) => Number(x.position) - Number(y.position));
    const draftOf = (i: number): VariableTemplate => {
      const live = Array.isArray(ordered[i]?.variants) ? arm(stored, i, ordered[i].variants as Variant[]) : null;
      return { subject: live?.subject ?? "", body: live?.body ?? "" };
    };
    const at = Number(task.data.stepIndex), firstEmail = ordered.findIndex((s) => s.kind === "manual_email");
    return { contactId, back, own, open: true, thread: ordered[at]?.thread === true && firstEmail < at, first: draftOf(firstEmail).subject, template: draftOf(at) };
  },
});
type TaskDraft = { contactId: string; back: string; /** The caller's own task: only their email completes it. */ own: boolean; open: boolean; /** It answers the sequence's first email, whose subject is `first`. */ thread: boolean; first: string; template: VariableTemplate };

/**
 * The email a task asks its rep for, filled in for that person as the caller may read them, to start the message box
 * with (compose-email.tsx). Null when the task isn't theirs to see. What can't be filled stays in its braces.
 */
export const draft = action({
  args: { module: v.string(), task: v.string() },
  handler: async (ctx, a): Promise<{ contactId: string; back: string; own: boolean; open: boolean; thread: boolean; subject: string; body: string } | null> => {
    const caller = await requireCaller(ctx, { read: true });
    const plan: TaskDraft | null = await ctx.runQuery(internal.sequenceVariables.taskDraft, a);
    if (!plan) return null;
    const { template, first, ...task } = plan;
    // Before anything is handed over: the person may be a merge survivor the caller can't see.
    const client = callerClient(ctx, caller), contact = await client.getContact(caller.orgId, plan.contactId);
    if (!contact) return null;
    if (!plan.open) return { ...task, subject: "", body: "" };
    const company = contact.accountId ? await client.get(caller.orgId, contact.accountId) : null;
    const me: { name: string; address: string } = await ctx.runQuery(internal.sequenceVariables.writer, {});
    const { subject, body } = renderVariables({ subject: plan.thread ? answerSubject(first) : template.subject || first, body: template.body }, {
      "to.name": contact.fullName, "to.firstName": contact.fullName?.trim().split(/\s+/)[0] ?? "", "to.email": contact.email ?? "",
      "company.name": company?.account.name ?? "", "company.domain": company?.account.domain ?? "", "sender.name": me.name, "sender.address": me.address,
    }, contact.emailStatus, "none");
    return { ...task, subject, body };
  },
});
/** The caller, as the sender of an email they write by hand. */
export const writer = internalQuery({
  args: {},
  handler: async (ctx): Promise<{ name: string; address: string }> => {
    const user = await requireUser(ctx);
    const box = (await ctx.db.query("emailAccounts").withIndex("by_userId", (q) => q.eq("userId", user._id)).take(20)).find((r) => r.orgId === user.orgId && r.status === "ok");
    return { name: box?.displayName?.trim() || user.name || "", address: box?.address ?? "" };
  },
});

/** How long after a check without a verdict Canon asks again: each ask is billed to Canon, and the checker needs minutes. */
const RECHECK_AFTER_MS = 10 * 60_000;
const checkedAddress = (email: string) => email.trim().toLowerCase();

/** The email checker has no verdict yet: keep the address from being sent to it again until RECHECK_AFTER_MS has passed. */
export const pauseVerification = internalMutation({
  args: { orgId: v.id("organizations"), sequenceKey: v.string(), contactId: v.string(), email: v.string() },
  handler: async (ctx, a) => {
    const check = await ctx.db.query("sequenceRecipientChecks").withIndex("by_orgId_and_sequenceKey_and_contactId", q => q.eq("orgId", a.orgId).eq("sequenceKey", a.sequenceKey).eq("contactId", a.contactId)).unique();
    if (check?.address === checkedAddress(a.email)) await ctx.db.patch(check._id, { retryAt: Date.now() + RECHECK_AFTER_MS });
  },
});

type Reservation = { ref: string } | { skip: "changed" | "busy" | "pending" };
// The latest attempt is the lock. A released hold cannot be reused, even on a retry.
export const reserveVerification = internalMutation({
  args: { orgId: v.id("organizations"), sequenceKey: v.string(), contactId: v.string(), email: v.string() },
  handler: async (ctx, { orgId, sequenceKey, contactId, email }): Promise<Reservation> => {
    if (!await verificationIdentityMatches(ctx, orgId, contactId, email)) return { skip: "changed" };
    const prefix = `verify-hold:${orgId}:${encodeURIComponent(contactId)}:`;
    const last = await ctx.db.query("creditLedger").withIndex("by_ref", q => q.gte("ref", prefix).lt("ref", prefix + ";")).order("desc").first();
    if (last?.pending) return { skip: "busy" };
    // A review read this address first, so there is a row to hold the pause. Another sequence may have asked about it too.
    const checks = await ctx.db.query("sequenceRecipientChecks").withIndex("by_orgId_contactId", q => q.eq("orgId", orgId).eq("contactId", contactId)).order("desc").take(100);
    const asked = checks.filter(c => c.address === checkedAddress(email));
    const own = asked.find(c => c.sequenceKey === sequenceKey);
    if (!own) return { skip: "changed" };
    const retryAt = Math.max(...asked.map(c => c.retryAt ?? 0));
    if (retryAt > Date.now()) {
      if (own.retryAt !== retryAt) await ctx.db.patch(own._id, { retryAt });
      return { skip: "pending" };
    }
    const attempt = Number(last?.ref?.slice(prefix.length) ?? 0) + 1;
    const ref = prefix + String(attempt).padStart(12, "0");
    const held = await holdCredits(ctx, { orgId, ref, amountMicro: CREDIT_RATES.emailVerification * MICRO, note: "Sequence email verification" });
    if (!held.ok) throw new ConvexError(held.reason === "workspace_cap" ? "Monthly credit cap reached." : "Not enough credits to verify another email.");
    return { ref };
  },
});

/**
 * One recipient's check. `changed`, `busy` (someone else is checking them) and `pending` (no verdict yet) concern this
 * recipient alone, cost nothing and let the caller go on to the next. What would stop every recipient throws: a credit
 * or lookup limit, the caller's role, the workspace's policy, the provider or the sequence itself.
 */
export type EmailCheckOutcome = "changed" | "busy" | "pending" | "valid" | "invalid" | "catch_all";
export const verifyEmail = action({
  args: { module: v.string(), key: v.string(), contactId: v.string(), email: v.string() },
  handler: async (ctx, { module, key, contactId, email }): Promise<EmailCheckOutcome> => {
    await requireWritableAgent(ctx);
    if (await agentClientOf(ctx)) throw new ConvexError("Verify email in launch review.");
    const caller = await requireCaller(ctx);
    const orgId = caller.orgId as Id<"organizations">;
    const client = callerClient(ctx, caller);
    if (!mayWriteField(caller.access, "contact", "emailStatus")) throw new ConvexError("Your role cannot save email checks.");
    /** The contact while they are still an unchecked recipient at this address, else null. */
    const read = async () => {
      const plan: SequenceVariablePlan = await ctx.runQuery(internal.sequenceVariables.plan, { module, key });
      if (plan.orgId !== orgId || plan.userId !== caller.userId || plan.moduleId !== SEQUENCES_MODULE || plan.address === "none") throw new ConvexError("Refresh the sequence review.");
      if (!plan.recipients.some(r => r.contactId === contactId)) return null;
      const person = await client.getContact(orgId, contactId);
      if (!person || person.id !== contactId || person.email !== email || !validAddress(email.trim()) ||
          (person.emailStatus != null && person.emailStatus !== "not_checked")) return null;
      requireRowAccess(caller.access, "contact", "edit", person);
      if (!await handedOverFor(client, "contact", ["emailStatus"])) throw new ConvexError("Update the record service before verifying emails.");
      return person;
    };
    const person = await read();
    if (!person) return "changed";
    const reserved: Reservation = await ctx.runMutation(internal.sequenceVariables.reserveVerification, { orgId, sequenceKey: key, contactId, email });
    if ("skip" in reserved) return reserved.skip;
    const holdRef = reserved.ref;
    try {
      let live;
      try { live = await lookupPreflight(ctx, person, ["email", "emailStatus"]); }
      catch (cause) {
        // Archived, merged or moved out of the caller's sight since the register row was read.
        if (cause instanceof ConvexError) return "changed";
        throw cause;
      }
      if (live.denied.includes("emailStatus")) throw new ConvexError("Workspace policy prevents checking this email.");
      const previous = person.emailStatus ?? null;
      // A stream no source gave an email: the imported address exists on the register row alone. One a source cleared is not such a stream.
      const fillEmail = live.version > 0 && !live.resolved.includes("email");
      // Saving a primary email also takes it out of the person's other emails.
      if (fillEmail && (live.denied.includes("email") || !["email", "additionalEmails"].every(f => mayWriteField(caller.access, "contact", f)))) return "changed";
      const expectedEmail = live.version && !fillEmail ? live.values.email : email;
      const expectedStatus = live.version ? live.values.emailStatus ?? null : previous;
      if (!expectedEmail || expectedEmail.trim() !== email.trim() || (expectedStatus !== null && expectedStatus !== "not_checked")) return "changed";
      const verdict = await verifyExistingEmail(ctx, orgId, email.trim());
      if (!verdict) {
        await ctx.runMutation(internal.sequenceVariables.pauseVerification, { orgId, sequenceKey: key, contactId, email });
        return "pending";
      }
      const latest = await read();
      if (!latest || (latest.emailStatus ?? null) !== previous) return "changed";
      // Only the full row can seed a new stream. The scoped reads above admit the contact.
      const full = await clientFor(ctx).getContact(orgId, contactId);
      if (full?.email !== email) return "changed";
      const row = registerReadOf("contact", full);
      try {
        await ctx.runMutation(internal.objects.saveVerifiedAddress, { orgId, contactId, holdRef, email: expectedEmail, previous: expectedStatus,
          expectedVersion: live.version, fillEmail, row, ...verdict });
      } catch (cause) {
        if (cause instanceof ConvexError && (cause.data as { code?: unknown } | null)?.code === VERIFICATION_CONFLICT) return "changed";
        throw cause;
      }
      return verdict.status;
    } finally {
      await ctx.runMutation(internal.credits.settle, { ref: holdRef, chargeMicro: 0 });
    }
  },
});
