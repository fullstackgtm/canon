import { ConvexError, v } from "convex/values";
import { internalMutation, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { getCurrentUser, requireUser } from "./lib";
import { hasAgentConnection } from "./agentConnections";
import { aiKeyInUse } from "./aiKey";
import { chatgptConnected } from "./chatgptAuth";
import { claudeConnected } from "./claudeAuth";
import { spendableMicro } from "./credits";
import { canSeeRecord, narrowsReads, permissionOf } from "./lib/access";
import { can } from "./lib/capabilities";
import { awaitsLogin } from "./lib/clerkRoles";
import { readIcps } from "./lib/icpsInterface";
import { integrationEnabled, mailboxEnabled } from "./lib/integrationsAvailable";
import { activeRoleIn } from "./lib/membership";
import { NOT_WRITTEN } from "./lib/syncUnchanged";
import { RECORD_MICRO } from "./lib/research/runPlan";
import { accessFor } from "./permissions";
import { maySaveKey, tregSet } from "./lib/providers/key";

export const STEP_IDS = ["add_records", "link_mailbox", "connect_chatgpt", "review_icp", "triage_tam", "send_email", "watch_signals", "research_accounts", "connect_agent", "connect_crm", "invite_team"] as const;
type StepId = typeof STEP_IDS[number];
type Member = Awaited<ReturnType<typeof requireUser>>;
/** Steps that joined the checklist late, and when. A workspace from before them that had finished setup doesn't get setup back. */
const LATE_STEP_IDS: readonly StepId[] = ["link_mailbox", "connect_chatgpt", "send_email"];
const LATE_STEPS_SINCE = Date.UTC(2026, 11, 24);
export const SKIPPABLE_STEP_IDS: readonly StepId[] = ["link_mailbox", "connect_chatgpt", "send_email", "research_accounts", "connect_agent", "connect_crm", "invite_team"];

function checklistIds(org: Doc<"organizations">, allowed: Record<StepId, boolean>) {
  const ids = new Set<StepId>();
  // A claim saves its plan before any accounts have been imported.
  if (!org.onboardingCompletedAt && !org.onboardingDismissedAt) ids.add("add_records");
  // The other ways to start: the customers in the CRM they use now, or already in their inbox.
  ids.add("connect_crm");
  ids.add("link_mailbox");
  // Suggesting an ICP is the next step, and needs it.
  ids.add("connect_chatgpt");
  const entryCount = ids.size;
  for (const task of org.startingPlan?.tasks ?? []) {
    const id = STEP_IDS.find((id) => id === task.id);
    if (id && id !== "add_records") ids.add(id);
    // Plans saved before this step existed get it too, right after the accounts are chosen.
    if (id === "triage_tam") ids.add("send_email");
  }
  if (ids.size === entryCount) ids.add("review_icp");
  for (const id of SKIPPABLE_STEP_IDS) ids.add(id);
  for (const id of ids) if (!allowed[id]) ids.delete(id);
  return ids;
}

const CRMS = ["hubspot", "salesforce"] as const;

function plannedCrm(org: Doc<"organizations">) {
  const task = org.startingPlan?.tasks.find((task) => task.id === "connect_crm");
  if (!task) return null;
  // Older plans named the provider only in the label and used the bare Integrations page.
  if (task.href === "/dashboard/integrations") {
    if (task.label === "Connect Salesforce") return "salesforce";
    if (task.label === "Connect HubSpot") return "hubspot";
  }
  return CRMS.find((provider) => task.href === `/dashboard/integrations?selected=${provider}`) ?? null;
}

async function researchedAccounts(ctx: QueryCtx, run: Doc<"researchRuns">) {
  if (run.status !== "done" || run.trigger === "refresh" || !(run.answered > 0 || (run.inferred ?? 0) > 0)) return false;
  if (run.scope) return run.scope.entity === "account";
  // Runs from before typed scopes took their entity type from the field.
  const field = await ctx.db.get(run.agentId);
  return field?.orgId === run.orgId && field.entityType === "account";
}

export async function markAccountResearch(ctx: MutationCtx, runId: Id<"researchRuns">) {
  const run = await ctx.db.get(runId);
  if (run && await researchedAccounts(ctx, run)) await markOnboardingStep(ctx, run.orgId, "research_accounts");
}

function invitesEnabled() {
  if (process.env.CANON_AUTH === "local") return true;
  if (process.env.CANON_AUTH === "convex") {
    // An invited email has to be verified before it can take over the member.
    return Boolean((process.env.AUTH_GOOGLE_ID && process.env.AUTH_GOOGLE_SECRET) || (process.env.AUTH_RESEND_KEY && process.env.AUTH_EMAIL_FROM));
  }
  return Boolean(process.env.CLERK_SECRET_KEY);
}

async function availableSteps(ctx: QueryCtx, user: Member, org: Doc<"organizations">) {
  const access = await accessFor(ctx, user);
  if (access.preview) return null;
  // The checklist sets the workspace up, and its skips and marks count for everyone. A member who can change none of
  // that, such as a rep on their first day, starts from Home instead (accountHandovers.toStart).
  if (!can(user, "strategy.edit") && !can(user, "imports.run") && !can(user, "integrations.manage")) return null;

  const account = permissionOf(access, "account");
  const manual = canSeeRecord(access, "account", true, null) && account.create && !account.fields.domain && !account.fields.name;
  const csv = can(user, "imports.run") && !narrowsReads(access);
  const strategy = can(user, "strategy.edit");
  const onChatgpt = await chatgptConnected(ctx, user._id);
  // Signals and AI fields run in the background, which a Claude plan or an own AI key never does.
  const chatgpt = strategy && onChatgpt;
  const searchable = await tregSet(ctx, user.orgId);
  const paired = process.env.CANON_AUTH === "local" || process.env.CANON_AUTH === "convex";
  const allowed: Record<StepId, boolean> = {
    add_records: manual || csv,
    // Where a mailbox can be linked, for those who may add what it finds. The people in it are listed without any plan.
    link_mailbox: mailboxEnabled() && manual && permissionOf(access, "contact").create,
    // Only where the deployment has no model of its own, so it is what the steps after it run on. A Claude plan or an own AI key does it too.
    connect_chatgpt: strategy && integrationEnabled("chatgpt") && !integrationEnabled("openrouter"),
    review_icp: strategy,
    triage_tam: account.read && account.edit && (!account.fields.status || !account.fields.ownerId),
    send_email: account.read && permissionOf(access, "contact").read && permissionOf(access, "contact").fields.email !== "hidden",
    watch_signals: strategy && can(user, "automations.manage") && (chatgpt || searchable),
    research_accounts: strategy && account.read && (chatgpt || (integrationEnabled("openrouter") && await spendableMicro(ctx, org) >= RECORD_MICRO)),
    connect_agent: Boolean(process.env.CANON_SERVICE_JWT_ISSUER && process.env.CANON_SERVICE_JWKS) &&
      (paired ? can(user, "tokens.manage") : process.env.MCP_REMOTE_ENABLED === "true"),
    connect_crm: can(user, "integrations.manage") && Boolean(process.env.TOKEN_ENCRYPTION_KEY?.trim()),
    invite_team: can(user, "members.manage") && invitesEnabled(),
  };
  // Where search is off and this person can turn it on, finding buyers starts with doing that (addRecords.context).
  return { allowed, manual, csv, connected: onChatgpt || await claudeConnected(ctx, user._id) || await aiKeyInUse(ctx, user._id), search: csv && (searchable || integrationEnabled("chatgpt") || maySaveKey(user)), turnOn: !searchable && !onChatgpt };
}

function stepMark(ctx: QueryCtx, orgId: Id<"organizations">, stepId: StepId) {
  return ctx.db.query("orgOnboardingSteps")
    .withIndex("by_orgId_stepId", (q) => q.eq("orgId", orgId).eq("stepId", stepId)).first();
}

async function hasTeammate(ctx: QueryCtx, user: Member) {
  const { orgId } = user;
  const members = await ctx.db.query("users").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).order("desc").take(20);
  for (const member of members) {
    if (member._id === user._id || member.isHidden || !member.isActive) continue;
    if ((member.invitedAt || !awaitsLogin(member.clerkUserId)) && await activeRoleIn(ctx, member, orgId)) return true;
  }
  const memberships = await ctx.db.query("orgMemberships").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).take(20);
  for (const membership of memberships) {
    if (!membership.isActive || membership.userId === user._id) continue;
    const member = await ctx.db.get(membership.userId);
    if (member && !member.isHidden && (member.orgId !== orgId || member.isActive) && !awaitsLogin(member.clerkUserId)) return true;
  }
  return false;
}

