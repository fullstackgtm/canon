"use client";

import { useState, type ReactNode } from "react";
import { useQuery } from "convex/react";
import { api } from "../../../../convex/_generated/api";
import type { CapabilityRow, ProviderId, ProviderRow } from "../../../../convex/lib/providers/registry";
import type { ProviderCost, ProviderLimit } from "../../../../modules/kernel/providers";
import { LoadingRows } from "@/components/dashboard";
import { TregCost, TregKeyForm } from "@/components/crm/turn-on-search";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { useViewerSession } from "@/components/shell/viewer-session";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import { DeeplineControls } from "../integrations/deepline-card";

const section = "space-y-3 border border-border bg-card p-4";

/** The form an admin sets a provider's workspace key with. Each stores the key sealed and never shows it again. */
const KEY_FORMS: Partial<Record<ProviderId, () => ReactNode>> = { deepline: () => <DeeplineControls /> };

export function costLabel(cost: ProviderCost, provider: string): string {
  if (cost === "free") return "Free";
  if (cost === "own_account") return `Billed by your ${provider} account`;
  return `${cost.credits} credit${cost.credits === 1 ? "" : "s"} per ${cost.per === "hit" ? "call that finds something" : "call"}`;
}

export function limitsLabel(limits: readonly ProviderLimit[]): string | null {
  if (!limits.length) return null;
  return limits.map((l) => `${l.max.toLocaleString("en-US")} ${l.counts === "hits" ? "hits" : "calls"} a ${l.per}`).join(", ");
}

/** Settings are named only for someone who may be running this install. */
function keySource(p: ProviderRow, showKeys: boolean): string {
  const names = p.keys.map((k) => k.label ?? k.name).join(" and ");
  if (p.source === "workspace") return `This workspace's own key (${names})`;
  return showKeys ? `This install's (${p.keys.map((k) => k.name).join(" and ")})${p.id === "treg" ? ", or the one saved above" : ""}` : "Canon's";
}

/** An own install's search key: saved here by its admin where the install sets none (convex/dataKey.ts). Nothing on the hosted app. */
function SearchKey() {
  const key = useQuery(api.dataKey.status);
  const session = useViewerSession();
  const [replacing, setReplacing] = useState(false);
  const [confirmDialog, ask] = useConfirm();
  if (!key) return null;
  const remove = async () => {
    if (!(await ask({ title: "Remove the treg key?", description: "Search stops for everyone in this workspace. Companies and people already added stay.", confirmLabel: "Remove", destructive: true }))) return;
    void session.run((client) => client.mutation(api.dataKey.remove, {}), () => { void viewerToast(session).success("Key removed."); }, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); });
  };
  return (
    <section className={section} aria-label="Search for companies and buyers" data-testid="search-key">
      <h2 className="font-medium">Search for companies and buyers</h2>
      <p className="text-sm text-muted-foreground">{key.from === "install" ? "On. Whoever runs this Canon set its treg key on the server."
        : key.from === "workspace" ? `On, with the treg key an admin saved on ${new Date(key.savedAt!).toLocaleDateString()}.`
        : key.maySave ? <>Off. It runs on treg, a separate data service. Sign in at <a href="https://treg.to" target="_blank" rel="noreferrer" className="text-primary underline underline-offset-2">treg.to</a> with GitHub, Google or an email code, make an API key there and paste it here.</>
        : "Off. An admin can turn it on here with a key from treg."}</p>
      {key.maySave && (key.from === null || replacing) && <><TregKeyForm label={replacing ? "Replace the key" : undefined} onSaved={() => setReplacing(false)} /><TregCost /></>}
      {key.maySave && key.from === "workspace" && (
        <div className="flex flex-wrap gap-2">
          <button type="button" className="view-action" onClick={() => setReplacing(!replacing)}>{replacing ? "Keep the current key" : "Replace the key"}</button>
          <button type="button" className="view-action" onClick={() => void remove()}>Remove the key</button>
        </div>
      )}
      {confirmDialog}
    </section>
  );
}

export function ProvidersTab() {
  const settings = useQuery(api.providers.settings);
  if (settings === undefined) return <LoadingRows count={3} height="h-24" />;
  if (settings === null) return <p className="text-sm text-muted-foreground">Sign in to see this workspace's providers.</p>;
  return (
    <div className="max-w-3xl space-y-4">
      <p className="text-sm text-muted-foreground">
        A capability runs on this workspace&apos;s own key first, then on Canon&apos;s. Keys are never shown.
      </p>
      <SearchKey />
      {settings.capabilities.map((c) => <Capability key={c.capability} row={c} canManage={settings.canManage} showKeys={settings.showKeys} />)}
    </div>
  );
}

function Capability({ row, canManage, showKeys }: { row: CapabilityRow; canManage: boolean; showKeys: boolean }) {
  const serving = row.providers.find((p) => p.serving);
  return (
    <section className={section} aria-label={row.label} data-testid={`capability-${row.capability}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-medium">{row.label}</h2>
        <span className={`text-xs ${serving ? "text-foreground" : "text-muted-foreground"}`}>{serving ? `${serving.label} · ${costLabel(serving.cost, serving.label)}` : "Bring your own key"}</span>
      </div>
      {!serving && row.reason && <p className="text-xs text-muted-foreground">{row.reason}</p>}
      <ul className="divide-y divide-border border-t border-border">
        {row.providers.map((p) => {
          const form = KEY_FORMS[p.id];
          const limits = limitsLabel(p.limits);
          /** Its key is there and it still can't run: treg charges for this, and paid lookups are off. */
          const paidOff = showKeys && p.source === "deployment" && !p.ready && p.keys.every((k) => k.set);
          return (
            <li key={p.id} className="space-y-1 py-3 text-sm">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-medium">{p.label}</span>
                <span className="text-xs text-muted-foreground">{p.serving ? "Serving" : p.ready ? "Ready, runs if the first misses" : p.source === "workspace" ? "No key yet" : "Not set up here"}</span>
              </div>
              <dl className="grid grid-cols-[8rem_1fr] gap-x-3 gap-y-1 text-xs">
                <dt className="text-muted-foreground">Key</dt><dd>{keySource(p, showKeys)}</dd>
                <dt className="text-muted-foreground">Cost</dt><dd>{paidOff ? "treg's own price, from the credit in your treg account" : <>{costLabel(p.cost, p.label)}{p.note ? `. ${p.note}` : ""}</>}</dd>
                {limits && <><dt className="text-muted-foreground">Limits</dt><dd>{limits}</dd></>}
                {p.consent.map((consent) => <span key={consent.terms} className="contents"><dt className="text-muted-foreground">Consent</dt><dd>{consent.terms}</dd></span>)}
              </dl>
              {p.source === "workspace" && form && (canManage ? <div className="pt-2">{form()}</div> : <p className="text-xs text-muted-foreground">An admin or manager sets this key.</p>)}
              {showKeys && p.source === "deployment" && !p.ready && p.keys.some((k) => !k.set) && <p className="text-xs text-muted-foreground">Whoever runs this Canon can set {p.keys.filter((k) => !k.set).map((k) => k.name).join(" and ")} on the server.</p>}
              {paidOff && <p className="text-xs text-muted-foreground">Paid lookups are off. Whoever runs this Canon can set TREG_PAID_CALLS=on on the server.</p>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
