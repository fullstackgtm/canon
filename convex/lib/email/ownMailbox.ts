/**
 * A person's own mailbox on a self-hosted install, linked with an app password over SMTP and IMAP, or by signing in with
 * Google or Microsoft (docs/gmail-sending.md, "On your own install"): where each provider's servers are, which way each is linked,
 * what a failure means in words, and one email as its source in the shape Canon's other mail code reads.
 *
 * Pure: no database access, no Node-only imports.
 */
import { UnipileError } from "../linkedin/unipile.ts";
import type { MailAddress, ParsedMail } from "../emailLog/mime.ts";
import { validAddress } from "./compose.ts";

/** An `emailAccounts.unipileAccountId` that is Canon's own link and not an account at Unipile. */
const OWN_PREFIX = "own-";
export const isOwnMailbox = (accountId: string) => accountId.startsWith(OWN_PREFIX);
/**
 * A mailbox that sends only what its owner writes to one person, not a module's or a sequence's emails: one linked
 * directly, and one at another host through Unipile, which doesn't say whether the unsubscribe headers reach the buyer there.
 */
export const byHandOnly = (account: { unipileAccountId: string; provider: "google" | "microsoft" | "imap" }) => isOwnMailbox(account.unipileAccountId) || account.provider === "imap";
/** The `why` in the page address after a hosted sign-in to a mailbox that is not Gmail or Outlook linked nothing. */
export const OTHER_MAILBOX = "mailbox";
export const ownMailboxId = (random: string) => `${OWN_PREFIX}${random}`;

/** Who a person can sign in with to link their mailbox (lib/email/signIn.ts), and their names, given as a failure's `host` as a mail server's is. */
export type SignInProvider = "google" | "microsoft";
export const GOOGLE = "Google", MICROSOFT = "Microsoft";

/** Who a linked mailbox was signed in to with, or null for one with an app password. Rows from before Google could be one don't say: those without a server are Microsoft's. */
export const signedInWith = (row: { signIn?: SignInProvider; imapHost?: string }): SignInProvider | null => row.signIn ?? (row.imapHost ? null : "microsoft");

export type MailServers = { imapHost: string; smtpHost: string };
export type MailPreset = MailServers & { id: string; name: string; domains: readonly string[]; mx: readonly string[]; how: string };

/** Providers Canon knows the servers of. `mx` ends the host a company's own domain gets its mail at. */
export const MAIL_PRESETS: readonly MailPreset[] = [
  { id: "google", name: "Gmail", imapHost: "imap.gmail.com", smtpHost: "smtp.gmail.com", domains: ["gmail.com", "googlemail.com"], mx: ["google.com", "googlemail.com"],
    how: "Turn on 2-Step Verification for the Google account, then make an app password at myaccount.google.com/apppasswords. A Google Workspace admin can turn app passwords off." },
  { id: "icloud", name: "iCloud Mail", imapHost: "imap.mail.me.com", smtpHost: "smtp.mail.me.com", domains: ["icloud.com", "me.com", "mac.com"], mx: ["mail.icloud.com"],
    how: "Make an app-specific password at account.apple.com, under Sign-In and Security." },
  { id: "fastmail", name: "Fastmail", imapHost: "imap.fastmail.com", smtpHost: "smtp.fastmail.com", domains: ["fastmail.com", "fastmail.fm"], mx: ["messagingengine.com"],
    how: "Make an app password in Fastmail under Settings, Privacy & Security. It needs a paid plan." },
  { id: "yahoo", name: "Yahoo Mail", imapHost: "imap.mail.yahoo.com", smtpHost: "smtp.mail.yahoo.com", domains: ["yahoo.com", "ymail.com", "rocketmail.com"], mx: ["yahoodns.net"],
    how: "Make an app password in your Yahoo account's security settings. Yahoo doesn't offer them on every account." },
  { id: "zoho", name: "Zoho Mail", imapHost: "imap.zoho.com", smtpHost: "smtp.zoho.com", domains: ["zohomail.com", "zoho.com"], mx: ["zoho.com"],
    how: "Turn on IMAP in Zoho Mail's settings and make an app password if you use two-factor sign-in. The free plan has no IMAP." },
];

const MICROSOFT_DOMAINS = /^(outlook|hotmail|live|msn)\.[a-z.]+$/;
const MICROSOFT_MX = ["outlook.com"];
/** Microsoft's clouds for the US government and for China, which have sign-in pages of their own. */
const MICROSOFT_APART_MX = ["office365.us", "partner.outlook.cn"];
const ends = (host: string, suffix: string) => host === suffix || host.endsWith(`.${suffix}`);

export type FoundServers = { kind: "preset"; preset: MailPreset } | { kind: "microsoft" } | { kind: "microsoft_apart" } | { kind: "icloud_domain" } | { kind: "unknown" };

