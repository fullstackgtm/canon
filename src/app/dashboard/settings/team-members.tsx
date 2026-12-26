"use client";

import { useState } from "react";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import type { ViewerClient } from "@/lib/viewer-session";
import { useClerk, useOrganization } from "@clerk/nextjs";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SelectField } from "@/components/ui/select";
import { DateInput } from "@/components/ui/date-input";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { viewerToast } from "@/lib/viewer-toast";
import { cn, getErrorMessage } from "@/lib/utils";
import { awaitsLogin } from "../../../../convex/lib/clerkRoles";
import { decodeCsv, parseCsv } from "../../../../convex/lib/objects/csvImport";
import { SHEET_ACCEPT } from "@/lib/sheet-accept";
import { openSpreadsheet, tableOf, type SheetChoice, type SheetTable, type Spreadsheet } from "@/lib/spreadsheet-file";
import { SheetReading, TabChoice } from "@/components/records/sheet-choices";
import { LOCAL_AUTH, CONVEX_AUTH } from "@/lib/authMode";
import { invitationPath, LOCAL_LINK_EVENT, newPasswordPath, type LocalLink } from "@/lib/localLinks";

const btn = "inline-flex h-8 items-center gap-1.5 border border-border px-2.5 text-xs font-medium hover:bg-muted disabled:opacity-50";
const primary = cn(btn, "border-primary bg-primary text-primary-foreground hover:bg-primary/85");
const input = "h-8 w-full border border-input bg-background px-2 text-sm outline-none focus:border-primary";

/** Clerk runs sign-in and invites; a local stack bypasses it (convex-provider.tsx). */
export const CLERK_ON = !LOCAL_AUTH && !CONVEX_AUTH && !((process.env.NODE_ENV !== "production" && !process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY) || (process.env.NODE_ENV !== "production" && process.env.NEXT_PUBLIC_FSGTM_UI_SMOKE_BYPASS === "true"));

type Invite = (client: ViewerClient, userId: Id<"users">) => Promise<string | null>;

const sendInvite: Invite = async (client, userId) => {
  await client.action(api.users.invite, { userId });
  return null;
};

