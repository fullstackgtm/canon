/**
 * Signing in to a person's own mailbox on a self-hosted install, with the app whoever runs it registered at Google or
 * Microsoft (docs/gmail-sending.md, "Signing in with Google or Microsoft"). This is the part both share: what a sign-in
 * asks for, how it ends and the words for it. lib/email/google.ts and lib/email/microsoft.ts are each one's own part.
 * A person's calendar (docs/calendar-meetings.md, "Signing in") goes through the same app and the same return address, in
 * a sign-in of its own with its own permission.
 *
 * Pure: no database access, no Node-only imports.
 */
import { calendarProblemOf, hostedEndText, signInProblemText } from "../calendar/problems.ts";
import { google, googleCalendar } from "./google.ts";
import { microsoft, microsoftCalendar } from "./microsoft.ts";
import { GOOGLE, MICROSOFT, problemText, type MailProblem, type SignInProvider } from "./ownMailbox.ts";

export const SIGN_IN_PROVIDERS = ["google", "microsoft"] as const satisfies readonly SignInProvider[];

/** An install's app: what its registration page calls the client id, and at Microsoft the directory it is in. `personal`: any Microsoft account may sign in with it, outlook.com's too. */
export type MailApp = { clientId: string; tenantId?: string; personal?: boolean };

/** What a token endpoint gave. `scope`: what the person allowed, where it says so. `endsIn`: how many seconds the way back in lasts, where that is fixed. */
export type Granted = { ok: true; access: string; until: number; refresh: string | null; scope: string | null; endsIn: number | null };
export type Refused = { ok: false; error: string; text: string; numbers: number[] };
export type TokenAnswer = Granted | Refused;

/** Why a sign-in ended without a linked mailbox or a connected calendar: what stopped the mailbox itself, or the sign-in. */
export type SignInEnd = "declined" | "partly" | "approval" | "account" | "return_address" | "short" | "ended" | "other_mailbox" | "unlinked" | "test" | "failed";
const MAILBOX_ENDS = ["app", "api_off", "blocked", "no_mailbox", "busy"] as const satisfies readonly MailProblem[];
export type WhyNot = SignInEnd | (typeof MAILBOX_ENDS)[number];

/** One provider's part. */
export type SignInPart = {
  /** Whether it returns people to an install at this address. */
  returns: (site: URL) => boolean;
  authorizeUrl: (app: MailApp) => string;
  tokenUrl: (app: MailApp) => string;
  scopes: readonly string[];
  /** What its sign-in page is asked beside the protocol's own. `address`: the mailbox to link again. */
  asks: (address?: string) => Record<string, string>;
  /** What a grant is asked with beside the protocol's own. */
  grants?: Record<string, string>;
  /** What an error of its sign-in or token endpoint means. */
  refusalOf: (error: string, text: string, numbers?: readonly number[]) => WhyNot;
  /** Why what it gave can't hold up a mailbox, if it can't. */
  lacking?: (given: Granted) => WhyNot | null;
  words: Partial<Record<SignInEnd, string>>;
};

export const SIGN_IN: Record<SignInProvider, SignInPart & { name: string }> = { google: { ...google, name: GOOGLE }, microsoft: { ...microsoft, name: MICROSOFT } };

/** What is signed in to. */
export type Opens = "mailbox" | "calendar";
const PARTS = { mailbox: SIGN_IN, calendar: { google: { ...googleCalendar, name: GOOGLE }, microsoft: { ...microsoftCalendar, name: MICROSOFT } } } as const;
export const partOf = (provider: SignInProvider, opens: Opens): SignInPart & { name: string } => PARTS[opens][provider];

export const returnPath = (provider: SignInProvider) => `/api/integrations/oauth/${provider}`;
/** The address a provider returns people to. Null for an install at an address it won't take. */
export function returnAddress(provider: SignInProvider, site: string): string | null {
  try {
    const url = new URL(site);
    return SIGN_IN[provider].returns(url) ? `${url.origin}${returnPath(provider)}` : null;
  } catch {
    return null;
  }
}

/** The provider's sign-in page. `address`: the mailbox to link again, which it then offers. */
export function signInUrl(provider: SignInProvider, app: MailApp, ask: { state: string; challenge: string; returnTo: string; address?: string }, opens: Opens = "mailbox"): string {
  const part = partOf(provider, opens);
  const url = new URL(part.authorizeUrl(app));
  url.search = new URLSearchParams({
    client_id: app.clientId, response_type: "code", redirect_uri: ask.returnTo, scope: part.scopes.join(" "), state: ask.state,
    code_challenge: ask.challenge, code_challenge_method: "S256", ...(ask.address ? { login_hint: ask.address } : {}), ...part.asks(ask.address),
  }).toString();
  return url.href;
}

