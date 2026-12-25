"use client";

import { useState } from "react";
import Link from "next/link";
import { ChatgptConnect } from "@/app/dashboard/integrations/chatgpt-card";
import { ClaudeConnect } from "@/app/dashboard/integrations/claude-card";
import { useClickPlan } from "@/lib/use-click-plan";

const link = "underline underline-offset-2 hover:text-foreground";

/** Sign in to a plan where the person needs it: ChatGPT, or Claude where this install can run it. */
export function ConnectPlan() {
  const { offersClaude } = useClickPlan();
  const [claude, setClaude] = useState(false);
  const onClaude = claude && offersClaude;
  return (
    <div className="space-y-2">
      {onClaude ? <ClaudeConnect /> : <ChatgptConnect />}
      {offersClaude && <button type="button" className={`text-sm ${link}`} onClick={() => setClaude(!onClaude)}>{onClaude ? "Use a ChatGPT plan instead" : "Use a Claude plan instead"}</button>}
    </div>
  );
}

/** "your ChatGPT or Claude plan", for a sentence that says what to connect. */
export function usePlanNames() {
  return useClickPlan().offersClaude ? "ChatGPT or Claude plan" : "ChatGPT plan";
}

/** The same in one line, with links: "Connect your ChatGPT or Claude plan". */
export function ConnectPlanLink({ lead = "Connect" }: { lead?: "Connect" | "connect" }) {
  const { offersClaude } = useClickPlan();
  return <>{lead} your <Link href="/dashboard/integrations/chatgpt" className={link}>ChatGPT</Link>{offersClaude && <> or <Link href="/dashboard/integrations/claude" className={link}>Claude</Link></>} plan</>;
}
