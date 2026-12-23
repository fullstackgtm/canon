"use client";

import Link from "next/link";
import { SelectField } from "@/components/ui/select";
import { can } from "../../../../convex/lib/capabilities";
import { actionLabel } from "@/components/approval-review";
import { toast } from "@/lib/toast";
import { FormEvent, Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useMutation, useQuery } from "convex/react";
import { AlertTriangle, Loader2, ShieldCheck, ShieldX, TerminalSquare } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import { ViewFrame } from "@/components/dashboard";
import { SettingsTabs } from "../settings/settings-ui";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { isPairingCode } from "@/lib/cliPairing";
import type { Id } from "../../../../convex/_generated/dataModel";

function formatTimestamp(value: number | null) {
  if (!value) return "never";
  return new Date(value).toLocaleString();
}

type Choices = { access: "readOnly" | "readWrite"; approvals?: "ask" | "automatic"; renews: boolean };
const defaults: Choices = { access: "readWrite", approvals: "ask", renews: false };
const button = "rounded-lg border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50";

function AccessChoices({ value, change, disabled }: { value: Choices; change: (next: Choices) => void; disabled?: boolean }) {
  const admin = useQuery(api.users.me)?.role === "admin";
  const policy = useQuery(api.mcpApprovals.policy);
  const readOnly = value.access === "readOnly";
  const modes = { automatic: "Run immediately", agent: "Agent confirms", elicitation: "Confirm in client", browser: "Approve in Canon" };
  const row = "flex flex-wrap items-center justify-between gap-1";
  return <fieldset disabled={disabled} className="space-y-2 text-sm">
    <label className={row}>Access
      <SelectField aria-label="Access" value={value.access} disabled={disabled}
        options={[{ value: "readWrite", label: "Read and write" }, { value: "readOnly", label: "Read only" }]}
        onValueChange={v => change(v === "readOnly" ? { ...value, access: "readOnly", approvals: "ask" } : { ...value, access: "readWrite" })} />
    </label>
    <label className={row}>Dangerous actions
      <SelectField aria-label="Dangerous actions" value={value.approvals ?? "workspace"} disabled={disabled || readOnly}
        options={[...(value.approvals ? [] : [{ value: "workspace", label: "Follows the workspace rule", disabled: true }]), { value: "ask", label: "Ask me" }, { value: "automatic", label: "Run without asking", disabled: !admin }]}
        onValueChange={v => change({ ...value, approvals: v === "automatic" ? "automatic" : "ask" })} />
    </label>
    <label className={row}>Token lifetime
      <SelectField aria-label="Token lifetime" value={value.renews ? "renew" : "fixed"} disabled={disabled}
        options={[{ value: "fixed", label: "Ends after 90 days" }, { value: "renew", label: "Stays while used" }]}
        onValueChange={v => change({ ...value, renews: v === "renew" })} />
    </label>
    <div className="space-y-1 text-xs leading-relaxed text-muted-foreground">
      {value.renews && <p>Use at least once every 90 days. Pair again after one year.</p>}
      {readOnly ? <p>This agent can read what you see. It cannot make changes or spend credits.</p> : <>
        <p>“Ask me” requires approval in Canon except for actions an admin has given their own rule. If you lose admin access, “Run without asking” switches to “Ask me” with the same exceptions.</p>
        <p>The older fullstackgtm CLI needs “Run without asking” to write to a CRM.</p>
        {policy && Object.keys(policy.overrides).length > 0 && <>
          <p>These actions keep their own rules.</p>
          <ul>{Object.entries(policy.overrides).map(([key, mode]) => <li key={key} className="break-words">{actionLabel(key)} · {modes[mode]}</li>)}</ul>
        </>}
        <Link className="underline" href="/dashboard/settings/approvals">Review approval rules</Link>
      </>}
    </div>
  </fieldset>;
}

function EditAccess({ id, original }: { id: Id<"cliTokens">; original: Choices }) {
  const save = useMutation(api.cliAuth.changeAccess);
  const [draft, setDraft] = useState<Choices | null>(null);
  const [busy, setBusy] = useState(false);
  const value = draft ?? original;
  async function persist() {
    setBusy(true);
    try {
      await save({ cliTokenId: id, access: value.access, approvals: value.approvals, renews: value.renews });
      setDraft(null);
      toast.success("Access updated");
    } catch (error) { toast.error(error instanceof Error ? error.message : "Could not change access"); }
    finally { setBusy(false); }
  }
  return <div className="mt-3 space-y-2">
    <AccessChoices value={value} change={setDraft} disabled={busy} />
    {draft && <button type="button" className={button} disabled={busy} onClick={persist}>Save changes</button>}
  </div>;
}