/** Who runs an address's mail: by its domain, else by the hosts the domain gets mail at. */
export function serversFor(address: string, mxHosts: readonly string[]): FoundServers {
  const domain = address.slice(address.lastIndexOf("@") + 1).toLowerCase();
  const hosts = mxHosts.map((h) => h.toLowerCase().replace(/\.$/, ""));
  if (hosts.some((h) => MICROSOFT_APART_MX.some((s) => ends(h, s)))) return { kind: "microsoft_apart" };
  if (MICROSOFT_DOMAINS.test(domain) || hosts.some((h) => MICROSOFT_MX.some((s) => ends(h, s)))) return { kind: "microsoft" };
  const preset = MAIL_PRESETS.find((p) => p.domains.includes(domain)) ?? MAIL_PRESETS.find((p) => hosts.some((h) => p.mx.some((s) => ends(h, s))));
  // iCloud signs in with the person's Apple address, which an address at their own domain doesn't tell.
  if (preset?.id === "icloud" && !preset.domains.includes(domain)) return { kind: "icloud_domain" };
  return preset ? { kind: "preset", preset } : { kind: "unknown" };
}

const GMAIL_HOST = "imap.gmail.com";
export const isGmailHost = (imapHost: string) => imapHost === GMAIL_HOST;
/** A Google mailbox at a company's own domain, which can sign in with an app of that company. A personal one can't (lib/email/google.ts). */
export const isGoogleWorkspace = (address: string, imapHost = GMAIL_HOST) => isGmailHost(imapHost) && !MAIL_PRESETS[0].domains.includes(address.slice(address.lastIndexOf("@") + 1).toLowerCase());

/** The user names each server wants: iCloud reads with the part before the @ and sends with the whole address. */
export const imapUserOf = (address: string, imapHost: string) => (imapHost === "imap.mail.me.com" ? address.slice(0, address.lastIndexOf("@")) : address);

/** An app password as its server takes it: Google shows its 16 letters in four groups. */
export const passwordAs = (password: string, imapHost: string) => (isGmailHost(imapHost) ? password.replace(/\s+/g, "") : password.trim());

const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
/** A server's name as typed, or null when it isn't a host name (a URL, a port, a space). */
export const hostOf = (typed: string) => { const host = typed.trim().toLowerCase().replace(/\.$/, ""); return HOST.test(host) ? host : null; };

/** Hosts the person who runs the install named in CANON_MAIL_HOSTS: these may sit on its private network. */
export const allowedPrivateHosts = (setting: string | undefined) => new Set((setting ?? "").split(",").flatMap((h) => hostOf(h) ?? []));

/** What stopped a mailbox. `unconfirmed` alone may have sent the email. */
export type MailProblem = "auth" | "locked" | "unreachable" | "secure" | "private_host" | "recipient" | "limit" | "too_large" | "refused" | "inbox" | "no_folder" | "no_file" | "unconfirmed"
  // Only a mailbox signed in to with Google or Microsoft (lib/email/signIn.ts).
  | "signin" | "app" | "api_off" | "blocked" | "no_mailbox" | "busy";
const STATUS: Record<MailProblem, number> = {
  auth: 401, locked: 401, unreachable: 503, secure: 503, private_host: 400, recipient: 422, limit: 429, too_large: 413, refused: 422, inbox: 503, no_folder: 404, no_file: 404, unconfirmed: 504,
  signin: 401, app: 401, api_off: 403, blocked: 403, no_mailbox: 403, busy: 503,
};

/** Problems that last until a person does something: the mailbox says so at once, and is asked about seldom. */
const NEEDS_PERSON: ReadonlySet<MailProblem> = new Set(["auth", "locked", "signin", "app", "api_off", "blocked", "no_mailbox"]);
export const needsPerson = (problem: MailProblem) => NEEDS_PERSON.has(problem);

export type AdminFix = "app" | "blocked";
/** What linking again can't mend, because it goes through the same app: whoever manages integrations enters that anew, or someone changes a setting at Google or Microsoft. */
export const adminFixOf = (problem: MailProblem): AdminFix | undefined => (problem === "app" ? "app" : problem === "blocked" || problem === "api_off" ? "blocked" : undefined);
/** The same for one reader: `app` is theirs to enter, `admin` is for someone else to. Null: linking again may help. */
export const fixFor = (account: { adminFix?: AdminFix }, manages: boolean): AdminFix | "admin" | null => (account.adminFix === "app" && !manages ? "admin" : account.adminFix ?? null);

