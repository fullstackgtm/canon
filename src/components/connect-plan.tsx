"use client";

import { useState } from "react";
import Link from "next/link";
import { AiKeyConnect } from "@/app/dashboard/integrations/ai-key-card";
import { ChatgptConnect } from "@/app/dashboard/integrations/chatgpt-card";
import { ClaudeConnect } from "@/app/dashboard/integrations/claude-card";
import { useClickPlan } from "@/lib/use-click-plan";

const link = "underline underline-offset-2 hover:text-foreground";

/** `plansOnly`: for what an own AI key doesn't run, such as looking through someone's messages. */
type Offer = { plansOnly?: boolean };

/** Sign in to a plan where the person needs it: ChatGPT, or Claude where this install can run it, or paste an own AI key. `chatgptFirst`: on ChatGPT's own page. */
export function ConnectPlan({ plansOnly = false, chatgptFirst = false }: Offer & { chatgptFirst?: boolean }) {
  const { offersClaude, offersKey, keySaved } = useClickPlan();
  const [chosen, setChosen] = useState<"chatgpt" | "claude" | "key" | null>(null);
  const ways = [
    { id: "chatgpt" as const, label: "Use a ChatGPT plan instead", offered: true },
    { id: "claude" as const, label: "Use a Claude plan instead", offered: offersClaude },
    { id: "key" as const, label: "Use an AI key instead", offered: offersKey && !plansOnly },
  ].filter((way) => way.offered);
  // Someone with a key saved who still has to connect something has a plan that stopped: the key's card says how to use it instead.
  const wanted = chosen ?? (keySaved && !chatgptFirst ? "key" : "chatgpt");
  const shown = ways.some((way) => way.id === wanted) ? wanted : "chatgpt";
  return (
    <div className="space-y-2">
      {shown === "key" ? <AiKeyConnect /> : shown === "claude" ? <ClaudeConnect /> : <ChatgptConnect />}
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {ways.filter((way) => way.id !== shown).map((way) => <button key={way.id} type="button" className={`text-sm ${link}`} onClick={() => setChosen(way.id)}>{way.label}</button>)}
      </div>
    </div>
  );
}

/** "ChatGPT or Claude plan or your own AI key", after "your", for a sentence that says what to connect. */
export function usePlanNames({ plansOnly = false }: Offer = {}) {
  const { offersClaude, offersKey } = useClickPlan();
  return `${offersClaude ? "ChatGPT or Claude plan" : "ChatGPT plan"}${offersKey && !plansOnly ? " or your own AI key" : ""}`;
}

/** The same in one line, with links: "Connect your ChatGPT or Claude plan or your own AI key". */
export function ConnectPlanLink({ lead = "Connect" }: { lead?: "Connect" | "connect" }) {
  const { offersClaude, offersKey } = useClickPlan();
  return <>{lead} your <Link href="/dashboard/integrations/chatgpt" className={link}>ChatGPT</Link>{offersClaude && <> or <Link href="/dashboard/integrations/claude" className={link}>Claude</Link></>} plan{offersKey && <> or <Link href="/dashboard/integrations/ai-key" className={link}>your own AI key</Link></>}</>;
}
