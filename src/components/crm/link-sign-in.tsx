"use client";

import { useId, useState, type ReactNode } from "react";
import { useQuery } from "convex/react";
import { Loader2, LogIn } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { CopyButton } from "@/components/shell/copy-button";
import { useNoticeEmail } from "@/components/shell/email-switch";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { viewerToast } from "@/lib/viewer-toast";
import { GOOGLE, MICROSOFT, OTHER_MAILBOX, type SignInProvider } from "../../../convex/lib/email/ownMailbox";
import { whyNotLinked } from "../../../convex/lib/email/signIn";

type Place = { contactId?: string; dealId?: string };

const NAME = { google: GOOGLE, microsoft: MICROSOFT } as const;

/** Go to the provider's sign-in for the person's own mailbox, or their calendar (convex/mailboxSignInActions.ts startLink), and come back: for a mailbox to this page, for a calendar to its own. */
export function useMailboxSignIn({ contactId, dealId, calendar }: Place & { calendar?: boolean } = {}) {
  const { busy, run } = useViewerTask();
  const signIn = (provider: SignInProvider, address?: string) => void run(
    (client) => client.action(api.mailboxSignInActions.startLink, { provider, ...(contactId ? { contactId } : {}), ...(dealId ? { dealId } : {}), ...(address ? { address } : {}), ...(calendar ? { calendar } : {}) }),
    ({ url }) => { window.location.assign(url); },
  );
  return { busy, signIn };
}

const OTHER_NOT_LINKED = "The mailbox wasn't linked. Use an app password and not the one you sign in with, your whole email address, and check that IMAP is turned on in your mailbox's settings. Then link it again. You can also write from your own mail program until it works.";

/** Why the sign-in the person just came back from linked nothing. It stays until they leave the page. */
export function NotLinked({ why, calendar }: { why: string | null; calendar?: boolean }) {
  return why ? <p role="alert" className="max-w-xl border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-foreground" data-testid={calendar ? "calendar-not-connected" : "mailbox-not-linked"}>{why === OTHER_MAILBOX ? OTHER_NOT_LINKED : whyNotLinked(why, calendar ? "calendar" : "mailbox")}</p> : null;
}

const list = (names: string[]) => new Intl.ListFormat("en", { type: "disjunction" }).format(names);

const MAILBOXES = { google: "Google Workspace", microsoft: "Outlook and Microsoft 365" } as const;

/** Whose mailboxes the install's app opens. */
const worksWith = (provider: SignInProvider, personal: boolean) => (provider === "google" ? "Works with your company’s Google Workspace addresses. A personal gmail.com address links with an app password."
  : personal ? "Works with Microsoft 365 work and school addresses, and personal ones like outlook.com and hotmail.com." : "Works with your organization’s Microsoft 365 addresses. Personal ones like outlook.com aren’t turned on here.");