/** Only return tasks the caller can act on. Hiding a task never deletes its workspace mark. */
export const getSteps = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];
    const org = await ctx.db.get(user.orgId);
    if (!org) return [];
    const available = await availableSteps(ctx, user, org);
    if (!available) return [];
    const { allowed, csv, connected } = available;
    let { manual } = available;
    const orgId = user.orgId;
    const ids = checklistIds(org, allowed);
    const flags = new Set<StepId>();
    await Promise.all([...ids].map(async (id) => {
      if (await stepMark(ctx, orgId, id)) flags.add(id);
    }));

    if (connected && ids.has("connect_chatgpt")) flags.add("connect_chatgpt");

    const planned = Boolean(org.startingPlan?.tasks.length);
    if (planned && ids.has("add_records") && !flags.has("add_records")) {
      // The one-time register count may already have returned zero while this import was pending.
      const session = await ctx.db.query("researchSessions")
        .withIndex("by_claimedByOrgId", (q) => q.eq("claimedByOrgId", orgId)).order("desc").first();
      if (session?.signupAddedRecords || (session?.importedAccounts ?? 0) > 0) flags.add("add_records");
    }
    if (ids.has("add_records") && !flags.has("add_records")) {
      // A CRM sync brings companies in without marking the step. It makes their rows before it writes them.
      const synced = await ctx.db.query("crmAccounts").withIndex("by_orgId_crmId", (q) => q.eq("orgId", orgId)).take(20);
      if (synced.some((account) => account.lastSyncAt !== NOT_WRITTEN)) flags.add("add_records");
    }
    // Where the workspace can search for companies, finding ones that fit is the first step, and it starts from who they sell to.
    let find: { icp: string | null; turnOn: boolean } | null = null;
    if (ids.has("connect_agent") && !flags.has("connect_agent") && await hasAgentConnection(ctx, user)) flags.add("connect_agent");
    if (ids.has("review_icp") || ids.has("watch_signals") || (ids.has("add_records") && manual)) {
      try {
        const icps = await readIcps(ctx, orgId);
        if (icps.length) flags.add("review_icp");
        const active = icps.find((icp) => icp.active);
        if (ids.has("add_records") && available.search && (active || (available.allowed.review_icp && !icps.length))) find = { icp: active?.key ?? null, turnOn: available.turnOn };
      } catch (error) {
        if (!(error instanceof ConvexError)) throw error;
        ids.delete("review_icp");
        ids.delete("watch_signals");
        // The one-record dialog loads the ICP context before showing its form. CSV is independent.
        manual = false;
        if (!csv) ids.delete("add_records");
      }
    }
    let crmProvider = plannedCrm(org);
    if (ids.has("connect_crm")) {
      let active = false;
      for (const provider of crmProvider ? [crmProvider] : CRMS) {
        const crm = await ctx.db.query("integrations")
          .withIndex("by_orgId_provider", (q) => q.eq("orgId", orgId).eq("provider", provider)).first();
        active ||= Boolean(crm?.isActive);
      }
      // Marked but not connected means skipped: setup no longer starts from the CRM they named.
      if (flags.has("connect_crm") && !active) crmProvider = null;
      if (active) flags.add("connect_crm");
    }
    if (ids.has("invite_team") && !flags.has("invite_team") && await hasTeammate(ctx, user)) flags.add("invite_team");

    // Emails sent before this step existed. A fixed prefix, as below.
    if (ids.has("send_email") && !flags.has("send_email")) {
      const sends = await ctx.db.query("emailSends").withIndex("by_orgId_and_contactId", (q) => q.eq("orgId", orgId)).take(20);
      if (sends.some((send) => send.state === "sent")) flags.add("send_email");
    }

    // Legacy runs predate the write-time mark. Read a fixed prefix so later failures cannot push a success out.
    if (ids.has("research_accounts") && !flags.has("research_accounts")) {
      const runs = await ctx.db.query("researchRuns").withIndex("by_orgId_and_createdAt", (q) => q.eq("orgId", orgId)).take(10);
      for (const run of runs) {
        if (await researchedAccounts(ctx, run)) {
          flags.add("research_accounts");
          break;
        }
      }
    }
    // Whether the first account was added is partly the page's to know (useOnboardingSteps), so it doesn't count here.
    if (org.createdAt < LATE_STEPS_SINCE && [...ids].every((id) => LATE_STEP_IDS.includes(id) || id === "add_records" || flags.has(id))) for (const id of LATE_STEP_IDS) ids.delete(id);
    // Who they sell to comes before the accounts it finds.
    const order = find && !find.icp ? [...new Set<StepId>(["review_icp", ...ids])] : [...ids];
    return order.map((id) => ({
      id, done: flags.has(id), skippable: SKIPPABLE_STEP_IDS.includes(id),
      task: org.startingPlan?.tasks.find((task) => task.id === id) ?? null,
      crmProvider: id === "connect_crm" ? crmProvider : null,
      orClaude: id === "connect_chatgpt" && integrationEnabled("claude"),
      orKey: id === "connect_chatgpt" && integrationEnabled("aiKey"),
      // No mailbox can be linked here: the email is written in Canon and sent from the person's own mail program.
      handoff: id === "send_email" && !mailboxEnabled(),
      entry: id === "add_records" ? { manual, csv, planned, find, scope: `${orgId}:${user._id}:${user.role}` } : null,
    }));
  },
});