function ManualToken() {
  const user = useQuery(api.users.me);
  const create = useMutation(api.cliAuth.createToken);
  const [value, change] = useState(defaults);
  const [name, setName] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  if (!user || !can(user, "tokens.manage")) return null;
  async function issue() {
    setBusy(true);
    try {
      const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
      const token = "fsgtm_" + hex(crypto.getRandomValues(new Uint8Array(32)));
      const tokenHash = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));
      await create({ name, tokenHash, ...value });
      setSecret(token);
      change(defaults);
      setName("");
    } catch (error) { toast.error(error instanceof Error ? error.message : "Could not create token"); }
    finally { setBusy(false); }
  }
  return <section className="max-w-xl space-y-3 rounded-xl border border-border bg-card p-6 text-sm">
    <h2 className="font-medium">Create a token manually</h2>
    {secret ? <>
      <p>Copy this token now. You won’t see it again.</p>
      <input readOnly aria-label="New token" className="w-full border p-2 font-mono" value={secret} onFocus={e => e.target.select()} />
      <button className={button} onClick={() => setSecret("")}>Done</button>
    </> : <>
      <input aria-label="Agent name" placeholder="Agent name" className="w-full rounded-lg border border-input bg-background px-3 py-2" value={name} disabled={busy} onChange={e => setName(e.target.value)} />
      <AccessChoices value={value} change={change} disabled={busy} />
      <button className={button} disabled={busy || !name.trim()} onClick={issue}>Create token</button>
    </>}
  </section>;
}

function CliTokenList() {
  const tokens = useQuery(api.cliAuth.list);
  const revoke = useMutation(api.cliAuth.revoke);
  const [revoking, setRevoking] = useState<{ id: Id<"cliTokens">; name: string } | null>(null);

  if (!tokens || tokens.length === 0) return null;

  return (
    <div className="max-w-xl rounded-xl border border-border bg-card p-4 sm:p-6">
      <h2 className="mb-1 text-sm font-medium">Paired agents</h2>
      <p className="mb-4 text-sm text-muted-foreground">
        Devices supply their own names. Revoking a token ends access for every client that uses it.
      </p>
      <ul className="divide-y divide-border">
        {tokens.map((token) => (
          <li key={token._id} className="py-3 text-sm">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0 break-words">
                <div><bdi>{token.requesterLabel || "Unknown device"}</bdi> · {token.userName}</div>
                <div className="text-muted-foreground">
                  Paired {formatTimestamp(token.createdAt)} · last used {formatTimestamp(token.lastUsedAt)}
                  {token.expiresAt && <> · expires {formatTimestamp(token.expiresAt)}</>}
                </div>
              </div>
              {token.revokedAt || token.expired ? (
                <span className="text-muted-foreground">{token.revokedAt ? "revoked" : "expired"}</span>
              ) : (
                <button
                  type="button"
                  onClick={() => setRevoking({ id: token._id, name: `${token.requesterLabel || "Unknown device"} · ${token.userName}` })}
                  className="rounded-lg border border-border px-3 py-1.5 text-sm hover:bg-muted"
                >
                  Revoke
                </button>
              )}
            </div>
            {token.mine && !token.revokedAt && !token.expired
              ? <EditAccess key={[token.access, token.approvals, token.renews].join()} id={token._id} original={token} />
              : <p className="text-xs text-muted-foreground">{token.access === "readOnly" ? "Read only" : "Read and write"} · {token.approvals === "automatic" ? "Run without asking" : token.approvals === "ask" ? "Ask me" : "Follows the workspace rule"} · {token.renews ? "Stays while used" : "Fixed expiry"}</p>}
          </li>
        ))}
      </ul>
      {revoking && (
        <ConfirmDialog title={`Revoke ${revoking.name}?`} description="Every client using this token loses workspace access. To reconnect, start a new login." confirmLabel="Revoke" destructive
          onConfirm={async () => { await revoke({ cliTokenId: revoking.id }); }} onClose={() => setRevoking(null)} />
      )}
    </div>
  );
}

