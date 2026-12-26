"use node";
/**
 * What reading and sending through Google's and Microsoft's own interfaces share (lib/email/gmailWire.ts, graphWire.ts),
 * for Node actions only: asking for a token, asking with one, and numbering what a folder's reads go on from.
 */
import type { MailApp, SignInPart, TokenAnswer } from "./signIn.ts";
import { MailboxError, type MailProblem } from "./ownMailbox.ts";

export const REPLY_MS = 30_000;
/** Longer where files go up, or where an answer missed leaves the sender guessing. */
export const SEND_REPLY_MS = 120_000;

/** A mailbox its owner signed in to. `token` gives the one to use, and with one that was just refused, another. */
export type SignedInBox = { accountId: string; address: string; name: string | null; token: (refused?: string) => Promise<string> };
export type Tokens = Pick<SignedInBox, "token">;

/** Ask a token endpoint. A refusal is an answer; no answer, or one that is the provider's own trouble, is "busy". */
export async function askToken(provider: { name: string }, url: string, app: { clientId: string; secret: string }, grant: Record<string, string>): Promise<TokenAnswer> {
  const busy = () => new MailboxError("busy", provider.name);
  const response = await fetch(url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(REPLY_MS),
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ client_id: app.clientId, client_secret: app.secret, ...grant }),
  }).catch(() => { throw busy(); });
  const body = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (response.ok && typeof body?.access_token === "string") {
    const seconds = Number(body.expires_in), ends = body.refresh_token_expires_in;
    return {
      ok: true, access: body.access_token, until: Date.now() + (Number.isFinite(seconds) ? seconds : 0) * 1000,
      refresh: typeof body.refresh_token === "string" ? body.refresh_token : null, scope: typeof body.scope === "string" ? body.scope : null, endsIn: typeof ends === "number" ? ends : null,
    };
  }
  if (!body || response.ok || response.status >= 500 || response.status === 429) throw busy();
  return { ok: false, error: String(body.error ?? ""), text: String(body.error_description ?? ""), numbers: (Array.isArray(body.error_codes) ? body.error_codes : []).map(Number) };
}

/** Trade a sign-in's code, or a way back in, for a token to use. */
export const askGrant = (part: SignInPart & { name: string }, app: MailApp, secret: string, grant: Record<string, string>) =>
  askToken(part, part.tokenUrl(app), { clientId: app.clientId, secret }, { ...grant, ...part.grants });

export type Ask = { method?: string; body?: BodyInit; headers?: Record<string, string>; wait?: number };

/** One request. A token refused before anything happened is replaced once; every other answer is the caller's to read. */
export async function askWith(box: Tokens, host: string, url: string, { wait = REPLY_MS, headers, ...init }: Ask = {}): Promise<Response> {
  const post = (token: string) => fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(wait), headers: { Authorization: `Bearer ${token}`, ...headers } });
  const token = await box.token();
  const first = await post(token);
  if (first.status !== 401) return first;
  await first.body?.cancel();
  const again = await post(await box.token(token));
  if (again.status === 401) throw new MailboxError("signin", host);
  return again;
}

/** A failure to get any answer, as `problem`; one already told apart stays what it is. */
export const orElse = (problem: MailProblem, host: string) => (cause: unknown): never => { throw cause instanceof MailboxError ? cause : new MailboxError(problem, host); };

/** The answers to a send that say the email stayed. After any other one it may have gone. */
export const STAYED: ReadonlySet<number> = new Set([400, 403, 404, 405, 413, 422, 429]);

/** Emails that came at once, in one second or one change, share a group: a multiple of this. */
export const GROUP = 1_000;
/** How far into its group a place is when all of the group's emails were read. */
export const WHOLE = GROUP - 1;
/** The place of each email in its folder, given its group. Within a group each has a number of its own, so a read that stops there goes on from it. */
export function placesOf(groups: readonly number[]): number[] {
  let nth = 0;
  return groups.map((group, i) => {
    nth = i && groups[i - 1] === group ? nth + 1 : 0;
    return group + (groups[i + 1] === group ? Math.min(nth, WHOLE - 1) : WHOLE);
  });
}
