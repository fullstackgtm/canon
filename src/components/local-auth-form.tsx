"use client";

import { useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { linkInHash } from "@/lib/localLinks";
import { localSignInDestination } from "@/lib/localSignIn";
import { askLocalAuth, ResetPasswordForm } from "./local-password-forms";

const onHashChange = (changed: () => void) => {
  window.addEventListener("hashchange", changed);
  return () => window.removeEventListener("hashchange", changed);
};

/** `sentInvite` is from an invitation link made before the secret moved behind the #. Those last seven days. */
export function LocalAuthForm({ setup, invite: sentInvite }: { setup: boolean; invite?: string }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const { reset, invite = sentInvite } = linkInHash(useSyncExternalStore(onHashChange, () => window.location.hash, () => ""));
  const registering = setup || Boolean(invite);
  if (reset && !registering) return <main className="flex min-h-screen items-center justify-center bg-background px-6"><ResetPasswordForm key={reset} link={reset} /></main>;
  return (
    <main className="flex min-h-screen items-center justify-center bg-background px-6">
      <form className="grid w-full max-w-sm gap-4 border border-border p-6" onSubmit={async (event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        setBusy(true);
        setError("");
        const answer = await askLocalAuth({ kind: registering ? "register" : "sign-in", email: form.get("email"), password: form.get("password"),
          ...(registering ? { name: form.get("name") } : {}), ...(setup && !invite ? { workspaceName: form.get("workspaceName"), setupCode: form.get("setupCode") } : {}), ...(invite ? { invite } : {}) });
        setBusy(false);
        if (!answer.ok) { setError(answer.error); return; }
        window.location.assign(registering ? "/dashboard" : localSignInDestination(new URL(window.location.href)));
      }}>
        <h1 className="font-display text-2xl">{setup ? "Set up your workspace" : invite ? "Accept your invitation" : "Sign in to CanonCRM"}</h1>
        {setup && <p className="text-sm text-muted-foreground">Create the owner account for this install.</p>}
        {setup && !invite && <label className="grid gap-1 text-sm">Setup code<input className="h-10 border border-input bg-background px-3 font-mono uppercase" name="setupCode" required maxLength={64} autoComplete="one-time-code" spellCheck={false} /><span className="text-xs text-muted-foreground">The installer showed it when it finished. If you didn&apos;t use the installer, it is in this install&apos;s logs, or in its CANON_SETUP_CODE setting.</span></label>}
        {setup && <label className="grid gap-1 text-sm">Workspace name<input className="h-10 border border-input bg-background px-3" name="workspaceName" required maxLength={100} autoComplete="organization" /></label>}
        {registering && <label className="grid gap-1 text-sm">Name<input className="h-10 border border-input bg-background px-3" name="name" required maxLength={100} autoComplete="name" /></label>}
        <label className="grid gap-1 text-sm">Email<input className="h-10 border border-input bg-background px-3" name="email" type="email" required maxLength={254} autoComplete="username" /></label>
        <label className="grid gap-1 text-sm">Password<input className="h-10 border border-input bg-background px-3" name="password" type="password" required minLength={registering ? 12 : 1} maxLength={256} autoComplete={registering ? "new-password" : "current-password"} /></label>
        {registering && <p className="text-xs text-muted-foreground">Use at least 12 characters.</p>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <Button type="submit" disabled={busy}>{busy ? "Please wait..." : setup ? "Create owner account" : invite ? "Create account" : "Sign in"}</Button>
        {!registering && <p className="text-xs text-muted-foreground">Need an account? Ask your workspace admin for an invitation link.</p>}
        {!registering && <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">Forgot your password?</summary>
          <p className="mt-2">Ask a workspace admin for a new password link. They make one under Settings, Team and access, with Reset password.</p>
          <p className="mt-2">If you run this install, make the link yourself on the machine it runs on. In the install&apos;s folder, run:</p>
          <code className="mt-1 block border border-border bg-muted p-2 font-mono [overflow-wrap:anywhere]">docker compose exec canoncrm node scripts/selfhost/reset-password.mjs</code>
          <p className="mt-2">On Render or Railway, open the service&apos;s shell and run the part from <code className="font-mono">node</code> on.</p>
        </details>}
      </form>
    </main>
  );
}
