"use client";

import { useSyncExternalStore, type ReactNode } from "react";

import { useQuery } from "convex/react";
import { usePathname } from "next/navigation";
import { api } from "../../convex/_generated/api";
import { ACTION_INTEGRATIONS, INTEGRATIONS_AVAILABLE, integrationNeeds, MAILBOX_FEATURES, type IntegrationFeature } from "../../convex/lib/integrationsAvailable.ts";
import { ACTION_CAPABILITIES } from "../../convex/lib/providers/registry.ts";
import type { ProviderCapability } from "../../modules/kernel/providers.ts";

const subscribe = () => () => {};

/** False while the page is as the server drew it, which knows no address bar and no cached answer. */
export const useHydrated = () => useSyncExternalStore(subscribe, () => true, () => false);

export function useIntegrationAvailable(feature: IntegrationRequirement): boolean {
  const available = useQuery(api.integrationsAvailable.status);
  return (typeof feature === "string" ? [feature] : feature).some((key) => available?.[key] === true);
}

/** Whether to name server settings: only to someone who may be running this install. */
export const useShowKeys = () => useQuery(api.providers.settings)?.showKeys === true;

export type IntegrationRequirement = IntegrationFeature | readonly IntegrationFeature[];

export function IntegrationGate({ feature, children, note = false, otherwise = null }: { feature: IntegrationRequirement; children: ReactNode; note?: boolean; /** Shown in its place where the feature is off. */ otherwise?: ReactNode }) {
  const available = useQuery(api.integrationsAvailable.status);
  // A cached Convex result may arrive before hydration; SSR rendered this gate empty.
  const hydrated = useHydrated();
  const showKeys = useShowKeys();
  if (!hydrated || !available) return null;
  const features = typeof feature === "string" ? [feature] : feature;
  if (!features.some((key) => available[key])) return note ? <p className="p-4 text-sm text-muted-foreground">This feature is off here.{showKeys && ` ${features.filter((key) => key !== "ownMailbox").map(integrationNeeds).join(" or ")}.`}</p> : otherwise;
  return children;
}

const ROUTES: readonly [string, IntegrationRequirement][] = [
  ["/dashboard/settings/billing", "billing"],
  ["/dashboard/settings/email-logging", "emailLog"],
  ["/dashboard/integrations/chatgpt", "chatgpt"],
  ["/dashboard/integrations/claude", "claude"],
  ["/dashboard/integrations/ai-key", "aiKey"],
  ["/dashboard/integrations/gmail", MAILBOX_FEATURES],
  ["/dashboard/integrations/linkedin", "unipile"],
  ["/dashboard/integrations/dialer", "dialer"],
  ["/dashboard/m/dialer", "dialer"],
  ["/dashboard/fields", ["chatgpt", "openrouter"]],
  ["/dashboard/agents", "chatgpt"],
];

export function IntegrationRoutes({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const feature = ROUTES.find(([path]) => pathname === path || pathname.startsWith(`${path}/`))?.[1];
  return feature ? <IntegrationGate feature={feature} note>{children}</IntegrationGate> : children;
}

export function IntegrationReport() {
  const available = useQuery(api.integrationsAvailable.status);
  const showKeys = useShowKeys();
  if (!available) return null;
  return <section className="mt-6 border border-border p-4" aria-label="Deployment integrations">
    <h2 className="mb-3 font-medium">Deployment integrations</h2>
    <dl className="space-y-2 text-sm">
      {(Object.keys(INTEGRATIONS_AVAILABLE) as IntegrationFeature[]).filter((feature) => feature !== "ownMailbox" || available[feature]).map((feature) => <div key={feature} className="flex flex-wrap justify-between gap-x-4">
        <dt>{INTEGRATIONS_AVAILABLE[feature].label}</dt>
        <dd className="text-muted-foreground">{available[feature] ? "On" : showKeys ? `Off. ${integrationNeeds(feature)}` : "Off"}</dd>
      </div>)}
    </dl>
  </section>;
}

/** Whether a provider serves `capability` in this workspace: its own key or the deployment's (Settings → Data providers). Undefined until known. */
export function useCapability(capability: ProviderCapability): boolean | undefined {
  return useQuery(api.providers.settings)?.capabilities.some((c) => c.capability === capability && c.ready);
}

/** Children only where a provider serves `capability`. */
export function CapabilityGate({ capability, children }: { capability: ProviderCapability; children: ReactNode }) {
  return useCapability(capability) ? children : null;
}

export function IntegrationActionGate({ action, children }: { action: string; children: ReactNode }) {
  const capability = ACTION_CAPABILITIES[action];
  if (capability) return <CapabilityGate capability={capability}>{children}</CapabilityGate>;
  const feature = ACTION_INTEGRATIONS[action];
  return feature ? <IntegrationGate feature={feature}>{children}</IntegrationGate> : children;
}