/** Mark a setup step done once, in the same transaction as the work where possible. */
export async function markOnboardingStep(ctx: MutationCtx, orgId: Id<"organizations">, stepId: StepId) {
  if (await stepMark(ctx, orgId, stepId)) return;
  await ctx.db.insert("orgOnboardingSteps", { orgId, stepId, doneAt: Date.now() });
}

export const markStep = internalMutation({
  args: { orgId: v.string(), stepId: v.union(...STEP_IDS.map((id) => v.literal(id))) },
  handler: async (ctx, args) => {
    const orgId = ctx.db.normalizeId("organizations", args.orgId);
    if (orgId) await markOnboardingStep(ctx, orgId, args.stepId);
  },
});

async function markForMember(ctx: MutationCtx, user: Member, org: Doc<"organizations"> | null, stepId: StepId) {
  if (!org || !(await availableSteps(ctx, user, org))?.allowed[stepId]) throw new ConvexError("This setup task isn't available to you");
  await markOnboardingStep(ctx, user.orgId, stepId);
}

export const skipStep = mutation({
  args: { stepId: v.string() },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const id = SKIPPABLE_STEP_IDS.find((id) => id === args.stepId);
    if (!id) throw new ConvexError("This step can't be skipped");
    await markForMember(ctx, user, await ctx.db.get(user.orgId), id);
  },
});

/** An email written in Canon went to the member's own mail program, where no mailbox can be linked to send it from here. */
export const emailHandedOff = mutation({
  args: {},
  handler: async (ctx) => {
    const user = await requireUser(ctx);
    if (!mailboxEnabled()) await markOnboardingStep(ctx, user.orgId, "send_email");
  },
});

export const getStartingPlan = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    return user ? (await ctx.db.get(user.orgId))?.startingPlan ?? null : null;
  },
});

export const completePlanTask = mutation({
  args: { stepId: v.string() },
  handler: async (ctx, { stepId }) => {
    const user = await requireUser(ctx);
    const org = await ctx.db.get(user.orgId);
    const id = STEP_IDS.find((id) => id === stepId);
    if (!id || id === "add_records" || !org?.startingPlan?.tasks.some((task) => task.id === id)) throw new ConvexError("Unknown setup task");
    await markForMember(ctx, user, org, id);
  },
});