/** A failure in words that say what to do. A mail server's own text is never shown or kept. */
export function problemText(problem: MailProblem, host: string): string {
  switch (problem) {
    case "auth": return `${host} refused the password. Make a new app password and use that, not the one you sign in with.`;
    case "locked": return "Canon can't read the sign-in it kept for this mailbox. Link the mailbox again.";
    case "unreachable": return `Canon couldn't reach ${host}. Check the server name. Many hosting companies block outgoing mail ports: ask yours to open 465 or 587, and 993.`;
    case "secure": return `${host} didn't offer a connection Canon can trust. Its certificate must be valid for that name.`;
    case "private_host": return `${host} is on this install's private network. Whoever runs the install can allow it by adding it to CANON_MAIL_HOSTS.`;
    case "recipient": return "Your mail server refused an address on this email. Nothing was sent, to anyone. Check the addresses.";
    case "limit": return "Your mail server is limiting this mailbox. Nothing was sent; try again later.";
    case "too_large": return "Your mail server says this email is too large. Nothing was sent. Send the files as a link instead.";
    case "refused": return "Your mail server refused the email. Nothing was sent.";
    case "inbox": return `Canon signed in to ${host} but couldn't open the inbox. Check that IMAP is turned on for this mailbox.`;
    case "no_folder": return "This mailbox has no Drafts folder Canon can find. Nothing was saved.";
    case "no_file": return "A file on this email is no longer stored. Attach it again. Nothing was sent.";
    case "unconfirmed": return "Your mail server didn't confirm this email, so it may have gone out. Look in your Sent folder before you write again.";
    case "signin": return `${host} no longer lets Canon in to this mailbox. Link it again by signing in with ${host}.`;
    case "app": return `${host} no longer accepts this install's app${host === GOOGLE ? ": it was deleted, or its client secret was replaced" : ", often because its client secret ran out"}. An admin enters a new one in Canon, under Integrations, Your mailbox. ${host === GOOGLE ? "With a new secret for the same app, nobody" : "Nobody"} has to link again.`;
    case "api_off": return "The Gmail API is turned off for this install's app at Google. Whoever set the app up opens its project in Google Cloud and turns on the Gmail API.";
    case "blocked": return host === GOOGLE ? "Your organisation's Google Workspace settings block Canon from this mailbox. Ask your Google Workspace administrator to trust the app, in the Admin console under Security, API controls."
      : "Your organisation's Microsoft 365 settings block Canon from this mailbox. Ask your Microsoft 365 administrator to allow the app.";
    case "no_mailbox": return host === GOOGLE ? "Gmail isn't turned on for this Google account. Sign in with the account your mail is in." : "This Microsoft account has no Outlook mailbox Canon can use. Sign in with the account your mail is in.";
    case "busy": return `${host} didn't answer Canon, or asked it to wait.`;
  }
}

/** A failure of a person's own mailbox, read by the callers that read Unipile's: its status says whether to retry. */
export class MailboxError extends UnipileError {
  readonly problem: MailProblem;
  readonly host: string;
  constructor(problem: MailProblem, host: string) {
    super(STATUS[problem], `mailbox/${problem}`);
    this.name = "MailboxError";
    this.problem = problem;
    this.host = host;
    this.message = problemText(problem, host);
  }
}

/** What a failed SMTP or IMAP step means. `handed`: the email's text was on its way when it failed. */
export function problemOf(cause: unknown, step: "smtp" | "imap", handed = false): MailProblem {
  const e = (cause ?? {}) as { code?: unknown; message?: unknown; responseCode?: unknown; authenticationFailed?: unknown; command?: unknown };
  const code = typeof e.code === "string" ? e.code : "";
  const reply = typeof e.responseCode === "number" && e.responseCode >= 400 ? e.responseCode : null;
  // nodemailer compares the size the server allows before it sends. 552 is also how Gmail blocks an email for what is in it (5.7.0).
  if ((code === "EMESSAGE" && reply === null && !handed) || (step === "smtp" && reply === 552 && !/\b5\.7\./.test(String(e.message)))) return "too_large";
  // An answer to the text itself says it was refused. No answer leaves it open.
  if (handed) return reply === null ? "unconfirmed" : reply < 500 ? "limit" : "refused";
  if (e.authenticationFailed === true || code === "EAUTH" || reply === 535 || reply === 534) return "auth";
  if (/CERT|SELF_SIGNED|UNABLE_TO|ERR_TLS|ERR_SSL|ETLS|EPROTO/.test(code)) return "secure";
  // nodemailer replaces a TLS failure's code with its own, and a dropped connection's too.
  if (code === "ESOCKET" && /certificate|altnames|ssl routines/i.test(String(e.message))) return "secure";
  if (step === "smtp" && reply !== null) {
    if (reply < 500) return "limit";
    return code === "EENVELOPE" && e.command === "RCPT TO" ? "recipient" : "refused";
  }
  return "unreachable";
}

