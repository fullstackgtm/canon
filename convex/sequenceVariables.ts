import { verificationIdentityMatches } from "./objects";
import { agentClientOf } from "./lib";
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
import { callerClient, requireCaller, handedOverFor, lookupPreflight, registerRowOf, clientFor, waitForProjector } from "./records";
import type { Id } from "./_generated/dataModel";
import { namesReview } from "../modules/kernel/reviews.ts";
import { renderVariables, variableFields } from "./lib/sequences/variables";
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
  handler: async (ctx, a) => {
    for (const check of a.checks) {
      const previous = await ctx.db.query("sequenceRecipientChecks").withIndex("by_orgId_and_sequenceKey_and_contactId", (q) => q.eq("orgId", a.orgId).eq("sequenceKey", a.sequenceKey).eq("contactId", check.contactId)).unique();
      const value = { ...check, orgId: a.orgId, sequenceKey: a.sequenceKey, checkedAt: Date.now() };
      if (previous) await ctx.db.replace(previous._id, value); else await ctx.db.insert("sequenceRecipientChecks", value);
    }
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
    const canVerify = plan.usesEmail && plan.moduleId === SEQUENCES_MODULE && mayWriteField(caller.access, "contact", "emailStatus") && fieldLevel(caller.access, "contact", "email") !== "hidden";
    const samples: SequencePreflight["samples"] = [], failures: SequencePreflight["failures"] = [], checks = [];
    for (const recipient of plan.recipients) {
      const contact = await client.getContact(caller.orgId, recipient.contactId);
      if (!contact) { failures.push({ ...recipient, problems: ["Required Canon recipient fields are unavailable or not visible."] }); continue; }
      if (canVerify && contact.email && validAddress(contact.email.trim()) && (contact.emailStatus == null || contact.emailStatus === "not_checked")) unchecked.set(contact.id, contact.email);
      const company = fields.some((f) => f.startsWith("company.")) || fields.includes("to.firstName") && !contact.fullName?.trim() ? await client.get(caller.orgId, contact.accountId) : null;
      const values = { "to.name": contact.fullName, "to.firstName": contact.fullName?.trim().split(/\s+/)[0] ?? "", "to.email": contact.email ?? "", "company.name": company?.account.name ?? "", "company.domain": company?.account.domain ?? "" };
      const messages = plan.templates.flatMap((t) => (plan.senders.length ? plan.senders : [{ name: "", address: "" }]).map((s) => ({ step: t.step, variant: t.variant,
        ...renderVariables(t, { ...values, "sender.name": s.name, "sender.address": s.address }, contact.emailStatus, plan.usesEmail) })));
      const problems = [...new Set(messages.flatMap((m) => m.problems))];
      if (plan.usesEmail && !plan.templates.length) problems.push(...renderVariables({ subject: "", body: "" }, values, contact.emailStatus).problems);
      if (samples.length < 5) samples.push({ key: recipient.key, name: recipient.name, messages });
      if (problems.length) failures.push({ key: recipient.key, version: recipient.version, name: recipient.name, problems });
      checks.push({ contactId: contact.id, fullName: contact.fullName ?? "", address: (contact.email ?? "").trim().toLowerCase(), emailStatus: contact.emailStatus ?? "not_checked", companyId: contact.accountId, companyName: company?.account.name ?? "", companyDomain: company?.account.domain ?? "", ...(company?.account.ownerId ? { companyOwnerId: company.account.ownerId } : {}) });
    }
    if (plan.moduleId === SEQUENCES_MODULE) await ctx.runMutation(internal.sequenceVariables.saveChecks, { orgId: caller.orgId as Id<"organizations">, sequenceKey: plan.sequenceKey, checks });
    return { unchecked: Array.from(unchecked, ([contactId, email]) => ({ contactId, email })), recipients: plan.recipients.length, samples, failures, ready: !failures.length, token: failures.length ? null : await signVariableReview(plan) };
  },
});