/** Link a mailbox on the person's own install by signing in: one button once the install has its app at the provider, else the way to set that up or who can. */
export function LinkSignIn({ provider, title = MAILBOXES[provider], address, ...place }: Place & { provider: SignInProvider; title?: string; /** The mailbox to link again, or that an app password didn't link. */ address?: string }) {
  const setup = useQuery(api.mailboxSignIn.setup, { provider });
  const { busy, signIn } = useMailboxSignIn(place);
  const [editing, setEditing] = useState(false);
  const reminders = useNoticeEmail()?.through === null;
  if (!setup) return null;
  const { app } = setup, name = NAME[provider];
  return (
    <section aria-label={title} className="max-w-xl space-y-3 text-foreground" data-testid={`link-${provider}`}>
      <h3 className="text-sm font-medium">{title}</h3>
      {setup.ready ? (
        <>
          <p className="text-sm text-muted-foreground">{worksWith(provider, setup.personal)}</p>
          <Button type="button" size="sm" disabled={busy} onClick={() => signIn(provider, address)}>
            {busy ? <Loader2 className="animate-spin" /> : <LogIn />} {address ? `Sign in to ${address}` : `Sign in with ${name}`}
          </Button>
          <p className="text-xs text-muted-foreground">
            You sign in at {name}, so Canon never sees your password. {provider === "google" && <>Google asks you to let Canon read your mail, and keep drafts and send. Tick both. Canon can’t delete mail or change your settings with them. </>}It sends you one test email before it links the mailbox, reads new mail in your inbox to tell you who answered, {reminders && <>sends you your own reminders from it, such as tasks due that day, which you can turn off in My work, </>}and forgets its access when you unlink.
          </p>
          <Trouble provider={provider} />
          {app && !editing && <button type="button" className="text-sm underline underline-offset-2" onClick={() => setEditing(true)}>Change this install&apos;s {name} app</button>}
        </>
      ) : app ? (
        <>
          <p className="text-sm text-muted-foreground">{provider === "google"
            ? "For when your Google Workspace admin turned app passwords off, or this install’s host blocks mail ports. You register an app at Google once, for free, in about ten minutes. After that everyone at your company links a mailbox with one button. For a personal gmail.com address, use an app password."
            : "Microsoft lets people in only through an app you register there once, for free. It takes about ten minutes. After that everyone here links a mailbox with one button."}</p>
          {!editing && <Button type="button" size="sm" variant={provider === "google" && !address ? "outline" : "default"} onClick={() => setEditing(true)}>Set up sign-in with {name}</Button>}
        </>
      ) : (
        <p className="text-sm text-muted-foreground">To {provider === "google" ? "link one here without an app password" : "link one here"}, ask {setup.fixers.length ? list(setup.fixers) : "an admin"} to set up sign-in with {name} on this page.</p>
      )}
      {app && editing && <AppForm key={app.clientId} provider={provider} app={app} ready={setup.ready} personal={setup.personal} onDone={() => setEditing(false)} />}
    </section>
  );
}

/**
 * Connect the person's calendar on their own install by signing in: one button once the install has its app at the
 * provider, else the way to set that up or who can. `children`: the other way, its private link. The hosted app has
 * a sign-in of its own, once it is turned on there.
 */
export function CalendarSignIn({ provider, address, children }: { provider: SignInProvider; address?: string; children: ReactNode }) {
  const setup = useQuery(api.mailboxSignIn.setup, { provider });
  const { busy, signIn } = useMailboxSignIn({ calendar: true });
  const [editing, setEditing] = useState(false);
  if (setup === undefined) return null;
  if (!setup) return <HostedCalendarSignIn provider={provider}>{children}</HostedCalendarSignIn>;
  const { app } = setup, name = NAME[provider], google = provider === "google";
  return (
    <div className="mt-4 space-y-4" data-testid={`calendar-${provider}`}>
      {setup.ready ? (
        <section aria-label={`Sign in with ${name}`} className="max-w-xl space-y-3">
          <Button type="button" disabled={busy} onClick={() => signIn(provider, address)}>{busy ? <Loader2 className="animate-spin" /> : <LogIn />} Sign in with {name}</Button>
          <p className="text-sm text-muted-foreground">You sign in at {name}, and there is nothing to copy. Canon sees when your meetings are and who is on them, and can’t change anything. {google ? "Works with your company’s Google Workspace accounts." : setup.personal ? "Works with Microsoft 365 work and school accounts, and personal ones." : "Works with your organization’s Microsoft 365 accounts."} Your mailbox is linked apart from this, and one works without the other.</p>
          <Trouble provider={provider} calendar />
          {app && !editing && <details className="text-sm">
            <summary className="cursor-pointer text-muted-foreground">Was this install’s app made before Canon could read calendars?</summary>
            <p className="mt-2 text-muted-foreground">{google ? <>Open its project in Google Cloud and press <b>Enable</b> for the <Out href={CALENDAR_API}>Google Calendar API</Out>. If your Google Workspace administrator allowed the app only certain access, they add reading Calendar events. </>
              : <>Open it in <Out href={ENTRA_APPS}>App registrations in Microsoft Entra</Out>. Under <b>API permissions</b>, press <b>Add a permission</b>, <b>Microsoft Graph</b>, <b>Delegated permissions</b>, tick <b>Calendars.ReadBasic</b>, and press <b>Grant admin consent</b>. </>}Nothing changes in Canon, and nobody links their mailbox again.</p>
            <button type="button" className="mt-2 underline underline-offset-2" onClick={() => setEditing(true)}>Change this install&apos;s {name} app</button>
          </details>}
        </section>
      ) : app ? (
        !editing && <div className="max-w-xl space-y-2 text-sm">
          <p className="text-muted-foreground">Or let everyone here sign in instead of copying a link. You register an app at {name} once, for free, in about ten minutes.{!google && " Then Outlook also says who is invited."}</p>
          <Button type="button" size="sm" variant="outline" onClick={() => setEditing(true)}>Set up sign-in with {name}</Button>
        </div>
      ) : <p className="max-w-xl text-sm text-muted-foreground">{setup.fixers.length ? list(setup.fixers) : "An admin"} can set up sign-in with {name} on this page. Then you need no link.</p>}
      {app && editing && <AppForm key={app.clientId} provider={provider} app={app} ready={setup.ready} personal={setup.personal} onDone={() => setEditing(false)} />}
      {setup.ready ? <details className="text-sm"><summary className="cursor-pointer text-muted-foreground">Paste a private link instead</summary>{children}</details> : children}
    </div>
  );
}

