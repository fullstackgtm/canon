"use client";

import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

export const field = "h-10 border border-input bg-background px-3";

/** Ask the sign-in server for something: what it answered, or why it refused. */
export async function askLocalAuth(body: Record<string, unknown>): Promise<{ ok: true; result: Record<string, unknown> } | { ok: false; error: string }> {
  try {
    const response = await fetch("/api/local-auth", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const result = await response.json();
    return response.ok ? { ok: true, result } : { ok: false, error: result.error || "That didn't work. Try again." };
  } catch { return { ok: false, error: "Could not reach Canon. Try again." }; }
}

function NewPasswordFields() {
  return <>
    <label className="grid gap-1 text-sm">New password<input className={field} name="password" type="password" required minLength={12} maxLength={256} autoComplete="new-password" /><span className="text-xs text-muted-foreground">Use at least 12 characters.</span></label>
    <label className="grid gap-1 text-sm">Repeat new password<input className={field} name="repeat" type="password" required maxLength={256} autoComplete="new-password" /></label>
    <label className="flex items-start gap-2 text-sm"><input type="checkbox" name="disconnect" className="mt-1" /><span>Also disconnect my agents and command-line tools
      <span className="block text-xs text-muted-foreground">Check this if someone else may know your password. Otherwise they stay connected. Your other browsers are signed out either way.</span></span></label>
  </>;
}

/** Sends the new password with `more`, once both copies match. */
function useNewPassword(more: (form: FormData) => Record<string, unknown>, done: () => void) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    if (form.get("password") !== form.get("repeat")) { setError("The two new passwords don't match."); return; }
    setBusy(true);
    setError("");
    const answer = await askLocalAuth({ ...more(form), password: form.get("password"), disconnect: form.get("disconnect") === "on" });
    setBusy(false);
    if (answer.ok) done(); else setError(answer.error);
  };
  return { error, busy, submit };
}

/** The page a new password link opens. The link is used up only when the password is saved. */
export function ResetPasswordForm({ link }: { link: string }) {
  const [member, setMember] = useState<{ name: string; email: string } | null>(null);
  const [refused, setRefused] = useState("");
  useEffect(() => {
    let current = true;
    void askLocalAuth({ kind: "password-link", link }).then((answer) => {
      if (!current) return;
      if (answer.ok) setMember({ name: String(answer.result.name), email: String(answer.result.email) });
      else setRefused(answer.error);
    });
    return () => { current = false; };
  }, [link]);
  const { error, busy, submit } = useNewPassword(() => ({ kind: "reset-password", link }), () => window.location.replace("/dashboard"));
  if (!member) return <div className="grid w-full max-w-sm gap-4 border border-border p-6">
    <h1 className="font-display text-2xl">Choose a new password</h1>
    {refused ? <><p role="alert" className="text-sm">{refused}</p><button type="button" className="justify-self-start text-sm underline" onClick={() => window.location.replace("/sign-in")}>Go to sign in</button></> : <p role="status" className="text-sm text-muted-foreground">Checking your link…</p>}
  </div>;
  return <form className="grid w-full max-w-sm gap-4 border border-border p-6" onSubmit={(event) => void submit(event)}>
    <h1 className="font-display text-2xl">Choose a new password</h1>
    <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">For {member.name}, who signs in as {member.email}.</p>
    <input type="hidden" name="username" autoComplete="username" value={member.email} readOnly />
    <NewPasswordFields />
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <Button type="submit" disabled={busy}>{busy ? "Please wait..." : "Save and sign in"}</Button>
  </form>;
}

export function ChangePasswordDialog({ onClose }: { onClose: () => void }) {
  const [saved, setSaved] = useState(false);
  const { error, busy, submit } = useNewPassword((form) => ({ kind: "change-password", currentPassword: form.get("currentPassword") }), () => setSaved(true));
  return <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
    <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-md">
      <DialogHeader><DialogTitle>{saved ? "Password changed" : "Change password"}</DialogTitle><DialogDescription>{saved
        ? "Use the new one next time. Your other browsers are signed out."
        : <>You stay signed in here. See what is connected under <Link className="underline" href="/dashboard/cli-auth" onClick={onClose}>Connect your agent</Link>.</>}</DialogDescription></DialogHeader>
      {saved ? <Button onClick={onClose}>Done</Button> : <form className="grid gap-4" onSubmit={(event) => void submit(event)}>
        <label className="grid gap-1 text-sm">Current password<input className={field} name="currentPassword" type="password" required maxLength={256} autoComplete="current-password" /></label>
        <NewPasswordFields />
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <Button type="submit" disabled={busy}>{busy ? "Please wait..." : "Change password"}</Button>
      </form>}
    </DialogContent>
  </Dialog>;
}
