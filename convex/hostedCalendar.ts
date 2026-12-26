/**
 * Bringing in a calendar on the hosted app with Unipile's Google or Microsoft login (docs/calendar-meetings.md, "On the
 * hosted app"). The calendar gets an account of its own at Unipile, so a box somebody doesn't tick, or an administrator
 * who hasn't allowed calendars, can't stop the mailbox. The login's end comes to a callback, not to the person's browser:
 * `calendarSignIns` holds the one they started last, and what stopped it.
 *
 * It is off until Canon's Unipile account has calendars turned on (UNIPILE_CALENDAR=on). That gates new sign-ins only.
 */
import { ConvexError, v } from "convex/values";
import { action, internalAction, internalMutation, internalQuery, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { getCurrentUser, memberInOrg } from "./lib";
import { CONNECTED_READ_MS, feedOf, keptDays, savingOf, signInOf } from "./lib/calendar/feeds";
import { HostedCalendarError, readHosted } from "./lib/calendar/hosted";
import { hostedProblemText, SIGN_IN_PROBLEMS, type SignInProblem } from "./lib/calendar/problems";
import { GOOGLE, MICROSOFT } from "./lib/email/ownMailbox";
import { integrationEnabled } from "./lib/integrationsAvailable";
import { UnipileError } from "./lib/linkedin/unipile";
import { hostedCalendarClient } from "./lib/providers/linkedin";
import { twinsE2eMode } from "./lib/twins";
import { dropUnusedAccount, feedsOf, isAnothersAccount } from "./lib/unipileAccounts";
import { HOSTED_LOGIN_MS, openHostedState, signHostedState } from "./lib/unipileState";
import { convexSiteUrl, isLoopback, siteUrl } from "./linkedinActions";

export const CALENDAR_NOTIFY_PATH = "/calendar/unipile/notify";
const PURPOSE = "canon-calendar/state";
const RETRY_MS = 15_000, TRIES = 6;
/** Unipile's clock and ours. */
const SKEW_MS = 5 * 60_000;

/** What this one login asks for (developer.unipile.com/reference/hostedcontroller_requestlink): reading a calendar, and whose it is. */
const LOGIN = {
  google: { provider: "GOOGLE", scopes: "https://www.googleapis.com/auth/calendar.readonly,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/userinfo.profile" },
  microsoft: { provider: "OUTLOOK", scopes: "Calendars.Read,User.Read,offline_access" },
} as const;
const providerV = v.union(v.literal("google"), v.literal("microsoft"));
/** An own install signs in by itself (convex/mailboxSignIn.ts). */
const available = () => integrationEnabled("unipileCalendar") && !integrationEnabled("ownMailbox");

/** Whether the caller can bring in their calendar this way, and how the sign-in they started last goes. Null: they can't. */
export const setup = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user || !available()) return null;
    const signIn = await signInOf(ctx, user.orgId, user._id);
    const problem = [...SIGN_IN_PROBLEMS, "unreachable" as const].find((p) => p === signIn?.problem);
    return { pending: signIn !== null && signIn.problem === undefined, problem: signIn && problem ? hostedProblemText(problem, signIn.provider) : null };
  },
});

/** Start the login: the address of Google's or Microsoft's, through Unipile's page. The one started before ends here. */
export const start = action({
  args: { provider: providerV },
  handler: async (ctx, { provider }): Promise<{ url: string }> => {
    if (!available()) throw new ConvexError("Signing in to a calendar isn't turned on here yet. Connect it with its private link.");
    if (isLoopback(convexSiteUrl()) && !twinsE2eMode()) throw new ConvexError("Local stacks never open a real calendar.");
    const caller = await ctx.runQuery(internal.emailAccounts.caller, {});
    if (!caller) throw new ConvexError("Not authenticated");
    const { client, apiKey } = hostedCalendarClient();
    const startedAt = Date.now();
    const signInId: Id<"calendarSignIns"> = await ctx.runMutation(internal.hostedCalendar.begin, { ...caller, provider, startedAt });
    const back = `${siteUrl()}/dashboard/integrations/calendar?calendar=`;
    try {
      return { url: await client.hostedLink({
        name: await signHostedState(apiKey, PURPOSE, [signInId, startedAt]), ...LOGIN[provider],
        notifyUrl: `${convexSiteUrl()}${CALENDAR_NOTIFY_PATH}`, successUrl: `${back}connected`, failureUrl: `${back}failed&why=${provider}.hosted`,
        expiresAt: new Date(startedAt + HOSTED_LOGIN_MS),
      }) };
    } catch (cause) {
      if (cause instanceof UnipileError) throw new ConvexError(`Canon couldn't open ${provider === "google" ? GOOGLE : MICROSOFT}'s sign-in just now. Try again in a minute.`);
      throw cause;
    }
  },
});

export const begin = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), provider: providerV, startedAt: v.number() },
  handler: async (ctx, args): Promise<Id<"calendarSignIns">> => {
    const old = await signInOf(ctx, args.orgId, args.userId);
    if (old) await ctx.db.delete(old._id);
    return ctx.db.insert("calendarSignIns", args);
  },
});