// The latest attempt is the lock. A released hold cannot be reused, even on a retry.
export const reserveVerification = internalMutation({
  args: { orgId: v.id("organizations"), contactId: v.string(), email: v.string() },
  handler: async (ctx, { orgId, contactId, email }): Promise<string | null> => {
    if (!await verificationIdentityMatches(ctx, orgId, contactId, email)) return null;
    const prefix = `verify-hold:${orgId}:${encodeURIComponent(contactId)}:`;
    const last = await ctx.db.query("creditLedger").withIndex("by_ref", q => q.gte("ref", prefix).lt("ref", prefix + ";")).order("desc").first();
    if (last?.pending) throw new ConvexError("Someone is already checking this contact. Refresh the review shortly.");
    const attempt = Number(last?.ref?.slice(prefix.length) ?? 0) + 1;
    const ref = prefix + String(attempt).padStart(12, "0");
    const held = await holdCredits(ctx, { orgId, ref, amountMicro: CREDIT_RATES.emailVerification * MICRO, note: "Sequence email verification" });
    if (!held.ok) throw new ConvexError(held.reason === "workspace_cap" ? "Monthly credit cap reached." : "Not enough credits to verify another email.");
    return ref;
  },
});

export const verifyEmail = action({
  args: { module: v.string(), key: v.string(), contactId: v.string(), email: v.string() },
  handler: async (ctx, { module, key, contactId, email }): Promise<string> => {
    await requireWritableAgent(ctx);
    if (await agentClientOf(ctx)) throw new ConvexError("Verify email in launch review.");
    const caller = await requireCaller(ctx);
    const orgId = caller.orgId as Id<"organizations">;
    const client = callerClient(ctx, caller);
    const read = async () => {
      const plan: SequenceVariablePlan = await ctx.runQuery(internal.sequenceVariables.plan, { module, key });
      if (plan.orgId !== orgId || plan.userId !== caller.userId || plan.moduleId !== SEQUENCES_MODULE || !plan.usesEmail ||
          !plan.recipients.some(r => r.contactId === contactId)) throw new ConvexError("Refresh the sequence review.");
      const person = await client.getContact(orgId, contactId);
      if (!person || person.id !== contactId || person.email !== email || !validAddress(email.trim()) || !mayWriteField(caller.access, "contact", "emailStatus") ||
          (person.emailStatus != null && person.emailStatus !== "not_checked")) throw new ConvexError("Contact changed or unavailable. Refresh the review.");
      requireRowAccess(caller.access, "contact", "edit", person);
      if (!await handedOverFor(client, "contact", ["emailStatus"])) throw new ConvexError("Update the record service before verifying emails.");
      return person;
    };
    const person = await read();
    const holdRef: string | null = await ctx.runMutation(internal.sequenceVariables.reserveVerification, { orgId, contactId, email });
    if (!holdRef) return "changed";
    try {
      const live = await lookupPreflight(ctx, person, ["email", "emailStatus"]);
      if (live.denied.includes("emailStatus")) throw new ConvexError("Workspace policy prevents checking this email.");
      const previous = person.emailStatus ?? null;
      const expectedEmail = live.version ? live.values.email : email;
      const expectedStatus = live.version ? live.values.emailStatus ?? null : previous;
      if (!expectedEmail || expectedEmail.trim() !== email.trim() || (expectedStatus !== null && expectedStatus !== "not_checked")) return "changed";
      const verdict = await verifyExistingEmail(ctx, orgId, email.trim());
      if (!verdict) return "pending";
      const latest = await read();
      if ((latest.emailStatus ?? null) !== previous) return "changed";
      // Only the full row can seed a new stream. The scoped reads above admit the contact.
      const row = await registerRowOf(clientFor(ctx), orgId, "contact", contactId);
      await ctx.runMutation(internal.objects.saveVerifiedAddress, { orgId, contactId, holdRef, email: expectedEmail, previous: expectedStatus,
        expectedVersion: live.version, row, ...verdict });
      try { await waitForProjector(ctx, client, orgId); }
      catch { return "saved_syncing"; }
      return verdict.status;
    } finally {
      await ctx.runMutation(internal.credits.settle, { ref: holdRef, chargeMicro: 0 });
    }
  },
});