export const codeGrant = (code: string, verifier: string, returnTo: string) => ({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: returnTo });
export const renewGrant = (refreshToken: string) => ({ grant_type: "refresh_token", refresh_token: refreshToken });

const ENDS = (name: string): Record<SignInEnd, string> => ({
  declined: `You didn't give Canon permission at ${name}, so nothing was linked. Sign in again and accept.`,
  partly: `You left out one of the permissions Canon asks for, so nothing was linked. Sign in again and tick both: one reads your mail, the other sends it.`,
  approval: `Your organisation wants an administrator to approve Canon first. Then sign in again.`,
  account: `That account can't use this install's app at ${name}. Sign in with your work account.`,
  return_address: `${name} doesn't know this install's return address. Whoever set this up has to add it to the app at ${name} exactly as Canon shows it.`,
  short: `${name} would end this sign-in after a few days, so nothing was linked.`,
  ended: "That sign-in had ended, or was started by someone else or in another workspace. Start it again from here.",
  other_mailbox: `You signed in to a different mailbox than the one you're linking again. Choose the same address at ${name}, or link the other one as a new mailbox.`,
  unlinked: "This mailbox was unlinked while you were signing in, so it stays unlinked. Link it again if you want it.",
  test: `${name} didn't confirm Canon's test email, so nothing was linked. Try again in a minute.`,
  failed: `The sign-in at ${name} didn't finish, so nothing was linked. Try again.`,
});

/** The same for a calendar. */
const CALENDAR_ENDS = (name: string): Record<SignInEnd, string> => ({
  ...ENDS(name),
  declined: `You didn't let Canon read your calendar at ${name}, so it isn't connected. Email isn't affected. Sign in again and accept.`,
  partly: `${name} didn't give Canon the permission to read your calendar, so it isn't connected. Email isn't affected. Sign in again and accept.`,
  approval: `Your organisation wants an administrator to allow this first, so your calendar isn't connected. Email isn't affected.`,
  short: `${name} would end this sign-in after a few days, so your calendar isn't connected.`,
  unlinked: "Your calendar was changed or disconnected while you were signing in, so it was left as it is. Sign in again if you want it.",
  failed: `The sign-in at ${name} didn't finish, so your calendar isn't connected. Try again.`,
});

/** The `why` in the address of the page a sign-in returns to. */
export const whyParam = (provider: SignInProvider, why: string) => `${provider}.${why}`;
/** What it says; an unknown one is a plain failure. */
export function whyNotLinked(param: string, opens: Opens = "mailbox"): string {
  const [from, why] = param.split(".");
  const provider = SIGN_IN_PROVIDERS.find((p) => p === from);
  if (!provider) return opens === "calendar" ? "Your calendar wasn't connected. Try again." : "The mailbox wasn't linked. Try again.";
  if (why === "hosted" && opens === "calendar") return hostedEndText(provider);
  const { name, words } = partOf(provider, opens), ends = { ...(opens === "calendar" ? CALENDAR_ENDS : ENDS)(name), ...words };
  const problem = MAILBOX_ENDS.find((p) => p === why);
  return problem ? (opens === "calendar" ? signInProblemText(calendarProblemOf(problem), provider) : problemText(problem, name)) : Object.hasOwn(ends, why) ? ends[why as SignInEnd] : ends.failed;
}

/** The failure of a mailbox while it was being linked, as the reason to give. */
export const endOf = (problem: MailProblem): WhyNot => MAILBOX_ENDS.find((p) => p === problem) ?? (problem === "unconfirmed" ? "test" : problem === "signin" ? "approval" : "failed");

/** What a refusal to renew a link means: what its owner, or whoever runs the install, does about it. */
export function renewalProblem(provider: SignInProvider, { error, text, numbers }: Refused): MailProblem {
  const why = SIGN_IN[provider].refusalOf(error, text, numbers);
  return why === "app" || why === "blocked" || why === "busy" ? why : "signin";
}

/** Where a person was when they started to sign in. */
export const pageBefore = ({ contactId, dealId, calendar }: { contactId?: string; dealId?: string; calendar?: boolean }) =>
  `/dashboard/${calendar ? "integrations/calendar" : dealId ? `records/deal/${encodeURIComponent(dealId)}` : contactId ? `records/contact/${encodeURIComponent(contactId)}` : "integrations/gmail"}`;
