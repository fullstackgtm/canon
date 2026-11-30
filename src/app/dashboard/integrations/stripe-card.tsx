"use client";

import { useState } from "react";
import Link from "next/link";
import { useAction, useMutation, useQuery } from "convex/react";
import { Download, ExternalLink, KeyRound, Loader2, Unplug } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import { toast } from "@/lib/toast";
import { getErrorMessage } from "@/lib/utils";

/**
 * Stripe connection in the rail. The import and its booking review live on
 * their own page, /dashboard/integrations/stripe (docs/revenue-contracts.md).
 */
export function StripeControls() {
  const status = useQuery(api.stripe.status);
  const connect = useAction(api.stripeActions.connect);
  const getAuthUrl = useAction(api.stripeActions.getAuthUrl);
  const [showKey, setShowKey] = useState(false);
  const disconnect = useMutation(api.stripe.disconnect);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);

  async function run(work: () => Promise<void>) {
    setBusy(true);
    try {
      await work();
    } catch (cause) {
      void toast.error(getErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  if (status === undefined) return null;
  if (!status.connected && status.oauthAvailable && !showKey) {
    return (
      <div data-testid="stripe-card" className="space-y-2">
        <p className="text-sm text-muted-foreground">
          Approve read-only access to customers, subscriptions, invoices and products in Stripe.
        </p>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              const { authUrl } = await getAuthUrl({});
              window.location.assign(authUrl);
            })
          }
          className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ExternalLink className="h-4 w-4" />} Connect Stripe
        </button>
        <button type="button" onClick={() => setShowKey(true)} className="block text-xs text-muted-foreground underline">
          Use a restricted key instead
        </button>
      </div>
    );
  }
  if (!status.connected) {
    return (
      <form
        data-testid="stripe-card"
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            await connect({ secretKey: key });
            setKey("");
            void toast.success("Stripe connected");
          });
        }}
      >
        <p className="w-full text-sm text-muted-foreground">
          Use a restricted key with read access to Customers, Subscriptions, Invoices and Products.
        </p>
        <input
          type="password"
          autoComplete="off"
          aria-label="Stripe restricted key"
          placeholder="rk_live_…"
          value={key}
          onChange={(e) => setKey(e.target.value)}
          className="w-full max-w-72 rounded-lg border border-input bg-background px-3 py-2 text-sm"
        />
        <button
          type="submit"
          disabled={busy || !key.trim()}
          className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />} Connect Stripe
        </button>
      </form>
    );
  }

  return (
    <div data-testid="stripe-card" className="space-y-3">
      <p className="text-xs text-muted-foreground">
        {status.method === "oauth" ? "Connected through the Canon CRM Stripe App" : "Connected with a restricted key"}
        {status.account ? ` · ${status.account}` : ""}
      </p>
      <div className="flex flex-wrap gap-2">
        <Link
          href="/dashboard/integrations/stripe"
          className="inline-flex items-center gap-2 rounded-lg bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
        >
          <Download className="h-4 w-4" /> Import and review
        </Link>
        <button
          type="button"
          disabled={busy}
          onClick={() => void run(async () => { await disconnect({}); void toast.success("Stripe disconnected"); })}
          className="inline-flex items-center gap-2 rounded-lg border border-input px-3 py-2 text-sm hover:bg-muted disabled:opacity-50"
        >
          <Unplug className="h-4 w-4" /> Disconnect
        </button>
      </div>
    </div>
  );
}