/** The callback: false when Canon didn't start this login. What it says is checked with Unipile, and the calendar read, after the answer. */
export async function finishCalendarSignIn(ctx: ActionCtx, { accountId, name }: { accountId: string; name: string }): Promise<boolean> {
  const [signInId, startedAt, ...more] = await openHostedState(hostedCalendarClient().apiKey, PURPOSE, name) ?? [];
  if (typeof signInId !== "string" || typeof startedAt !== "number" || more.length || startedAt + HOSTED_LOGIN_MS + SKEW_MS < Date.now()) return false;
  await ctx.scheduler.runAfter(0, internal.hostedCalendar.finish, { signInId, startedAt, account: accountId, tries: 1 });
  return true;
}

/** One that failed is over too: Unipile calling again changes neither what the person was told nor what they have. */
const openSignIn = async (ctx: QueryCtx, id: string) => {
  const signInId = ctx.db.normalizeId("calendarSignIns", id), signIn = signInId && await ctx.db.get(signInId);
  return signIn && signIn.problem === undefined ? signIn : null;
};

/** The sign-in this is the end of, and what the member has now. Null once they started another, connected another way, or left. */
export const begun = internalQuery({
  args: { signInId: v.string(), account: v.string() },
  handler: async (ctx, { signInId, account }) => {
    const signIn = await openSignIn(ctx, signInId), user = signIn && await memberInOrg(ctx, signIn.userId, signIn.orgId);
    if (!signIn || !user) return null;
    const { orgId, userId, provider } = signIn, feed = await feedOf(ctx, orgId, userId), uses = await feedsOf(ctx, account);
    return { signInId: signIn._id, orgId, userId, provider, memberEmail: user.email.toLowerCase(), replaces: feed && savingOf(feed), /** Theirs already, from an earlier sign-in. */ own: uses.some((f) => f._id === feed?._id),
      taken: uses.some((f) => f._id !== feed?._id) || await isAnothersAccount(ctx, account) };
  },
});

export const finish = internalAction({
  args: { signInId: v.string(), startedAt: v.number(), account: v.string(), tries: v.number() },
  handler: async (ctx, args): Promise<null> => {
    const { signInId, startedAt, account, tries } = args, { client } = hostedCalendarClient();
    const signIn = await ctx.runQuery(internal.hostedCalendar.begun, { signInId, account });
    /** Made by this login, so Canon's to remove. One that was there before is somebody's. */
    let ours = false;
    const stop = async (problem: SignInProblem): Promise<null> => {
      // For whoever runs Canon: only they can mend the first, and only they see the second, which costs money each month.
      if (problem === "api_off") console.error("Unipile didn't open a calendar's account that Canon may use (docs/calendar-meetings.md, On the hosted app)");
      if (signIn && !ours && !signIn.own && !signIn.taken) console.error(`Unipile account ${account} was left alone after a calendar sign-in that failed: Canon can't tell that this sign-in made it`);
      await ctx.runMutation(internal.hostedCalendar.stop, { signInId, problem, ...(ours ? { drop: account } : {}) });
      return null;
    };
    try {
      const there = await client.getCalendarAccount(account);
      ours = there !== null && there.createdAt !== null && there.createdAt >= startedAt - SKEW_MS;
      if (!signIn || !there) return stop("signin");
      // Unipile gave the mailbox's own account, or one this sign-in didn't make: a calendar never goes through that.
      if (signIn.taken || !(ours || signIn.own)) return stop("api_off");
      const { orgId, userId, provider, memberEmail, replaces } = signIn;
      const { address, hosted } = await readHosted(client, provider, { account, calendar: null }, keptDays(Date.now()), null, memberEmail, there);
      const { calendarId } = await ctx.runMutation(internal.calendarFeeds.store, { orgId, userId, provider, ...(address ? { address } : {}), icalUids: [], replaces, hosted, signInId: signIn.signInId });
      // Its page, where the member is now, reads it at once and shows what is in it. This is for someone who left.
      await ctx.scheduler.runAfter(CONNECTED_READ_MS, internal.calendarFeedActions.read, { calendarId });
      return null;
    } catch (cause) {
      const problem = cause instanceof HostedCalendarError ? cause.problem : "unreachable";
      // Unipile may still be setting it up.
      if (problem === "unreachable" && !(cause instanceof ConvexError) && tries < TRIES) {
        await ctx.scheduler.runAfter(RETRY_MS * tries, internal.hostedCalendar.finish, { ...args, tries: tries + 1 });
        return null;
      }
      // Whoever just signed in and can't be read left the box unticked, or may not tick it.
      return stop(problem === "signin" ? "blocked" : problem);
    }
  },
});

/** The sign-in brought nothing in: say why, if it is still the last one, and keep no way in that nothing uses. */
export const stop = internalMutation({
  args: { signInId: v.string(), problem: v.string(), drop: v.optional(v.string()) },
  handler: async (ctx: MutationCtx, { signInId, problem, drop }): Promise<null> => {
    const signIn = await openSignIn(ctx, signInId);
    if (signIn) await ctx.db.patch(signIn._id, { problem });
    if (drop) await dropUnusedAccount(ctx, drop);
    return null;
  },
});
