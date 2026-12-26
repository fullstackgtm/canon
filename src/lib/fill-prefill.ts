import { MAX_PLAN_COMPANIES } from "../../convex/lib/addRecords.ts";
import type { IcpSpec } from "../../modules/kernel/icpSpec";

/** For someone who may not run a search: who can. */
export const WHO_CAN_SEARCH = "Searching for companies and buyers needs permission to import and to see every record. Ask an admin to run it for you.";

type FillIcp = { key: string; active: boolean; updatedAt: number; spec: IcpSpec };
/** What a search can run on: the data source (`configured`), or without one the person's own ChatGPT plan, where this install offers it. */
type SearchMeans = { configured: boolean; plan?: { connected: boolean } | null; mayTurnOn: boolean };
/** Searches here run on this person's ChatGPT plan: a few companies at a time, read from the web, with no count beforehand. */
export const onPlan = (ctx: SearchMeans) => !ctx.configured && ctx.plan?.connected === true;
export const canSearch = (ctx: SearchMeans) => ctx.configured || onPlan(ctx);
/** Search is off, and this person can turn it on: with their plan, or as an admin with a key. */
export const mayTurnOnSearch = (ctx: SearchMeans) => !canSearch(ctx) && (Boolean(ctx.plan) || ctx.mayTurnOn);
export const PLAN_NOTE = `Runs on your ChatGPT plan. You review them before they're added.`;
export const PLAN_LIMIT = `On a ChatGPT plan Canon looks at up to ${MAX_PLAN_COMPANIES} companies at a time.`;
type FillContext = SearchMeans & { canChoose: boolean; icps: readonly { key: string }[] };
export type FillPrefill =
  | { status: "none" }
  | { status: "loading" }
  | { status: "refused"; reason: string }
  | { status: "ready"; icp: FillIcp; revision: string };

export function resolveFillPrefill(
  request: string | undefined,
  source: { icps: readonly FillIcp[] } | null | undefined | Error,
  context: FillContext | null | undefined | Error,
): FillPrefill {
  if (request === undefined) return { status: "none" };
  if (!request) return { status: "refused", reason: "The fill link has no ICP key. Close it and choose an active ICP." };
  if (source instanceof Error || context instanceof Error || source === null || context === null) {
    return { status: "refused", reason: "This ICP could not be loaded for your workspace. Close this dialog and try the ICP link again." };
  }
  if (source === undefined || context === undefined) return { status: "loading" };
  const icp = source.icps.find((i) => i.key === request);
  if (!icp || !icp.active || !context.icps.some((i) => i.key === request)) {
    return { status: "refused", reason: "This ICP is unavailable or off. Close this dialog and choose a current active ICP." };
  }
  if (!canSearch(context) && !mayTurnOnSearch(context)) {
    return { status: "refused", reason: "Search is off here, so Canon can't look for companies. Close this and add them by name, website or spreadsheet, or ask an admin about search." };
  }
  if (!context.canChoose) {
    return { status: "refused", reason: WHO_CAN_SEARCH };
  }
  return { status: "ready", icp, revision: JSON.stringify([icp.key, icp.updatedAt, icp.spec]) };
}