/** Go to Google's or Microsoft's login for the person's calendar on the hosted app (convex/hostedCalendar.ts), and come back to its page. */
function useHostedCalendar() {
  const setup = useQuery(api.hostedCalendar.setup);
  const { busy, run } = useViewerTask();
  const signIn = (provider: SignInProvider) => void run((client) => client.action(api.hostedCalendar.start, { provider }), ({ url }) => { window.location.assign(url); });
  return { setup, busy, signIn };
}

function HostedCalendarSignIn({ provider, children }: { provider: SignInProvider; children: ReactNode }) {
  const { setup, busy, signIn } = useHostedCalendar(), name = NAME[provider];
  if (setup === undefined) return null;
  if (!setup) return children;
  return (
    <div className="mt-4 space-y-4" data-testid={`calendar-${provider}`}>
      <section aria-label={`Sign in with ${name}`} className="max-w-xl space-y-3">
        <Button type="button" disabled={busy} onClick={() => signIn(provider)}>{busy ? <Loader2 className="animate-spin" /> : <LogIn />} Sign in with {name}</Button>
        <p className="text-sm text-muted-foreground">You sign in at {name} through Unipile, the service Canon reads calendars with, and there is nothing to copy. {provider === "google" && "If Google shows a box for your calendar, tick it. "}Canon sees when your events are, what they are called and who is on them. It can’t change anything, and private events are only counted. Your mailbox is linked apart from this, and one works without the other.</p>
        <p className="text-sm text-muted-foreground">Does {name} ask for an administrator’s approval? Your {provider === "google" ? "Google Workspace" : "Microsoft 365"} administrator has to allow it once. Until then your private link works.</p>
      </section>
      <details className="text-sm"><summary className="cursor-pointer text-muted-foreground">Paste a private link instead</summary>{children}</details>
    </div>
  );
}

/** How the sign-in on the hosted app they started last goes: its answer comes to Canon, not to this page. `returned`: they just came back from it. */
export function HostedCalendarNews({ returned }: { returned: boolean }) {
  const { setup } = useHostedCalendar();
  const connected = useQuery(api.calendarFeeds.mine)?.calendar;
  // One that is connected went on as it was: only who just tried hears of it.
  if (setup?.problem && (returned || connected === null)) return <p role="alert" className="mb-6 max-w-xl border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm" data-testid="calendar-not-connected">{setup.problem}</p>;
  if (!setup?.pending || !returned) return null;
  return <p role="status" className="mb-6 flex max-w-xl items-center gap-2 border border-border bg-muted/30 px-4 py-3 text-sm" data-testid="calendar-pending"><Loader2 className="size-4 shrink-0 animate-spin" /> Canon is reading your calendar for the first time. It shows here by itself, usually within a minute. If it doesn’t, sign in again.</p>;
}

/** Whose sign-in brings in the calendar beside this mailbox. An app password opens one that has none. */
export const calendarSignInOf = (mailbox: { signIn?: SignInProvider | null; own?: boolean; provider: string }): SignInProvider | null =>
  mailbox.signIn ?? (!mailbox.own && (mailbox.provider === "google" || mailbox.provider === "microsoft") ? mailbox.provider : null);

