"use node";
/** The requests to Google and Microsoft behind convex/mailboxSignIn.ts: checking the workspace's app, and one member's sign-in from its first page to a linked mailbox or a connected calendar. */
import { createHash, randomBytes } from "node:crypto";
import { ConvexError, v } from "convex/values";
import { action, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { connectSignedIn } from "./calendarFeedActions";
import { validAddress } from "./lib/email/compose";
import { googleClientId } from "./lib/email/google";
import { gmailWire, timePlace, whoSignedIn as whoAtGoogle } from "./lib/email/gmailWire";
import { graphWire, whoSignedIn as whoAtMicrosoft } from "./lib/email/graphWire";
import { testEmail } from "./lib/email/mailboxWire";
import { guidOf, homeTokenUrl } from "./lib/email/microsoft";
import { MailboxError, type SignInProvider } from "./lib/email/ownMailbox";
import { codeGrant, endOf, pageBefore, partOf, returnAddress, SIGN_IN, signInUrl, type TokenAnswer, type WhyNot } from "./lib/email/signIn";
import { askGrant, askToken } from "./lib/email/signInWire";
import { providerV, type StoredApp } from "./lib/email/signInApp";
import { decryptFromStorage, encryptForStorage } from "./lib/tokenHelpers";
import type { Sealed } from "./lib/sealed";
import { siteUrl } from "./lib/siteUrl";

type Linker = { orgId: Id<"organizations">; userId: Id<"users">; email: string; name: string | null; reminders: boolean };
type Begun = { codeVerifier: string; mailbox: { contactId?: string; dealId?: string; address?: string; calendar?: boolean }; startedAt: number };
const AT = { google: { wire: gmailWire, who: whoAtGoogle }, microsoft: { wire: graphWire, who: whoAtMicrosoft } } as const;

type Field = "tenant" | "client" | "secret";
export type AppResult = { ok: true } | { ok: false; field: Field; message: string };
const wrong = (field: Field, message: string): AppResult => ({ ok: false, field, message });

/** What is wrong with an app, as Google says it to a sign-in that never was: the app is checked before its code. */
async function checkGoogle(clientId: string, secret: string): Promise<AppResult> {
  const said = await askGrant(SIGN_IN.google, { clientId }, secret, codeGrant("canon-checks-this-app", "0".repeat(43), returnAddress("google", siteUrl()) ?? ""));
  if (said.ok) return { ok: true };
  if (/not found/i.test(said.text) || /deleted_client|disabled_client/.test(said.error)) return wrong("client", "Google doesn't know this Client ID, or the client was deleted. Copy it again from the client's page.");
  if (/invalid_client|unauthorized_client/.test(said.error)) return wrong("secret", "Google refused this client secret. Copy it again. If Google no longer shows it, add a new secret on the client's page.");
  if (SIGN_IN.google.refusalOf(said.error, said.text) === "return_address") return wrong("client", "This client doesn't have the address Canon shows under Authorized redirect URIs. Add it, wait a few minutes and check again.");
  return { ok: true };
}

async function checkMicrosoft(tenantId: string, clientId: string, secret: string): Promise<AppResult> {
  const said = await askToken(SIGN_IN.microsoft, homeTokenUrl(tenantId), { clientId, secret }, { grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" });
  if (said.ok) return { ok: true };
  const numbers = [...said.numbers, ...[...said.text.matchAll(/AADSTS(\d+)/g)].map((m) => Number(m[1]))];
  const is = (...known: number[]) => known.some((n) => numbers.includes(n));
  if (is(90002, 900023)) return wrong("tenant", "Microsoft doesn't know this Directory (tenant) ID. Copy it again from the app's Overview page.");
  if (is(700016)) return wrong("client", "Microsoft doesn't know this Application (client) ID in that directory. Copy both again from the app's Overview page.");
  if (is(7000222)) return wrong("secret", "This client secret has run out. Make a new one at Microsoft and copy its Value.");
  if (is(7000215)) return wrong("secret", "Microsoft refused this client secret. Copy its Value, not its Secret ID. If you left the page, make a new one.");
  if (is(7000112)) return wrong("client", "This app is turned off at Microsoft. Turn it on in Entra ID, under Enterprise applications, and check again.");
  if (is(700025, 7000216, 7000218)) return wrong("client", "Microsoft doesn't let this app use a client secret. Under Authentication, add the return address as Web, not as a mobile or desktop app.");
  // An app for personal accounts alone isn't given a token this way. Whether it works, the first sign-in says.
  return { ok: true };
}

/** Keep the app this install signs in to mailboxes with, once its provider knows it and its secret. A blank secret keeps the one Canon has. `directory`: at Microsoft, which one it is in, and whether personal accounts may use it. */
export const saveApp = action({
  args: { provider: providerV, clientId: v.string(), clientSecret: v.string(), directory: v.optional(v.object({ tenantId: v.string(), personal: v.boolean() })) },
  handler: async (ctx, { provider, ...args }): Promise<AppResult> => {
    const who: { orgId: Id<"organizations">; userId: Id<"users">; secret: Sealed | null } = await ctx.runQuery(internal.mailboxSignIn.editor, { provider });
    const typed = args.clientSecret.trim(), google = provider === "google";
    const clientId = google ? googleClientId(args.clientId) : guidOf(args.clientId), tenantId = guidOf(args.directory?.tenantId ?? "");
    if (!clientId) return wrong("client", google ? "Copy the Client ID from the client's page. It ends in .apps.googleusercontent.com." : "Copy the Application (client) ID from the app's Overview page. It looks like 1a2b3c4d-0000-0000-0000-000000000000.");
    if (!google && !tenantId) return wrong("tenant", "Copy the Directory (tenant) ID from the app's Overview page. It looks like 1a2b3c4d-0000-0000-0000-000000000000.");
    if (guidOf(typed)) return wrong("secret", "That is the secret's ID. Copy its Value, the column beside it.");
    const secret = typed || (who.secret && await decryptFromStorage(who.secret).catch(() => null));
    if (!secret || secret.length > 500) return wrong("secret", google ? "Copy the Client secret. Google shows it only right after you make it." : "Copy the client secret's Value. Microsoft shows it only right after you make it.");
    const sealed = await encryptForStorage(secret);
    try {
      const checked = tenantId && !google ? await checkMicrosoft(tenantId, clientId, secret) : await checkGoogle(clientId, secret);
      if (!checked.ok) return checked;
    } catch (cause) {
      if (!(cause instanceof MailboxError)) throw cause;
      return wrong("client", `Canon couldn't reach ${google ? "Google at oauth2.googleapis.com" : "Microsoft at login.microsoftonline.com"} to check this. Try again in a minute.`);
    }
    await ctx.runMutation(internal.mailboxSignIn.keepApp, { orgId: who.orgId, userId: who.userId, clientId, clientSecret: sealed, ...(tenantId && !google ? { directory: { tenantId, personal: args.directory?.personal ?? false } } : {}) });
    return { ok: true };
  },
});

/** Start linking the caller's mailbox, or with `calendar` connecting their calendar: the provider's sign-in page, for this member, this workspace and the next quarter of an hour. */
export const startLink = action({
  args: { provider: providerV, contactId: v.optional(v.string()), dealId: v.optional(v.string()), address: v.optional(v.string()), calendar: v.optional(v.boolean()) },
  handler: async (ctx, { provider, ...mailbox }): Promise<{ url: string }> => {
    const who: Linker = await ctx.runQuery(internal.ownMailbox.linker, {});
    const app: StoredApp | null = await ctx.runQuery(internal.mailboxSignIn.app, { orgId: who.orgId, provider }), { name } = SIGN_IN[provider];
    if (!app) throw new ConvexError(`Signing in with ${name} isn't set up on this install yet.`);
    const returnTo = returnAddress(provider, siteUrl());
    if (!returnTo) throw new ConvexError(`${name} doesn't return people to ${siteUrl()}. Whoever runs this install has to put it at a public name behind https first.`);
    const state = randomBytes(32).toString("hex"), codeVerifier = randomBytes(48).toString("base64url");
    await ctx.runMutation(internal.mailboxSignIn.begin, { provider, orgId: who.orgId, userId: who.userId, state, codeVerifier, mailbox });
    return { url: signInUrl(provider, app, { state, challenge: createHash("sha256").update(codeVerifier).digest("base64url"), returnTo, ...(mailbox.address ? { address: mailbox.address } : {}) }, mailbox.calendar ? "calendar" : "mailbox") };
  },
});

/**
 * Finish it, in the browser session that started it (src/app/api/integrations/oauth/[provider]/route.ts). The mailbox is
 * kept only after Canon read it and sent its owner a test email from it. Answers the page to go back to, what it was
 * for, and why nothing was linked.
 */
export const finishLink = action({
  args: { provider: providerV, state: v.string(), code: v.optional(v.string()), refused: v.optional(v.string()) },
  handler: async (ctx, { provider, state, code, refused }): Promise<{ page: string; why: string | null; calendar: boolean }> => {
    const who: Linker = await ctx.runQuery(internal.ownMailbox.linker, {});
    const begun: Begun | null = await ctx.runMutation(internal.mailboxSignIn.finish, { provider, state, orgId: who.orgId, userId: who.userId });
    if (!begun) return { page: pageBefore({}), why: "ended" satisfies WhyNot, calendar: false };
    const page = pageBefore(begun.mailbox), calendar = begun.mailbox.calendar === true;
    if (refused || !code) return { page, calendar, why: refused ?? "failed" };
    try {
      return { page, calendar, why: await linkWith(ctx, provider, who, code, begun) };
    } catch (cause) {
      if (cause instanceof MailboxError) return { page, calendar, why: endOf(cause.problem) };
      console.error(`Linking a ${calendar ? "calendar" : "mailbox"} by sign-in failed: ${cause instanceof Error ? cause.name : "unknown error"}`);
      return { page, calendar, why: "failed" satisfies WhyNot };
    }
  },
});

/** Longer than an app password that works goes without a read. One that stopped has its gap read on its own (connectionStops.restored). */
const OVERLAP_MS = 60 * 60_000;

async function linkWith(ctx: ActionCtx, provider: SignInProvider, who: Linker, code: string, { codeVerifier, mailbox, startedAt }: Begun): Promise<WhyNot | null> {
  const app: StoredApp | null = await ctx.runQuery(internal.mailboxSignIn.app, { orgId: who.orgId, provider });
  const returnTo = returnAddress(provider, siteUrl());
  const secret = app && await decryptFromStorage(app.clientSecret).catch(() => null);
  if (!app || !secret || !returnTo) return "app";
  const part = partOf(provider, mailbox.calendar ? "calendar" : "mailbox"), { wire: open, who: whoSignedIn } = AT[provider];
  const given: TokenAnswer = await askGrant(part, app, secret, codeGrant(code, codeVerifier, returnTo));
  if (!given.ok) return part.refusalOf(given.error, given.text, given.numbers);
  const lacks = part.lacking?.(given);
  if (lacks) return lacks;
  if (!given.refresh) return "failed";
  if (mailbox.calendar) {
    const problem = await connectSignedIn(ctx, who, provider, { access: given.access, until: given.until, refresh: given.refresh, clientId: app.clientId })
      .catch((cause: unknown) => { if (cause instanceof ConvexError) return "changed" as const; throw cause; });
    if (problem === "changed") return "unlinked";
    return problem && (problem === "signin" ? "approval" : problem === "no_calendar" ? "no_mailbox" : problem === "unreachable" ? "busy" : problem === "app" || problem === "blocked" || problem === "api_off" ? problem : "failed");
  }
  const { address, name } = await whoSignedIn(given.access);
  if (!validAddress(address)) return "no_mailbox";
  if (mailbox.address && mailbox.address.trim().toLowerCase() !== address) return "other_mailbox";
  const wire = open({ accountId: "", address, name: who.name ?? name, token: async () => given.access });
  const places = await wire.places();
  await wire.send(testEmail(address, who.reminders));
  const kept = await ctx.runMutation(internal.ownMailbox.save, {
    orgId: who.orgId, userId: who.userId, startedAt, address, name: who.name ?? name, signIn: provider, ...(provider === "google" ? { afresh: timePlace(startedAt - OVERLAP_MS) } : {}),
    password: await encryptForStorage(given.refresh), access: { token: await encryptForStorage(given.access), until: given.until, clientId: app.clientId }, place: places.inbox, ...(places.sent ? { sent: places.sent } : {}),
  }).catch((cause: unknown) => { if (cause instanceof ConvexError) return null; throw cause; });
  return kept === null ? "unlinked" : kept.ok ? null : "ended";
}
