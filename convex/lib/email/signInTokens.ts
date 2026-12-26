"use node";
/**
 * The tokens of a mailbox or a calendar its owner signed in to with Google or Microsoft (lib/email/signIn.ts), for Node
 * actions only: the one stored while it lasts, else a new one. What a provider gives is stored before it is used, so the
 * way back in is never lost with a run that died.
 */
import type { StoredApp } from "./signInApp.ts";
import type { Sealed } from "../sealed.ts";
import { decryptFromStorage, encryptForStorage } from "../tokenHelpers.ts";
import { MailboxError, type SignInProvider } from "./ownMailbox.ts";
import { partOf, renewalProblem, renewGrant, type Opens } from "./signIn.ts";
import { askGrant } from "./signInWire.ts";

/** Renew a token this long before it ends, so one in use doesn't run out on the way. */
const RENEW_BEFORE_MS = 5 * 60_000;
/** How long another read that renewed at the same time may take to store what it was given, looked for three times. */
const OVERLAP_MS = 2_000;
const OVERLAP_LOOKS = 3;

export type Access = { token: Sealed; until: number; clientId: string };
/** What is stored of a sign-in. `access`: only one the workspace's `app` of now was given. */
export type SignedIn = { refresh: Sealed; access: Access | null; app: StoredApp | null };

/** A stored credential in the clear, or "locked": encrypted with a key this install no longer has, or it has none now. */
export async function unlocked(stored: Sealed, host: string): Promise<string> {
  const clear = process.env.TOKEN_ENCRYPTION_KEY?.trim() ? await decryptFromStorage(stored).catch(() => null) : null;
  if (clear === null) throw new MailboxError("locked", host);
  return clear;
}

/** What gives the token to use, and with one that was just refused, another. `again`: the sign-in as it is now, or null once it was ended or made anew. `keep`: store what the provider gave; false as for null. */
export function signInTokens(
  provider: SignInProvider, opens: Opens, signedIn: SignedIn,
  { again, keep }: { again: () => Promise<SignedIn | null>; keep: (given: { access: Access; refresh?: Sealed }) => Promise<boolean> },
): (refused?: string) => Promise<string> {
  // Each asks for its own permissions again: a mailbox's would not open the calendar.
  const part = partOf(provider, opens), { name: host } = part;
  let now = signedIn;
  let inUse: string | null = null;
  const live = async (refused?: string) => {
    if (!now.access || now.access.until - RENEW_BEFORE_MS <= Date.now()) return null;
    const token = await unlocked(now.access.token, host);
    return token === refused ? null : token;
  };
  const reread = async () => {
    const row = await again();
    if (!row) throw new MailboxError("signin", host);
    return row;
  };
  const renew = async (retry: boolean): Promise<string> => {
    const { app, refresh } = now;
    if (!app) throw new MailboxError("app", host);
    const given = await askGrant(part, app, await unlocked(app.clientSecret, host), renewGrant(await unlocked(refresh, host)));
    if (!given.ok) {
      const problem = renewalProblem(provider, given);
      if (problem !== "signin" || !retry) throw new MailboxError(problem, host);
      // Another read may have traded this token for the next one.
      for (let looks = 0; looks < OVERLAP_LOOKS && now.refresh === refresh; looks++) {
        await new Promise((resolve) => setTimeout(resolve, OVERLAP_MS));
        now = await reread();
      }
      if (now.refresh === refresh) throw new MailboxError(problem, host);
      return await live() ?? renew(false);
    }
    const stored = await keep({ access: { token: await encryptForStorage(given.access), until: given.until, clientId: app.clientId }, ...(given.refresh ? { refresh: await encryptForStorage(given.refresh) } : {}) });
    if (!stored) throw new MailboxError("signin", host);
    now = await reread();
    if (now.app?.clientId !== app.clientId) throw new MailboxError("app", host);
    return given.access;
  };
  return async (refused) => {
    if (inUse && !refused) return inUse;
    return inUse = await live(refused) ?? await renew(true);
  };
}