/** The Message-ID Canon gives an email it sends, which is also how it knows the email again. */
export const canonMessageId = (key: string, address: string) => `canon-${key}@${address.slice(address.lastIndexOf("@") + 1)}`;

/** The key of the send an id of Canon's names. A thread that was gone starts a new one under the same key (emailActions). */
export const sendKeyOf = (canonId: string) => /^canon-([^@]+?)(?::new)?@/.exec(canonId)?.[1] ?? "";

/** The header that repeats the id Canon gave an email, for Google, which may give it a Message-ID of its own as it goes (lib/email/gmailWire.ts). */
export const CANON_ID_HEADER = "x-canon-id";
/** The id Canon gave an email it sent: its Message-ID, unless the mailbox gave it another. Null for an email Canon didn't send. */
export const canonIdOf = (mail: ParsedMail) => [mail.messageId, mail.headers.get(CANON_ID_HEADER)?.trim()].find((id) => id && /^canon-/.test(id)) ?? null;

/** Why the link form can't be tried yet, and beside which field to say it. */
export function linkProblem(form: { address: string; password: string }): { field: "address" | "password"; message: string } | null {
  if (!validAddress(form.address)) return { field: "address", message: "Enter the mailbox's full email address." };
  if (!form.password.trim()) return { field: "password", message: "Enter the app password." };
  if (form.password.length > 500 || /[\r\n\0]/.test(form.password)) return { field: "password", message: "That isn't an app password." };
  return null;
}

/** The header on a notice Canon sends a person from their own mailbox (ownMailboxActions.sendNotice). */
export const NOTICE_HEADER = "x-canon-notice";

/** Canon's own notice to the mailbox's owner: no email of theirs, so nothing that reads the mailbox sees it. A server may drop the header, so its Message-ID counts too. Anyone can write either, so only the mailbox's own mail counts. */
export const isCanonNotice = (mail: ParsedMail, inbox: string) => (mail.headers.has(NOTICE_HEADER) || /^canon-notice-/.test(canonIdOf(mail) ?? "")) && mail.from?.email === inbox.toLowerCase();

export type MailRole = "inbox" | "sent" | "drafts" | "trash" | "spam";
const attendee = (a: MailAddress) => ({ identifier: a.email, ...(a.name ? { display_name: a.name } : {}) });

/**
 * One email from its source, as Unipile's API gives one, so replies (lib/linkedin/inbound.ts emailReplyOf) and
 * conversation intake (lib/conversations/email.ts intakeMailOf) read it as they read the hosted app's. `at` is when
 * the server took it in. A bounce notice keeps its address and status in a part the text leaves out: `source` adds them.
 */
export function rawMailOf(mail: ParsedMail, read: { accountId: string; inbox: string; id: string; at: number; role: MailRole; source: string; attachments?: Array<{ name: string; mime: string; cid?: string; inline?: boolean }> }) {
  const messageId = mail.messageId ?? read.id;
  const canonId = canonIdOf(mail);
  const byCanon = canonId !== null && !canonId.startsWith("canon-draft-") && mail.from?.email === read.inbox.toLowerCase();
  const report = /^multipart\/report/i.test(mail.headers.get("content-type") ?? "")
    ? [...read.source.matchAll(/^(?:Final-Recipient|Original-Recipient|Status|Diagnostic-Code):[^\r\n]*/gim)].slice(0, 6).map((m) => m[0]).join("\n") : "";
  return {
    id: read.id,
    account_id: read.accountId,
    message_id: messageId,
    // What a send from Canon kept as its provider's id (ownMailboxActions.send).
    provider_id: messageId,
    date: new Date(read.at).toISOString(),
    from_attendee: mail.from ? attendee(mail.from) : null,
    to_attendees: mail.to.slice(0, 50).map(attendee),
    cc_attendees: mail.cc.slice(0, 50).map(attendee),
    headers: ["list-unsubscribe", "list-id", "precedence", "auto-submitted", "x-autoreply", "x-autorespond", "in-reply-to", "references"].flatMap((name) => { const value = mail.headers.get(name); return value ? [{ name, value }] : []; }),
    subject: mail.subject,
    body_plain: `${report ? `${report}\n\n` : ""}${mail.text}`.slice(0, 50_000),
    ...(read.attachments ? { attachments: read.attachments } : {}),
    role: read.role,
    folders: [read.role.toUpperCase()],
    in_reply_to: mail.inReplyTo ? { message_id: mail.inReplyTo } : null,
    // Sent from Canon, so already on the timeline. Anyone can write such an id, so only the mailbox's own mail counts.
    // A draft Canon saved is the person's to send.
    origin: byCanon ? "unipile" : "external",
    canon_id: byCanon ? canonId : null,
  };
}