/** A one-use secret whose hash alone reaches the backend. */
async function linkSecret(client: ViewerClient) {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const digest = await client.step(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  const tokenHash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return { token, tokenHash };
}

const localInvite: Invite = async (client, userId) => {
  const { token, tokenHash } = await linkSecret(client);
  await client.mutation(api.localAuth.invite, { userId, tokenHash });
  return `${window.location.origin}${invitationPath(token)}`;
};

function useClerkInvite(): Invite | null {
  const { organization } = useOrganization();
  return organization ? sendInvite : null;
}

export const useInvite: () => Invite | null = CLERK_ON ? useClerkInvite : () => LOCAL_AUTH ? localInvite : CONVEX_AUTH ? sendInvite : null;

function showInvite(link: string | null) {
  if (link) window.dispatchEvent(new CustomEvent<LocalLink>(LOCAL_LINK_EVENT, { detail: { link } }));
}

/** Settings > Team, Reset password: a link for a member who signs in here with a password to choose a new one. */
export function ResetPasswordButton({ member }: { member: { _id: Id<"users">; name: string } }) {
  const { busy, run } = useViewerTask();
  return (
    <button type="button" className="whitespace-nowrap text-xs text-primary hover:underline disabled:opacity-50" disabled={busy} aria-label={`Reset password for ${member.name}`}
      onClick={() => void run(async (client) => {
        const { token, tokenHash } = await linkSecret(client);
        await client.mutation(api.localAuth.passwordLink, { userId: member._id, tokenHash });
        return `${window.location.origin}${newPasswordPath(token)}`;
      }, (link) => { window.dispatchEvent(new CustomEvent<LocalLink>(LOCAL_LINK_EVENT, { detail: { link, resets: member.name } })); })}>
      {busy ? "Making link…" : "Reset password"}
    </button>
  );
}

/** Settings > Team, Invite on a row with no login: the same invite Add member sends. */
export function InviteRowButton({ member }: { member: { _id: Id<"users">; email: string; role: string; invitedAt?: number } }) {
  const invite = useInvite();
  const { busy, session, run } = useViewerTask();
  if (!invite) return null;
  return (
    <button type="button" className="whitespace-nowrap text-xs text-primary hover:underline disabled:opacity-50" disabled={busy}
      onClick={() => void run((client) => invite(client, member._id), (link) => {
        showInvite(link);
        void viewerToast(session).success(CONVEX_AUTH ? `Invitation enabled for ${member.email}. Ask them to sign in here with Google or an emailed code.` : LOCAL_AUTH ? "Invitation link ready" : `Invite sent to ${member.email}`);
      })}>
      {LOCAL_AUTH ? (busy ? "Making link…" : member.invitedAt ? "New invitation link" : "Invitation link") : busy ? "Sending…" : member.invitedAt ? "Resend invite" : "Invite"}
    </button>
  );
}

function ClerkPendingInvites() {
  const clerk = useClerk();
  return <button type="button" className={btn} onClick={() => clerk.openOrganizationProfile()}>Pending invites</button>;
}
/** Clerk's members screen, where a sent invite is revoked. None on a local stack. */
export const PendingInvitesButton: () => React.ReactNode = CLERK_ON ? ClerkPendingInvites : () => null;

/** How a member gets in: added in Canon with no login, a CRM owner from a sync, or a person who signs in. */
export function loginOf(member: { clerkUserId: string; lastLoginAt?: number; invitedAt?: number }): { label: string; hint: string } {
  if (CONVEX_AUTH && awaitsLogin(member.clerkUserId)) return {
    label: member.clerkUserId.startsWith("member:") ? "No login" : "CRM owner",
    hint: "Invites are not available in this sign-in mode yet. They sign in as this member with Google or an emailed code, using this same email address. If this install offers password sign-in only, they cannot sign in yet.",
  };
  if (awaitsLogin(member.clerkUserId) && member.invitedAt) return { label: "Invited", hint: `${LOCAL_AUTH ? "Invitation link made" : "Invite sent"} ${new Date(member.invitedAt).toLocaleDateString()}; they sign in as this member when they accept.` };
  if (member.clerkUserId.startsWith("member:")) return { label: "No login", hint: "Added in Canon. An invite to this email lets them sign in as this member." };
  if (/^(hubspot|salesforce):/.test(member.clerkUserId)) return { label: "CRM owner", hint: "Synced from the CRM as a deal owner. An invite lets them sign in." };
  return { label: "Signs in", hint: member.lastLoginAt ? `Last signed in ${new Date(member.lastLoginAt).toLocaleDateString()}` : "Has a login" };
}

/** Settings > Team, Add member: one record (users.createMember) that owns deals and sits on teams, with an optional invite to sign in as it. */
export function NewMemberDialog({ roles, managers, onClose }: {
  roles: ReadonlyArray<{ value: string; label: string }>;
  managers: ReadonlyArray<{ _id: Id<"users">; name: string }>;
  onClose: () => void;
}) {
  const invite = useInvite();
  const [form, setForm] = useState({ name: "", email: "", role: "rep", title: "", managerId: "", startDate: "" });
  const [sendInvite, setSendInvite] = useState(true);
  const { busy, session, run } = useViewerTask();
  // Adding an admin asks first, as changing a row's role to Admin does; Cancel goes back to the form.
  const [askingAdmin, setAskingAdmin] = useState(false);
  const set = (k: keyof typeof form) => (v: string) => setForm((f) => ({ ...f, [k]: v }));
  const ready = form.name.trim() !== "" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim());

  async function save() {
    await run(async (client) => {
      const id = await client.mutation(api.users.createMember, {
        name: form.name, email: form.email, role: form.role, ...(form.title.trim() ? { title: form.title } : {}),
        ...(form.managerId ? { managerId: form.managerId as Id<"users"> } : {}), ...(form.startDate ? { startDate: form.startDate } : {}),
      });
      if (!invite || !sendInvite) return { invited: false, link: null };
      try {
        return { invited: true, link: await invite(client, id) };
      } catch (cause) {
        return { invited: false, link: null, error: getErrorMessage(cause) };
      }
    }, (result) => {
      showInvite(result.link);
      const toast = viewerToast(session);
      if ("error" in result) void toast.error(`${form.name.trim()} added, but the invite failed: ${result.error}`);
      else void toast.success(form.name.trim() + (!result.invited ? " added" : result.link ? " added. Share their invitation link with them." : " added and invited"));
      onClose();
    });
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="rounded-none sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Add team member</DialogTitle>
          <DialogDescription>{CONVEX_AUTH ? "Enable their invitation, then share this site’s sign-in address with them. They must verify this same email address with Google or an emailed code. Password-only installs cannot admit invited members yet." : LOCAL_AUTH ? "They can own deals and sit on teams. Create an invitation link so they can choose a password and sign in." : "They can own deals and sit on teams. With an invite, they get an email and sign in as this member; without one, they have no login until you invite them from their row."}</DialogDescription>
        </DialogHeader>
        <form className="grid gap-3 text-sm" onSubmit={(e) => { e.preventDefault(); if (!ready) return; if (form.role === "admin") setAskingAdmin(true); else void save(); }}>
          <label className="grid gap-1 font-medium">Name<input className={input} value={form.name} onChange={(e) => set("name")(e.target.value)} autoFocus /></label>
          <label className="grid gap-1 font-medium">Email<input className={input} type="email" value={form.email} onChange={(e) => set("email")(e.target.value)} /></label>
          <div className="grid grid-cols-2 gap-3">
            <label className="grid gap-1 font-medium">Role<SelectField size="default" aria-label="Role" value={form.role} onValueChange={set("role")} className="w-full" options={roles} /></label>
            <label className="grid gap-1 font-medium">Title<input className={input} value={form.title} onChange={(e) => set("title")(e.target.value)} placeholder="Account Executive" /></label>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="grid gap-1 font-medium">Manager
              <SelectField size="default" aria-label="Manager" value={form.managerId} onValueChange={set("managerId")} className="w-full"
                options={[{ value: "", label: "No manager" }, ...managers.map((m) => ({ value: m._id, label: m.name }))]} />
            </label>
            <div className="grid gap-1 font-medium">Start date<DateInput value={form.startDate} onChange={set("startDate")} /></div>
          </div>
          <label className="flex items-center gap-2" title={invite ? undefined : "Invites go through Clerk, which a local stack bypasses"}>
            <input type="checkbox" checked={!!invite && sendInvite} disabled={!invite} onChange={(e) => setSendInvite(e.target.checked)} />
            {CONVEX_AUTH ? "Enable invitation; share this site’s sign-in address with them" : LOCAL_AUTH ? "Create an invitation link so they can sign in" : "Send an invite email so they can sign in"}
          </label>
          <DialogFooter>
            <button type="button" className={btn} onClick={onClose} disabled={busy}>Cancel</button>
            <button type="submit" className={primary} disabled={busy || !ready}>{busy ? "Adding…" : invite && sendInvite ? (LOCAL_AUTH ? "Add and make link" : "Add and invite") : "Add member"}</button>
          </DialogFooter>
        </form>
        {askingAdmin && (
          <ConfirmDialog title="Grant admin access?"
            description={`${form.name.trim() || "This member"} will be able to manage billing, integrations, team access and every workspace setting.`}
            confirmLabel="Grant admin access" onConfirm={save} onClose={() => setAskingAdmin(false)} />
        )}
      </DialogContent>
    </Dialog>
  );
}