function CliAuthForm() {
  const searchParams = useSearchParams();
  const [choices, change] = useState(defaults);
  const approve = useMutation(api.cliAuth.approve);
  const codes = searchParams.getAll("code");
  const [code, setCode] = useState(codes.length === 1 ? codes[0] : "");
  const normalizedCode = code.trim().toUpperCase();
  const valid = isPairingCode(normalizedCode);
  const pending = useQuery(
    api.cliAuth.describe,
    valid ? { userCode: normalizedCode } : "skip",
  );
  const pairing = valid && pending?.requestId && pending.userCode === normalizedCode && !pending.provider &&
    typeof pending.requesterLabel === "string" && Number.isFinite(pending.createdAt) ? pending : null;
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<
    | { status: "approved" | "denied"; orgName: string | null; approvals?: Choices["approvals"] }
    | { status: "error"; message: string }
    | null
  >(null);

  async function decide(decision: "approved" | "denied") {
    if (!pairing || submitting) return;
    setSubmitting(true);
    try {
      const response = await approve({
        requestId: pairing.requestId, userCode: normalizedCode, decision,
        ...(decision === "approved" && choices.access === "readOnly" && { access: choices.access }),
        ...(decision === "approved" && choices.approvals === "automatic" && { approvals: choices.approvals }),
        ...(decision === "approved" && choices.renews && { renews: true }),
      });
      setResult(response);
    } catch (error) {
      setResult({
        status: "error",
        message: error instanceof Error ? error.message : "Approval failed",
      });
    } finally {
      setSubmitting(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void decide("approved");
  }

  return (
    <div className="max-w-xl rounded-xl border border-border bg-card p-4 sm:p-6">
      <div className="mb-4 flex items-center gap-3">
        <TerminalSquare className="h-6 w-6 text-muted-foreground" />
        <div>
          <h2 className="text-sm font-medium">Review a pairing request</h2>
          <p className="text-sm text-muted-foreground">
            Only approve a login you started. The agent will act as you here.
          </p>
        </div>
      </div>

      {result?.status === "approved" ? (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-background p-4 text-sm">
          <ShieldCheck className="h-5 w-5 shrink-0 text-primary" />
          <p>Paired with {result.orgName ?? "your organization"}.{" "}
            {result.approvals === "automatic" ? "Saved “Run without asking”." : result.approvals === "ask" ? "Saved “Ask me”." :
              "This agent follows the workspace rule. You can change it in the paired agents list."}{" "}
            Return to your device. If you used the Canon CLI, check the account with <code>canon whoami</code>.
          </p>
        </div>
      ) : result?.status === "denied" ? (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-background p-4 text-sm">
          <ShieldX className="h-5 w-5 text-destructive" />
          Pairing request denied.
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-4">

          <label className="block text-sm">
            <span className="mb-1 block text-muted-foreground">Pairing code</span>
            <input
              value={code}
              disabled={submitting}
              onChange={(event) => { setCode(event.target.value.toUpperCase()); change(defaults); setResult(null); }}
              placeholder="XXXX-XXXX"
              className="w-48 rounded-lg border border-input bg-background px-3 py-2 font-mono text-sm tracking-widest outline-none focus:border-primary"
            />
          </label>
          {valid && pending === undefined ? (
            <p role="status" className="text-sm text-muted-foreground">Checking the requester…</p>
          ) : valid && pending && !pending.requestId ? (
            <p role="status" className="text-sm text-muted-foreground">
              Canon needs to finish updating before you can review this request. Refresh the page after the update.
            </p>
          ) : normalizedCode && !pairing ? (
            <p className="text-sm text-muted-foreground">
              {valid ? "No pending CLI request is available. Check the code and your permission to manage API tokens, or start a new login." : "Enter the code from your terminal in the format XXXX-XXXX."}
            </p>
          ) : null}
          {pairing ? (
            <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/15 p-2 sm:p-4 text-sm">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
              <div>
                <div className="break-words">
                  Device name supplied by the agent: <bdi className="font-medium">{pairing.requesterLabel.trim() || "unknown device"}</bdi>.
                </div>
                <div className="text-muted-foreground">
                  Started {new Date(pairing.createdAt).toLocaleString()}. Deny if the code or name differs from your terminal.
                </div>
              </div>
            </div>
          ) : null}
          {pairing && <AccessChoices value={choices} change={change} disabled={submitting} />}
          {result?.status === "error" ? (
            <p className="text-sm text-destructive">{result.message}</p>
          ) : null}
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={submitting || !pairing}
              className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
            >
              {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Approve
            </button>
            <button
              type="button"
              disabled={submitting || !pairing}
              onClick={() => void decide("denied")}
              className="rounded-lg border border-border px-4 py-2 text-sm disabled:opacity-50"
            >
              Deny
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

export default function CliAuthPage() {
  return (
    <ViewFrame title="CLI Pairing" controls={<SettingsTabs current="api" />}>
      <div className="space-y-6">
        <Suspense fallback={null}>
          <CliAuthForm />
        </Suspense>
        <CliTokenList />
        <ManualToken />
      </div>
    </ViewFrame>
  );
}
