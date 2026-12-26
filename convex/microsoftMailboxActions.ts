"use node";
/** The requests to Microsoft behind convex/microsoftMailbox.ts: checking the workspace's app, and one member's sign-in from its first page to a linked mailbox. */
import { createHash, randomBytes } from "node:crypto";
import { ConvexError, v } from "convex/values";
import { action, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { validAddress } from "./lib/email/compose";
import { askToken, graphWire, whoSignedIn } from "./lib/email/graphWire";
import { testEmail } from "./lib/email/mailboxWire";
import { codeGrant, endOf, guidOf, homeTokenUrl, pageBefore, refusalOf, returnAddress, signInUrl, tokenUrl, type MicrosoftApp, type WhyNot } from "./lib/email/microsoft";
import { MailboxError } from "./lib/email/ownMailbox";
import { decryptFromStorage, encryptForStorage } from "./lib/tokenHelpers";
import type { Sealed } from "./lib/sealed";
import { siteUrl } from "./lib/siteUrl";

type Linker = { orgId: Id<"organizations">; userId: Id<"users">; name: string | null; reminders: boolean };
type StoredApp = MicrosoftApp & { clientSecret: Sealed };

export type AppResult = { ok: true } | { ok: false; field: "tenant" | "client" | "secret"; message: string };

/** Keep the app this install signs in to mailboxes with, once Microsoft knows it and its secret. A blank secret keeps the one Canon has. */
export const saveApp = action({
  args: { tenantId: v.string(), clientId: v.string(), clientSecret: v.string(), personal: v.boolean() },
  handler: async (ctx, args): Promise<AppResult> => {
    const who: { orgId: Id<"organizations">; userId: Id<"users">; secret: Sealed | null } = await ctx.runQuery(internal.microsoftMailbox.editor, {});
    const tenantId = guidOf(args.tenantId), clientId = guidOf(args.clientId), typed = args.clientSecret.trim();
    if (!clientId) return { ok: false, field: "client", message: "Copy the Application (client) ID from the app's Overview page. It looks like 1a2b3c4d-0000-0000-0000-000000000000." };
    if (!tenantId) return { ok: false, field: "tenant", message: "Copy the Directory (tenant) ID from the app's Overview page. It looks like 1a2b3c4d-0000-0000-0000-000000000000." };
    if (guidOf(typed)) return { ok: false, field: "secret", message: "That is the secret's ID. Copy its Value, the column beside it." };
    const secret = typed || (who.secret && await decryptFromStorage(who.secret).catch(() => null));
    if (!secret || secret.length > 500) return { ok: false, field: "secret", message: "Copy the client secret's Value. Microsoft shows it only right after you make it." };
    const sealed = await encryptForStorage(secret);
    try {
      const said = await askToken(homeTokenUrl({ tenantId }), { clientId, secret }, { grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" });
      if (!said.ok) {
        const about = `${said.numbers.join(" ")} ${said.text}`;
        if (/\b(AADSTS)?(90002|900023)\b/.test(about)) return { ok: false, field: "tenant", message: "Microsoft doesn't know this Directory (tenant) ID. Copy it again from the app's Overview page." };
        if (/\b(AADSTS)?700016\b/.test(about)) return { ok: false, field: "client", message: "Microsoft doesn't know this Application (client) ID in that directory. Copy both again from the app's Overview page." };
        if (/\b(AADSTS)?7000222\b/.test(about)) return { ok: false, field: "secret", message: "This client secret has run out. Make a new one at Microsoft and copy its Value." };
        if (/\b(AADSTS)?7000215\b/.test(about)) return { ok: false, field: "secret", message: "Microsoft refused this client secret. Copy its Value, not its Secret ID. If you left the page, make a new one." };
        if (/\b(AADSTS)?7000112\b/.test(about)) return { ok: false, field: "client", message: "This app is turned off at Microsoft. Turn it on in Entra ID, under Enterprise applications, and check again." };
        if (/\b(AADSTS)?(700025|7000216|7000218)\b/.test(about)) return { ok: false, field: "client", message: "Microsoft doesn't let this app use a client secret. Under Authentication, add the return address as Web, not as a mobile or desktop app." };
        // An app for personal accounts alone isn't given a token this way. Whether it works, the first sign-in says.
      }
    } catch (cause) {
      if (!(cause instanceof MailboxError)) throw cause;
      return { ok: false, field: "client", message: "Canon couldn't reach Microsoft at login.microsoftonline.com to check this. Try again in a minute." };
    }
    await ctx.runMutation(internal.microsoftMailbox.keepApp, { orgId: who.orgId, userId: who.userId, tenantId, clientId, clientSecret: sealed, personal: args.personal });
    return { ok: true };
  },
});

/** Start linking the caller's mailbox: Microsoft's sign-in page, for this member, this workspace and the next quarter of an hour. */
export const startLink = action({
  args: { contactId: v.optional(v.string()), dealId: v.optional(v.string()), address: v.optional(v.string()) },
  handler: async (ctx, mailbox): Promise<{ url: string }> => {
    const who: Linker = await ctx.runQuery(internal.ownMailbox.linker, {});
    const app: StoredApp | null = await ctx.runQuery(internal.microsoftMailbox.app, { orgId: who.orgId });
    if (!app) throw new ConvexError("Signing in with Microsoft isn't set up on this install yet.");
    const returnTo = returnAddress(siteUrl());
    if (!returnTo) throw new ConvexError(`Microsoft only returns people to an https address, and this install is at ${siteUrl()}. Whoever runs it has to put it behind https first.`);
    const state = randomBytes(32).toString("hex"), codeVerifier = randomBytes(48).toString("base64url");
    await ctx.runMutation(internal.microsoftMailbox.begin, { orgId: who.orgId, userId: who.userId, state, codeVerifier, mailbox });
    return { url: signInUrl(app, { state, challenge: createHash("sha256").update(codeVerifier).digest("base64url"), returnTo, ...(mailbox.address ? { address: mailbox.address } : {}) }) };
  },
});

/**
 * Finish it, in the browser session that started it (src/app/api/integrations/oauth/[provider]/route.ts). The mailbox is
 * kept only after Canon read it and sent its owner a test email from it. Answers the page to go back to, and why nothing was linked.
 */
export const finishLink = action({
  args: { state: v.string(), code: v.optional(v.string()), refused: v.optional(v.string()) },
  handler: async (ctx, { state, code, refused }): Promise<{ page: string; why: string | null }> => {
    const who: Linker = await ctx.runQuery(internal.ownMailbox.linker, {});
    const begun: { codeVerifier: string; mailbox: { contactId?: string; dealId?: string; address?: string }; startedAt: number } | null =
      await ctx.runMutation(internal.microsoftMailbox.finish, { state, orgId: who.orgId, userId: who.userId });
    if (!begun) return { page: pageBefore({}), why: "ended" satisfies WhyNot };
    const page = pageBefore(begun.mailbox);
    if (refused || !code) return { page, why: refused ?? "failed" };
    try {
      return { page, why: await linkWith(ctx, who, code, begun) };
    } catch (cause) {
      if (cause instanceof MailboxError) return { page, why: endOf(cause.problem) };
      console.error(`Linking a Microsoft mailbox failed: ${cause instanceof Error ? cause.name : "unknown error"}`);
      return { page, why: "failed" satisfies WhyNot };
    }
  },
});

async function linkWith(ctx: ActionCtx, who: Linker, code: string, { codeVerifier, mailbox, startedAt }: { codeVerifier: string; mailbox: { address?: string }; startedAt: number }): Promise<WhyNot | null> {
  const app: StoredApp | null = await ctx.runQuery(internal.microsoftMailbox.app, { orgId: who.orgId });
  const returnTo = returnAddress(siteUrl());
  const secret = app && await decryptFromStorage(app.clientSecret).catch(() => null);
  if (!app || !secret || !returnTo) return "app";
  const given = await askToken(tokenUrl(app), { clientId: app.clientId, secret }, codeGrant(code, codeVerifier, returnTo));
  if (!given.ok) return refusalOf(given.error, given.text, given.numbers);
  if (!given.refresh) return "failed";
  const { address, name } = await whoSignedIn(given.access);
  if (!validAddress(address)) return "no_mailbox";
  if (mailbox.address && mailbox.address.trim().toLowerCase() !== address) return "other_mailbox";
  const wire = graphWire({ accountId: "", address, name: who.name ?? name, token: async () => given.access });
  const places = await wire.places();
  await wire.send(testEmail(address, who.reminders));
  const kept = await ctx.runMutation(internal.ownMailbox.save, {
    orgId: who.orgId, userId: who.userId, startedAt, address, name: who.name ?? name, google: false,
    password: await encryptForStorage(given.refresh), access: { token: await encryptForStorage(given.access), until: given.until, clientId: app.clientId }, place: places.inbox, ...(places.sent ? { sent: places.sent } : {}),
  }).catch((cause: unknown) => { if (cause instanceof ConvexError) return null; throw cause; });
  return kept === null ? "unlinked" : kept.ok ? null : "ended";
}
