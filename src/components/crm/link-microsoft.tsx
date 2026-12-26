"use client";

import { useState, type ReactNode } from "react";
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
import { whyNotLinked } from "../../../convex/lib/email/microsoft";

type Place = { contactId?: string; dealId?: string };

/** Go to Microsoft's sign-in for the person's own mailbox (convex/microsoftMailboxActions.ts startLink), and come back to this page. */
export function useMicrosoftSignIn({ contactId, dealId }: Place = {}) {
  const { busy, run } = useViewerTask();
  const signIn = (address?: string) => void run(
    (client) => client.action(api.microsoftMailboxActions.startLink, { ...(contactId ? { contactId } : {}), ...(dealId ? { dealId } : {}), ...(address ? { address } : {}) }),
    ({ url }) => { window.location.assign(url); },
  );
  return { busy, signIn };
}

/** Why the sign-in the person just came back from linked nothing. It stays until they leave the page. */
export function NotLinked({ why }: { why: string | null }) {
  return why ? <p role="alert" className="max-w-xl border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-foreground" data-testid="mailbox-not-linked">{whyNotLinked(why)}</p> : null;
}

const list = (names: string[]) => new Intl.ListFormat("en", { type: "disjunction" }).format(names);

/** Link an Outlook or Microsoft 365 mailbox on the person's own install: one button once the install has its app at Microsoft, else the way to set that up or who can. */
export function LinkMicrosoft({ address, ...place }: Place & { /** The mailbox to link again. */ address?: string }) {
  const setup = useQuery(api.microsoftMailbox.setup);
  const { busy, signIn } = useMicrosoftSignIn(place);
  const [editing, setEditing] = useState(false);
  const reminders = useNoticeEmail()?.through === null;
  if (!setup) return null;
  const { app } = setup;
  return (
    <section aria-label="Outlook and Microsoft 365" className="max-w-xl space-y-3 text-foreground" data-testid="link-microsoft">
      <h3 className="text-sm font-medium">Outlook and Microsoft 365</h3>
      {setup.ready ? (
        <>
          <p className="text-sm text-muted-foreground">
            {setup.personal ? "Works with Microsoft 365 work and school addresses, and personal ones like outlook.com and hotmail.com." : "Works with your organization’s Microsoft 365 addresses. Personal ones like outlook.com aren’t turned on here."}
          </p>
          <Button type="button" size="sm" disabled={busy} onClick={() => signIn(address)}>
            {busy ? <Loader2 className="animate-spin" /> : <LogIn />} {address ? `Sign in to ${address} again` : "Sign in with Microsoft"}
          </Button>
          <p className="text-xs text-muted-foreground">
            You sign in at Microsoft, so Canon never sees your password. It sends you one test email before it links the mailbox, reads new mail in your inbox to tell you who answered, {reminders && <>sends you your own reminders from it, such as tasks due that day, which you can turn off in My work, </>}and forgets its access when you unlink.
          </p>
          <Trouble />
          {app && !editing && <button type="button" className="text-sm underline underline-offset-2" onClick={() => setEditing(true)}>Change this install&apos;s Microsoft app</button>}
        </>
      ) : app ? (
        <>
          <p className="text-sm text-muted-foreground">Microsoft lets people in only through an app you register there once, for free. It takes about ten minutes. After that everyone here links a mailbox with one button.</p>
          {!editing && <Button type="button" size="sm" onClick={() => setEditing(true)}>Set up sign-in with Microsoft</Button>}
        </>
      ) : (
        <p className="text-sm text-muted-foreground">To link one here, ask {setup.fixers.length ? list(setup.fixers) : "an admin"} to set up sign-in with Microsoft on this page.</p>
      )}
      {app && editing && <AppForm key={app.clientId} app={app} ready={setup.ready} personal={setup.personal} onDone={() => setEditing(false)} />}
    </section>
  );
}

/** The app this install signs in with, for whoever may change it: a new secret goes here when the one Canon has ran out. */
export function ChangeMicrosoftApp({ onDone }: { onDone: () => void }) {
  const setup = useQuery(api.microsoftMailbox.setup);
  return setup?.app ? <section aria-label="Microsoft app" className="max-w-xl"><AppForm app={setup.app} ready={setup.ready} personal={setup.personal} onDone={onDone} /></section> : null;
}

/** What Microsoft says on its own page, where the person never comes back to Canon, and what to do about it. */
function Trouble() {
  return (
    <details className="text-sm">
      <summary className="cursor-pointer text-muted-foreground">Microsoft showed an error instead?</summary>
      <dl className="mt-2 space-y-2 text-muted-foreground [&_dt]:font-medium [&_dt]:text-foreground">
        <div><dt>“Need admin approval”</dt><dd>Your Microsoft 365 administrator has to approve the app once: in Entra ID, the app, API permissions, Grant admin consent.</dd></div>
        <div><dt>AADSTS50011, about a redirect URI</dt><dd>The return address at Microsoft isn&apos;t the one Canon uses. Whoever set this up copies it again from here.</dd></div>
        <div><dt>AADSTS700016, application not found</dt><dd>The application or directory ID in Canon is wrong, or the app was deleted.</dd></div>
        <div><dt>AADSTS50020, the account doesn&apos;t exist in the tenant</dt><dd>You chose an account outside the organization the app is for. Use your work account.</dd></div>
        <div><dt>AADSTS50105 or AADSTS53003, blocked or not assigned</dt><dd>Your organization&apos;s rules keep you out. Ask your Microsoft 365 administrator to let you use the app.</dd></div>
      </dl>
    </details>
  );
}

const Step = ({ children }: { children: ReactNode }) => <li className="pl-1">{children}</li>;
type Field = "tenant" | "client" | "secret";

