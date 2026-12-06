"use client";

import { useQuery } from "convex/react";
import { api } from "../../convex/_generated/api";

export function useClickPlan() {
  const chatgpt = useQuery(api.chatgptAuth.status);
  const claude = useQuery(api.claudeAuth.status);
  return {
    chatgpt,
    loading: chatgpt === undefined || claude === undefined,
    useClaude: chatgpt !== undefined && chatgpt?.status !== "connected" && claude?.status === "connected",
  };
}
