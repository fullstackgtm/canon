/**
 * A signup research session as a page reads it. The lists read their workspace's claimed one on every load, so it sits
 * apart from convex/researchSessions.ts, whose claim loads the module installer (docs/dev-loop.md, "What a Convex
 * query loads"). convex/researchSessions.ts exports forMyOrg too, for callers of the path it had.
 */
import type { Icp } from "../engine/src/icp.ts";
import { defaultModel } from "../recipes/index.ts";
import type { Doc } from "./_generated/dataModel";
import { query, type QueryCtx } from "./_generated/server";
import { getCurrentUser } from "./lib";
import { icpToWeights } from "./lib/researchPipeline";

function fitWeightsOf(icp: unknown) {
  if (!icp) return null;
  try {
    return icpToWeights(icp as Icp, defaultModel("scoring.fit"));
  } catch {
    return null;
  }
}

function publicView(session: Doc<"researchSessions">) {
  return {
    token: session.token,
    status: session.status,
    domain: session.domain,
    siteName: session.siteName ?? null,
    companyFinding: session.companyFinding ?? null,
    brief: session.brief ?? null,
    briefStatus: session.briefStatus ?? null,
    waitlisted: Boolean(session.waitlistedAt),
    invited: Boolean(session.invitedEmail),
    companySummaryEdit: session.companySummaryEdit ?? null,
    teamShape: session.teamShape ?? null,
    onboardingAnswers: session.onboardingAnswers ?? {},
    startingPlan: session.startingPlan ?? null,
    planConfirmedAt: session.planConfirmedAt ?? null,
    events: session.events ?? [],
    icp: session.icp ?? null,
    // The weights the record service scores with (icpToWeights), for explaining a fit; not stored.
    fitWeights: fitWeightsOf(session.icp),
    icpSource: session.icpSource ?? null,
    icpNote: session.icpNote ?? null,
    tamTotal: session.tamTotal ?? null,
    // The TAM provider stopped at its per-search cap, so tamTotal is a floor.
    tamSaturated: Boolean((session.filter as { saturated?: boolean } | undefined)?.saturated),
    tamSource: (session.filter as { source?: string } | undefined)?.source ?? "pdl",
    segments: session.segments ?? null,
    preview: session.preview ?? null,
    marketSegments: session.marketSegments ?? null,
    error: session.error ?? null,
    claimed: Boolean(session.claimedByOrgId),
    completedCards: session.completedCards ?? [],
    feedback: session.feedback ?? [],
    importStatus: session.importStatus ?? null,
    cached: Boolean(session.cachedFromToken),
    createdAt: session.createdAt,
  };
}

export async function resolvedPublicView(ctx: QueryCtx, session: Doc<"researchSessions">) {
  if (!session.briefSourceId) return publicView(session);
  const source = await ctx.db.get(session.briefSourceId);
  return publicView({ ...session, brief: source?.brief, briefStatus: source?.briefStatus ?? "unavailable" });
}

/** The caller org's most recent claimed session (drives the import banner). */
export const forMyOrg = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const session = await ctx.db
      .query("researchSessions")
      .withIndex("by_claimedByOrgId_and_claimedAt", (q) => q.eq("claimedByOrgId", user.orgId))
      .order("desc")
      .first();
    if (!session) return null;
    return {
      ...await resolvedPublicView(ctx, session),
      importedAccounts: session.importedAccounts ?? null,
      importError: session.importError ?? null,
      contactsSampled: session.contactsSampled ?? null,
      contactsNote: session.contactsNote ?? null,
    };
  },
});