/** Bring in the calendar beside a mailbox they signed in to, once: nothing when a calendar is connected, or none can be this way. */
export function OfferCalendar({ provider, address }: { provider: SignInProvider; address: string }) {
  const own = useQuery(api.mailboxSignIn.setup, { provider });
  const calendar = useQuery(api.calendarFeeds.mine);
  const direct = useMailboxSignIn({ calendar: true }), hosted = useHostedCalendar();
  if (!(own?.ready || (own === null && hosted.setup)) || calendar?.calendar !== null) return null;
  const { busy, signIn } = own ? direct : hosted;
  return (
    <section aria-label="Your calendar" className="mb-4 flex flex-wrap items-center justify-between gap-3 border border-border bg-muted/30 px-4 py-3 text-sm" data-testid="offer-calendar">
      <p className="min-w-0 flex-1 basis-60">Bring in your calendar too: your buyer meetings show on Home, and you can offer times when you are free. {NAME[provider]} asks you once more, and your mailbox stays as it is.</p>
      <Button type="button" size="sm" disabled={busy} onClick={() => signIn(provider, address)}>{busy && <Loader2 className="animate-spin" />} Bring in my calendar</Button>
    </section>
  );
}

/** The app this install signs in with, for whoever may change it: a new secret goes here when the one Canon has stopped working. */
export function ChangeApp({ provider, onDone }: { provider: SignInProvider; onDone: () => void }) {
  const setup = useQuery(api.mailboxSignIn.setup, { provider });
  return setup?.app ? <section aria-label={`${NAME[provider]} app`} className="max-w-xl"><AppForm provider={provider} app={setup.app} ready={setup.ready} personal={setup.personal} onDone={onDone} /></section> : null;
}

/** What a provider says on its own page, where the person never comes back to Canon, and what to do about it. */
const TROUBLE: Record<SignInProvider, ReadonlyArray<[says: string, then: string]>> = {
  google: [
    ["Error 400: redirect_uri_mismatch", "The return address at Google isn’t the one Canon uses. Whoever set this up copies it again from here. Google can take a few minutes to use it."],
    ["Error 403: org_internal", "You chose an account outside the company the app is for. Use your work account. A personal gmail.com address links with an app password."],
    ["Error 400: admin_policy_enforced", "Your Google Workspace administrator has to trust the app once: in the Admin console, Security, Access and data control, API controls."],
    ["Error 401: invalid_client or deleted_client", "The app was deleted at Google, or its Client ID in Canon is wrong. Google deletes one nobody used for six months."],
  ],
  microsoft: [
    ["“Need admin approval”", "Your Microsoft 365 administrator has to approve the app once: in Entra ID, the app, API permissions, Grant admin consent."],
    ["AADSTS50011, about a redirect URI", "The return address at Microsoft isn’t the one Canon uses. Whoever set this up copies it again from here."],
    ["AADSTS700016, application not found", "The application or directory ID in Canon is wrong, or the app was deleted."],
    ["AADSTS50020, the account doesn’t exist in the tenant", "You chose an account outside the organization the app is for. Use your work account."],
    ["AADSTS50105 or AADSTS53003, blocked or not assigned", "Your organization’s rules keep you out. Ask your Microsoft 365 administrator to let you use the app."],
  ],
};
/** What to do about the same ones when it is the calendar that didn't connect. */
const CALENDAR_THEN: Record<string, string> = {
  "Error 403: org_internal": "You chose an account outside the company the app is for. Use your work account. A personal Google calendar connects with its private link.",
  "“Need admin approval”": "Your Microsoft 365 administrator has to allow it once: in Entra ID, the app, API permissions, add Calendars.ReadBasic, Grant admin consent. Until then your mailbox works as before.",
};
function Trouble({ provider, calendar }: { provider: SignInProvider; calendar?: boolean }) {
  return (
    <details className="text-sm">
      <summary className="cursor-pointer text-muted-foreground">{NAME[provider]} showed an error instead?</summary>
      <dl className="mt-2 space-y-2 text-muted-foreground [&_dt]:font-medium [&_dt]:text-foreground">
        {TROUBLE[provider].map(([says, then]) => <div key={says}><dt>{says}</dt><dd>{(calendar && CALENDAR_THEN[says]) || then}</dd></div>)}
      </dl>
    </details>
  );
}

