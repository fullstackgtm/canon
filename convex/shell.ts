/**
 * The small reads every dashboard page makes as it opens: the workspace, its modules, and what the shell shows beside
 * a page. A page fires about twenty queries at once, and Convex loads a query's whole import graph on each uncached
 * run, inside its one-second limit. So this file imports only light helpers: nothing that reaches the recipes, the
 * object layer or an installer (docs/dev-loop.md, "What a Convex query loads"; tests/convexLoad.test.ts holds it).
 *
 * Each had a path in its feature's own file, which exports it still: open tabs and the CLI call it there.
 */
import type { Doc } from "./_generated/dataModel";
import { query, type QueryCtx } from "./_generated/server";
import { agentClientOf, getCurrentUser, requireCap } from "./lib";
import { refuseNarrowed } from "./lib/access";
import { can } from "./lib/capabilities";
import { isFillJob } from "./lib/jobPhases";
import { moduleRuntimeAvailable } from "./lib/integrationsAvailable";
import { autoUpgradeOf, linksOf, navOf, upgradeOf } from "./lib/modules/navRows";
import { cardsForOrg, updateOf } from "./lib/modules/cards";
import { enabledModules, neverHad } from "./lib/modules/packages";
import { overnightItems } from "./lib/overnight";
import { emptyOrganizationReadiness, organizationReadinessFromRow } from "./lib/organizationReadiness";
import { DEFAULT_STRONG, isSignalClass } from "./lib/signalBacktest";
import { accessFor } from "./permissions";
import { moduleSlug } from "../modules/kernel/manifest.ts";
import { reportsTakeover } from "../modules/kernel/reports.ts";

function organizationWithoutEmailPolicy(org: Doc<"organizations">): Omit<Doc<"organizations">, "outboundEmailPolicy"> {
  const row = { ...org };
  delete row.outboundEmailPolicy;
  return row;
}

/** The workspace with its setup state and the features this backend has (organizations.context). */
export const organizationContext = query({
  args: {},
  handler: async (ctx) => {
    const features: { outbound: boolean; suppressions: boolean; mailboxGrants?: boolean; outboundEmailPolicy?: boolean } = { outbound: true, suppressions: true, mailboxGrants: true, outboundEmailPolicy: true };
    const user = await getCurrentUser(ctx);
    if (!user) return { readiness: emptyOrganizationReadiness(), organization: null, features };
    const org = await ctx.db.get(user.orgId);
    return { readiness: org ? organizationReadinessFromRow(org) : emptyOrganizationReadiness(), organization: org ? { ...organizationWithoutEmailPolicy(org), currentUserRole: user.role } : null, features };
  },
});

export async function pendingInvitation(ctx: QueryCtx) {
  const identity = await ctx.auth.getUserIdentity();
  const email = identity?.emailVerified === true && identity.email?.toLowerCase();
  if (!email || await agentClientOf(ctx)) return null;
  const session = await ctx.db.query("researchSessions")
    .withIndex("by_invitedEmail_and_status_and_claimedByOrgId", (q) =>
      q.eq("invitedEmail", email).eq("status", "ready").eq("claimedByOrgId", undefined))
    .order("desc").first();
  return session?.waitlistedAt ? { token: session.token } : null;
}

/** The caller's workspace, or null (organizations.current). */
export const organization = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;

    const org = await ctx.db.get(user.orgId);
    if (!org) return null;

    return {
      ...organizationWithoutEmailPolicy(org),
      currentUserRole: user.role,
      ...(!process.env.CANON_AUTH || process.env.CANON_AUTH === "clerk"
        ? { hasResearchInvitation: Boolean(await pendingInvitation(ctx)) }
        : {}),
    };
  },
});

/** The modules on in the caller's workspace, for the nav and canon_module list (modules.list). */
export const modules = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];
    // A newer version is news only for whoever may install it.
    const updates = can(user, "recipes.decide");
    const on = (await enabledModules(ctx, user.orgId)).filter(({ manifest }) => moduleRuntimeAvailable(manifest)).map(({ pkg, manifest: m }) => ({ moduleId: m.id, slug: moduleSlug(m.id), title: m.title, description: m.description, version: m.version, nav: navOf(m), links: linksOf(m), update: updates ? updateOf(pkg) : null, upgrade: upgradeOf(pkg, user), reportsTakeover: reportsTakeover(pkg), autoUpgrade: autoUpgradeOf(pkg) }));
    const waiting = [];
    for (const m of await cardsForOrg(ctx, user.orgId)) {
      if (!moduleRuntimeAvailable(m)) continue;
      if (!on.some((x) => x.moduleId === m.id) && (await neverHad(ctx, user.orgId, m.id))) {
        waiting.push({ moduleId: m.id, slug: moduleSlug(m.id), title: m.title, description: m.description, version: m.version, nav: navOf(m), links: linksOf(m), update: null, upgrade: null, reportsTakeover: false, autoUpgrade: null });
      }
    }
    return [...on, ...waiting];
  },
});

/** What the daily imports and the signup market map left to see, for whoever may import and sees every record. */
export const overnight = query({
  args: {},
  handler: async (ctx) => {
    let user;
    try {
      user = await requireCap(ctx, "imports.run");
      refuseNarrowed(await accessFor(ctx, user), "Daily import");
    } catch { return null; }
    return overnightItems(ctx, user.orgId, Date.now());
  },
});

/**
 * The workspace's latest fill, coarsely: the Accounts and Contacts pages reload
 * when it changes. The count moves in steps so a busy fill doesn't reload them
 * on every page of results.
 */
export const fillTick = query({
  args: {},
  handler: async (ctx): Promise<string | null> => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    // Reading an inbox is a job too, but fills nothing.
    const job = (await ctx.db.query("backgroundJobs").withIndex("by_orgId_and_startedAt", (q) => q.eq("orgId", user.orgId)).order("desc").take(20)).find(isFillJob);
    if (!job) return null;
    // A fill held for review writes nothing to the lists until it is approved (its approval is a job of its own).
    const staged = await ctx.db.query("stagedRuns").withIndex("by_jobId", (q) => q.eq("jobId", job._id)).unique();
    if (staged) return `${job._id}:staged`;
    return `${job._id}:${job.status}:${Math.floor((job.phases[0]?.count ?? 0) / 250)}`;
  },
});

/** The workspace's strong signal classes, or the default hypothesis when nobody has decided. A workspace setting: any member reads it. */
export const strongSignals = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return { classes: DEFAULT_STRONG, decided: false };
    const row = await ctx.db.query("signalPriorities").withIndex("by_orgId", (q) => q.eq("orgId", user.orgId)).unique();
    return row ? { classes: row.strongClasses.filter(isSignalClass), decided: true, decidedAt: row.decidedAt } : { classes: DEFAULT_STRONG, decided: false };
  },
});
