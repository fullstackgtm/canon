"use client";

import { useEffect, useState } from "react";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { CONVEX_AUTH, LOCAL_AUTH } from "@/lib/authMode";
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
export function useAgentGate(pathname: string): { locked: boolean } {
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
  return { locked: mcpLive && agent?.connected === false && !ungated };
}

/** The address assistants connect to. An own install may be open at a second one, but signs them in at the one it is configured with. */
export function useOrigin(): string {
  const [origin, setOrigin] = useState(process.env.NEXT_PUBLIC_SITE_URL || "");
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setOrigin(window.location.origin);
    if (!LOCAL_AUTH && !CONVEX_AUTH) return;
    const gone = new AbortController();
    fetch("/.well-known/oauth-protected-resource/mcp", { signal: gone.signal })
      .then(async (res) => { if (res.ok) setOrigin(new URL((await res.json()).resource).origin); })
      .catch(() => {});
    return () => gone.abort();
  }, []);
  return origin;
}

const overlayPart = lazyPart(() => import("./agent-onboarding-overlay"));

/** The dialog over a locked dashboard, downloaded only when the dashboard is locked. */
export function AgentOnboardingOverlay() {
  const { part, failed } = overlayPart.usePart(true);
  if (part) return <part.OverlayPanel />;
  return failed ? <div className="fixed inset-0 z-50 flex items-center justify-center p-4"><div className="max-w-md border border-border bg-card"><PartFailed name="Agent setup" /></div></div> : null;
}