type Line = FunctionReturnType<typeof api.users.importReportingLines>[number];
const norm = (h: string) => h.toLowerCase().replace(/[^a-z]/g, "");

/** The member and manager email columns of a reporting-lines file: `email` and `managerEmail` (or close: "Manager email", "Reports to"). */
export function readReportingLines(text: string): { ok: true; rows: Array<{ email: string; managerEmail: string }>; lines: number[]; columns: number[] } | { ok: false; message: string } {
  const [header, ...body] = parseCsv(text);
  if (!header || !body.length) return { ok: false, message: "The file needs a header row and at least one row" };
  const cols = header.map(norm);
  const manager = cols.findIndex((c) => ["manageremail", "manager", "reportsto", "reportstoemail"].includes(c));
  const email = cols.findIndex((c, i) => i !== manager && ["email", "memberemail", "useremail", "repemail"].includes(c));
  if (email < 0 || manager < 0) return { ok: false, message: "The file needs an email column and a managerEmail column" };
  // Each row's number in the file, which the blank ones count in.
  const lines = body.flatMap((r, i) => (r.some((c) => c.trim()) ? [i + 2] : []));
  return { ok: true, lines, columns: [email, manager], rows: lines.map((at) => body[at - 2]).map((r) => ({ email: r[email] ?? "", managerEmail: r[manager] ?? "" })) };
}

const STATUS: Record<Line["status"], string> = { set: "Set", cleared: "Cleared", unchanged: "No change", refused: "Refused" };