const Step = ({ children }: { children: ReactNode }) => <li className="pl-1">{children}</li>;
const Out = ({ href, children }: { href: string; children: ReactNode }) => <a className="underline underline-offset-2" href={href} target="_blank" rel="noreferrer">{children}</a>;
const Address = ({ text }: { text: string }) => <span className="mt-1 flex flex-wrap items-center gap-2"><code className="min-w-0 break-all bg-muted px-1.5 py-0.5 text-xs">{text}</code><CopyButton text={text} /></span>;

const CALENDAR_API = "https://console.cloud.google.com/apis/library/calendar-json.googleapis.com";
const ENTRA_APPS = "https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade";

function GoogleSteps({ returnTo }: { returnTo: string }) {
  return (
    <>
      <Step><Out href="https://console.cloud.google.com/projectcreate">Make a project in Google Cloud</Out> with your work account. Name it Canon, and choose your company as its organization.</Step>
      <Step>In that project, open the <Out href="https://console.cloud.google.com/apis/library/gmail.googleapis.com">Gmail API</Out> and press <b>Enable</b>. Do the same for the <Out href={CALENDAR_API}>Google Calendar API</Out>, so people can bring in their calendar.</Step>
      <Step>Open <Out href="https://console.cloud.google.com/auth/overview">Google Auth Platform</Out> and press <b>Get started</b>. Name the app Canon. Under <b>Audience</b>, choose <b>Internal</b>. Google doesn&apos;t have to review such an app. With <b>External</b>, Google ends every sign-in after seven days while the app is in testing.</Step>
      <Step>
        Under <b>Clients</b>, press <b>Create client</b> and choose <b>Web application</b>. Under <b>Authorized redirect URIs</b>, press <b>Add URI</b> and paste this address exactly:
        <Address text={returnTo} />
      </Step>
      <Step>Press <b>Create</b>, and copy the <b>Client ID</b> and the <b>Client secret</b> into the fields below. Google shows the secret once.</Step>
      <Step>If your company limits which apps may use Gmail or Calendar, a Google Workspace administrator opens the <Out href="https://admin.google.com/ac/owl">Admin console</Out>, Security, Access and data control, API controls, and sets this Client ID to <b>Trusted</b>.</Step>
    </>
  );
}

function MicrosoftSteps({ returnTo }: { returnTo: string }) {
  return (
    <>
      <Step>Open <Out href={ENTRA_APPS}>App registrations in Microsoft Entra</Out> with your organization&apos;s Microsoft account, and press <b>New registration</b>.</Step>
      <Step>Name it Canon. Under <b>Supported account types</b>, choose <b>Single tenant only</b>. If people here also use outlook.com or hotmail.com addresses, choose <b>Any Entra ID Tenant + Personal Microsoft accounts</b>. Press <b>Register</b>.</Step>
      <Step>From the <b>Overview</b> page, copy the two IDs into the fields below.</Step>
      <Step>
        Under <b>Authentication</b>, press <b>Add Redirect URI</b>, choose <b>Web</b>, and paste this address exactly:
        <Address text={returnTo} />
      </Step>
      <Step>Under <b>API permissions</b>, press <b>Add a permission</b>, <b>Microsoft Graph</b>, <b>Delegated permissions</b>. Tick <b>Mail.ReadWrite</b>, <b>Mail.Send</b>, <b>Calendars.ReadBasic</b> and <b>offline_access</b>, and leave <b>User.Read</b>. Then press <b>Grant admin consent</b>. That needs an administrator, and without it most organizations stop everyone else at sign-in.</Step>
      <Step>Under <b>Certificates &amp; secrets</b>, press <b>New client secret</b>, and copy its <b>Value</b> into the field below. Microsoft shows it once, and it runs out after two years at most. Canon tells people when it has, and you enter a new one here.</Step>
    </>
  );
}

type Field = "tenant" | "client" | "secret";

