"use client";

import { useEffect, useState } from "react";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { lazyPart, PartFailed } from "@/lib/lazy-part";
import { api } from "../../../convex/_generated/api";
import { useViewerSession } from "./viewer-session";

// Off until we've tried the agent flow on dev; set NEXT_PUBLIC_AGENT_GATE=true at build to lock again.
const AGENT_GATE_ENABLED = process.env.NEXT_PUBLIC_AGENT_GATE === "true";

// Pages that stay usable while locked: approving a headless agent's pairing code.
const UNGATED_PREFIXES = ["/dashboard/cli-auth", "/dashboard/settings/approvals"];

/**
 * Whether the dashboard is locked behind agent onboarding. False unless
 * NEXT_PUBLIC_AGENT_GATE is on, while loading, and on deployments where /mcp is off (MCP_REMOTE_ENABLED): an
 * agent could never connect there, so the gate would never lift.
 */
export function useAgentGate(pathname: string): { locked: boolean; domain: string | null } {
  const session = useViewerSession();
  const agent = useOptionalQuery(api.agentConnections.mine, {});
  const [mcpLive, setMcpLive] = useState(false);
  useEffect(() => {
    if (!AGENT_GATE_ENABLED) return;
    // The protected-resource metadata is a 404 exactly when /mcp is.
    void session.run(
      (client) => client.step((signal) => fetch("/.well-known/oauth-protected-resource/mcp", { signal })),
      (res) => { setMcpLive(res.ok); },
      () => { setMcpLive(false); },
    );
  }, [session]);
  const ungated = UNGATED_PREFIXES.some((prefix) => pathname.startsWith(prefix));
  return { locked: mcpLive && agent?.connected === false && !ungated, domain: agent?.domain ?? null };
}

export function useOrigin(): string {
  const [origin, setOrigin] = useState(process.env.NEXT_PUBLIC_SITE_URL || "");
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setOrigin(window.location.origin);
  }, []);
  return origin;
}

const overlayPart = lazyPart(() => import("./agent-onboarding-overlay"));

/** The dialog over a locked dashboard, downloaded only when the dashboard is locked. */
export function AgentOnboardingOverlay({ domain }: { domain: string | null }) {
  const { part, failed } = overlayPart.usePart(true);
  if (part) return <part.OverlayPanel domain={domain} />;
  return failed ? <div className="fixed inset-0 z-50 flex items-center justify-center p-4"><div className="max-w-md border border-border bg-card"><PartFailed name="Agent setup" /></div></div> : null;
}