/** Register the app at Microsoft, step by step, and enter what it gives. Canon keeps it only if Microsoft accepts it. */
function AppForm({ app, ready, personal: wasPersonal, onDone }: { app: { returnTo: string | null; site: string; tenantId: string | null; clientId: string | null }; ready: boolean; personal: boolean; onDone: () => void }) {
  const { busy, run } = useViewerTask();
  const session = useViewerSession();
  const [clientId, setClientId] = useState(app.clientId ?? "");
  const [tenantId, setTenantId] = useState(app.tenantId ?? "");
  const [secret, setSecret] = useState("");
  const [personal, setPersonal] = useState(wasPersonal);
  const [removing, setRemoving] = useState(false);
  const [wrong, setWrong] = useState<{ field: Field; message: string } | null>(null);
  if (!app.returnTo) return <p role="alert" className="text-sm">Microsoft only returns people to an https address, and this install is at {app.site}. Put it behind https and set <code>SITE_URL</code> to that address first. “Run with Docker” in docs/self-hosting.md says how.</p>;

  function submit() {
    setWrong(null);
    void run((client) => client.action(api.microsoftMailboxActions.saveApp, { clientId, tenantId, clientSecret: secret, personal }), (result) => {
      if (!result.ok) { setWrong(result); return; }
      setSecret("");
      onDone();
      void viewerToast(session).success("Microsoft accepted the app. Everyone here can now sign in with Microsoft.");
    });
  }
  const field = (name: Field, label: string, value: string, set: (value: string) => void, more: { type?: string; placeholder?: string; required?: boolean } = {}) => (
    <div className="space-y-1.5">
      <Label htmlFor={`microsoft-${name}`}>{label}</Label>
      <Input id={`microsoft-${name}`} autoComplete="off" spellCheck={false} value={value} onChange={(e) => set(e.target.value)} {...more} {...(wrong?.field === name ? { "aria-invalid": true, "aria-describedby": `microsoft-${name}-error` } : {})} />
      {wrong?.field === name && <p id={`microsoft-${name}-error`} role="alert" className="text-sm text-destructive">{wrong.message}</p>}
    </div>
  );
  return (
    <form className="space-y-4 border border-border p-4 text-sm" data-testid="microsoft-app" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      {ready && <p>If only the secret ran out, do step 6 with the app you have, and leave the rest as it is.</p>}
      <ol className="list-decimal space-y-2 pl-5">
        <Step>Open <a className="underline underline-offset-2" href="https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade" target="_blank" rel="noreferrer">App registrations in Microsoft Entra</a> with your organization&apos;s Microsoft account, and press <b>New registration</b>.</Step>
        <Step>Name it Canon. Under <b>Supported account types</b>, choose <b>Single tenant only</b>. If people here also use outlook.com or hotmail.com addresses, choose <b>Any Entra ID Tenant + Personal Microsoft accounts</b>. Press <b>Register</b>.</Step>
        <Step>From the <b>Overview</b> page, copy the two IDs into the fields below.</Step>
        <Step>
          Under <b>Authentication</b>, press <b>Add Redirect URI</b>, choose <b>Web</b>, and paste this address exactly:
          <span className="mt-1 flex flex-wrap items-center gap-2"><code className="min-w-0 break-all bg-muted px-1.5 py-0.5 text-xs">{app.returnTo}</code><CopyButton text={app.returnTo} /></span>
        </Step>
        <Step>Under <b>API permissions</b>, press <b>Add a permission</b>, <b>Microsoft Graph</b>, <b>Delegated permissions</b>. Tick <b>Mail.ReadWrite</b>, <b>Mail.Send</b> and <b>offline_access</b>, and leave <b>User.Read</b>. Then press <b>Grant admin consent</b>. That needs an administrator, and without it most organizations stop everyone else at sign-in.</Step>
        <Step>Under <b>Certificates &amp; secrets</b>, press <b>New client secret</b>, and copy its <b>Value</b> into the field below. Microsoft shows it once, and it runs out after two years at most. Canon tells people when it has, and you enter a new one here.</Step>
      </ol>
      {field("client", "Application (client) ID", clientId, setClientId, { required: true })}
      {field("tenant", "Directory (tenant) ID", tenantId, setTenantId, { required: true })}
      {field("secret", "Client secret value", secret, setSecret, { type: "password", required: !ready, ...(ready ? { placeholder: "Leave empty to keep the one Canon has" } : {}) })}
      <label className="flex items-start gap-2"><Checkbox checked={personal} onCheckedChange={(on) => setPersonal(on === true)} className="mt-0.5" /> <span>Personal addresses like outlook.com can sign in too. Only tick this if you chose the account type for it.</span></label>
      {ready && clientId.trim().toLowerCase() !== app.clientId?.toLowerCase() && <p className="text-sm">This is another app than before. Everyone with an Outlook mailbox here has to link it again. If only the secret ran out, keep the app and enter a new secret.</p>}
      <p className="text-xs text-muted-foreground">Canon checks these with Microsoft, then keeps the secret encrypted on this install. It never shows it again.</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={busy}>{busy && <Loader2 className="animate-spin" />} {busy ? "Asking Microsoft…" : "Check and save"}</Button>
        <Button type="button" size="sm" variant="outline" onClick={onDone}>Cancel</Button>
        {ready && (removing ? (
          <span className="flex flex-wrap items-center gap-2">
            Every Outlook mailbox linked here stops.
            <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => void run((client) => client.mutation(api.microsoftMailbox.removeApp, {}), () => { onDone(); })}>Remove the app</Button>
          </span>
        ) : <button type="button" className="underline underline-offset-2" onClick={() => setRemoving(true)}>Remove</button>)}
      </div>
    </form>
  );
}