/** Settings > Team, Import reporting lines: a CSV of email and managerEmail, checked row by row before it is applied. */
export function ReportingLinesImport({ onClose }: { onClose: () => void }) {
  const [rows, setRows] = useState<Array<{ email: string; managerEmail: string }> | null>(null);
  const [preview, setPreview] = useState<Line[] | null>(null);
  const [asking, setAsking] = useState<Spreadsheet | null>(null);
  const [table, setTable] = useState<SheetTable | null>(null);
  const { busy, session, run } = useViewerTask();
  const changes = (preview ?? []).filter((l) => l.status === "set" || l.status === "cleared").length;

  function choose(file: File) {
    setAsking(null);
    setTable(null);
    setRows(null);
    setPreview(null);
    void run((client) => client.step(() => openSpreadsheet(file)), (sheet) => {
      if (sheet.tabs.length === 1) return check(sheet, { tab: 0 });
      setAsking(sheet);
    });
  }

  function check(sheet: Spreadsheet, choice: SheetChoice): undefined {
    // Nothing read before can be set while this is read, or after it can't be. How it was read shows either way, to change.
    setRows(null);
    setPreview(null);
    void run(async (client) => {
      const table = tableOf(sheet, choice);
      // A tab that can't be read leaves the others to choose from.
      setAsking(null);
      setTable(table);
      const read = readReportingLines(decodeCsv(await client.step(() => table.file.arrayBuffer())));
      if (!read.ok) throw new Error(read.message);
      // A blank manager removes the person's, so a cell that only failed to calculate can't come in as one.
      const letters = table.lost.length ? read.columns.map((await import("@/lib/xlsx-read")).letterOf) : [];
      const lost = table.lost.filter((cell) => letters.includes(cell.replace(/\d+$/, "")));
      if (lost.length) throw new Error(`Cell ${lost[0]}${lost.length > 1 ? ` and ${lost.length - 1} more` : ""} in ${sheet.file.name} shows an error or was saved without its result. A blank manager would remove that person's manager, so nothing was read. Fix it in Excel, save it, and choose it again.`);
      const preview = await client.mutation(api.users.importReportingLines, { rows: read.rows, apply: false });
      return { rows: read.rows, preview: preview.map((l) => ({ ...l, row: read.lines[l.row - 2] })) };
    }, (result) => {
      setRows(result.rows);
      setPreview(result.preview);
    });
  }

  function apply() {
    if (!rows) return;
    void run(
      (client) => client.mutation(api.users.importReportingLines, { rows, apply: true }),
      (done) => {
        const n = done.filter((l) => l.status === "set" || l.status === "cleared").length;
        void viewerToast(session).success(`${n} reporting ${n === 1 ? "line" : "lines"} set`);
        onClose();
      },
    );
  }

  const sample = `data:text/csv;charset=utf-8,${encodeURIComponent("email,managerEmail\nrep@yourcompany.com,manager@yourcompany.com\n")}`;
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto rounded-none sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Import reporting lines</DialogTitle>
          <DialogDescription>An Excel or CSV file with each member&apos;s email and their manager&apos;s email. An empty manager clears it. Each row is checked as an edit here is, so the file can&apos;t make a loop.</DialogDescription>
        </DialogHeader>
        <a className="text-xs underline" href={sample} download="reporting-lines-sample.csv">Download a sample file</a>
        <input type="file" accept={SHEET_ACCEPT} aria-label="Reporting lines file" disabled={busy} className="text-xs"
          onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) choose(f); }} />
        {asking && <TabChoice sheet={asking} disabled={busy} onPick={(tab) => check(asking, { tab })} />}
        {table && <SheetReading table={table} disabled={busy} onChange={(choice) => check(table.sheet, choice)} />}
        {preview && (
          <table className="w-full text-xs">
            <thead className="text-left text-muted-foreground"><tr><th className="py-1">Row</th><th className="py-1">Member</th><th className="py-1">Manager</th><th className="py-1">Result</th></tr></thead>
            <tbody>
              {preview.map((l) => (
                <tr key={l.row} className="border-t border-border">
                  <td className="py-1 pr-2 font-mono">{l.row}</td>
                  <td className="py-1 pr-2">{l.email}</td>
                  <td className="py-1 pr-2">{l.manager ?? (l.status === "cleared" ? "None" : "")}</td>
                  <td className={cn("py-1", l.status === "refused" && "text-destructive")}>{STATUS[l.status]}{l.message ? `: ${l.message}` : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <DialogFooter>
          <button type="button" className={btn} onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className={primary} disabled={busy || !changes} onClick={() => void apply()}>
            {preview ? `Set ${changes} ${changes === 1 ? "line" : "lines"}` : "Set lines"}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