/** Register the app, step by step, and enter what it gives. Canon keeps it only if its provider accepts it. */
function AppForm({ provider, app, ready, personal: wasPersonal, onDone }: { provider: SignInProvider; app: { returnTo: string | null; site: string; tenantId: string | null; clientId: string | null }; ready: boolean; personal: boolean; onDone: () => void }) {
  const { busy, run } = useViewerTask();
  const session = useViewerSession();
  const id = useId(), name = NAME[provider], google = provider === "google";
  const [clientId, setClientId] = useState(app.clientId ?? "");
  const [tenantId, setTenantId] = useState(app.tenantId ?? "");
  const [secret, setSecret] = useState("");
  const [personal, setPersonal] = useState(wasPersonal);
  const [removing, setRemoving] = useState(false);
  const [wrong, setWrong] = useState<{ field: Field; message: string } | null>(null);
  if (!app.returnTo) return <p role="alert" className="text-sm">{google ? "Google only returns people to an https address with a public name" : "Microsoft only returns people to an https address"}, and this install is at {app.site}. Put it behind https and set <code>SITE_URL</code> to that address first. “Run with Docker” in docs/self-hosting.md says how.</p>;

  function submit() {
    setWrong(null);
    void run((client) => client.action(api.mailboxSignInActions.saveApp, { provider, clientId, clientSecret: secret, ...(google ? {} : { directory: { tenantId, personal } }) }), (result) => {
      if (!result.ok) { setWrong(result); return; }
      setSecret("");
      onDone();
      void viewerToast(session).success(`${name} accepted the app. Everyone here can now sign in with ${name}.`);
    });
  }
  const field = (key: Field, label: string, value: string, set: (value: string) => void, more: { type?: string; placeholder?: string; required?: boolean } = {}) => (
    <div className="space-y-1.5">
      <Label htmlFor={`${id}-${key}`}>{label}</Label>
      <Input id={`${id}-${key}`} autoComplete="off" spellCheck={false} value={value} onChange={(e) => set(e.target.value)} {...more} {...(wrong?.field === key ? { "aria-invalid": true, "aria-describedby": `${id}-${key}-error` } : {})} />
      {wrong?.field === key && <p id={`${id}-${key}-error`} role="alert" className="text-sm text-destructive">{wrong.message}</p>}
    </div>
  );
  return (
    <form className="space-y-4 border border-border p-4 text-sm" data-testid={`${provider}-app`} onSubmit={(e) => { e.preventDefault(); submit(); }}>
      {ready && <p>{google ? "If only the secret stopped working, add a new one on the client’s page at Google and paste it below. Leave the rest as it is." : "If only the secret ran out, do step 6 with the app you have, and leave the rest as it is."}</p>}
      <ol className="list-decimal space-y-2 pl-5">{provider === "google" ? <GoogleSteps returnTo={app.returnTo} /> : <MicrosoftSteps returnTo={app.returnTo} />}</ol>
      {field("client", google ? "Client ID" : "Application (client) ID", clientId, setClientId, { required: true })}
      {!google && field("tenant", "Directory (tenant) ID", tenantId, setTenantId, { required: true })}
      {field("secret", google ? "Client secret" : "Client secret value", secret, setSecret, { type: "password", required: !ready, ...(ready ? { placeholder: "Leave empty to keep the one Canon has" } : {}) })}
      {!google && <label className="flex items-start gap-2"><Checkbox checked={personal} onCheckedChange={(on) => setPersonal(on === true)} className="mt-0.5" /> <span>Personal addresses like outlook.com can sign in too. Only tick this if you chose the account type for it.</span></label>}
      {ready && clientId.trim().toLowerCase() !== app.clientId?.toLowerCase() && <p className="text-sm">This is another app than before. Everyone here who signed in with {name} has to link their mailbox and calendar again. If only the secret stopped working, keep the app and enter a new secret.</p>}
      <p className="text-xs text-muted-foreground">Canon checks these with {name}, then keeps the secret encrypted on this install. It never shows it again.</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={busy}>{busy && <Loader2 className="animate-spin" />} {busy ? `Asking ${name}…` : "Check and save"}</Button>
        <Button type="button" size="sm" variant="outline" onClick={onDone}>Cancel</Button>
        {ready && (removing ? (
          <span className="flex flex-wrap items-center gap-2">
            Every mailbox and calendar here that was signed in to with {name} stops.
            <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => void run((client) => client.mutation(api.mailboxSignIn.removeApp, { provider }), () => { onDone(); })}>Remove the app</Button>
          </span>
        ) : <button type="button" className="underline underline-offset-2" onClick={() => setRemoving(true)}>Remove</button>)}
      </div>
    </form>
  );
}
