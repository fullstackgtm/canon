"use client";

import { AgentPermissions } from "@/components/agent-permissions";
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

function CliTokenList() {
  const tokens = useQuery(api.cliAuth.list);
  const revoke = useMutation(api.cliAuth.revoke);
  const [revoking, setRevoking] = useState<{ id: Id<"cliTokens">; name: string } | null>(null);

  if (!tokens || tokens.length === 0) return null;

  return (
    <div className="max-w-xl rounded-xl border border-border bg-card p-6">
      <h2 className="mb-1 text-sm font-medium">Paired agents</h2>
      <p className="mb-4 text-sm text-muted-foreground">
        Devices supply their own names. Revoking a token ends access for every client that uses it.
      </p>
      <ul className="divide-y divide-border">
        {tokens.map((token) => (
          <li key={token._id} className="flex items-center justify-between gap-4 py-3 text-sm">
            <div className="min-w-0 break-words">
              <div><bdi>{token.requesterLabel || "Unknown device"}</bdi> · {token.userName}</div>
              <div className="text-muted-foreground">
                Paired {formatTimestamp(token.createdAt)} · last used {formatTimestamp(token.lastUsedAt)}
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
    | { status: "approved" | "denied"; orgName: string | null }
    | { status: "error"; message: string }
    | null
  >(null);

  async function decide(decision: "approved" | "denied") {
    if (!pairing || submitting) return;
    setSubmitting(true);
    try {
      const response = await approve({
        requestId: pairing.requestId, userCode: normalizedCode, decision,
      });
      setResult({ status: decision, orgName: response.orgName });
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
    <div className="max-w-xl rounded-xl border border-border bg-card p-6">
      <div className="mb-4 flex items-center gap-3">
        <TerminalSquare className="h-6 w-6 text-muted-foreground" />
        <div>
          <h2 className="text-sm font-medium">Review a pairing request</h2>
          <p className="text-sm text-muted-foreground">
            Approve only a login you started on your device, such as <code>canon login</code> or{" "}
            <code>fullstackgtm login --via &lt;url&gt;</code>. The agent will act as you in this workspace.
          </p>
        </div>
      </div>

      {result?.status === "approved" ? (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-background p-4 text-sm">
          <ShieldCheck className="h-5 w-5 text-primary" />
          Paired with {result.orgName ?? "your organization"}. Return to your device. If you used the Canon CLI, check the account with <code>canon whoami</code>.
        </div>
      ) : result?.status === "denied" ? (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-background p-4 text-sm">
          <ShieldX className="h-5 w-5 text-destructive" />
          Pairing request denied.
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="mb-3"><AgentPermissions /></div>
          <label className="block text-sm">
            <span className="mb-1 block text-muted-foreground">Pairing code</span>
            <input
              value={code}
              disabled={submitting}
              onChange={(event) => { setCode(event.target.value.toUpperCase()); setResult(null); }}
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
            <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/15 p-4 text-sm">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
              <div>
                <div className="break-words">
                  The requester reports <bdi className="font-medium">{pairing.requesterLabel.trim() || "unknown device"}</bdi> as its device name.
                </div>
                <div className="text-muted-foreground">
                  Started {new Date(pairing.createdAt).toLocaleString()}. Compare the code and device
                  with your terminal. If either differs, choose Deny.
                </div>
              </div>
            </div>
          ) : null}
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
      </div>
    </ViewFrame>
  );
}
