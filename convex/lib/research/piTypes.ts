import type { AgentSpec, FetchedPage, Subject } from "./agentLoop.ts";

/** Pure protocol types shared with `services/pi-runtime` (kept free of `convex/values`). */
export type PiFinding =
  | { status: "answered"; value: string; quote: string; sourceUrl: string; confidence: number }
  | { status: "unknown"; reason: string }
  | { status: "no_evidence"; reason: string }
  | { status: "error"; reason: string };

export type PiRecord = { stepId: string; spec: AgentSpec; subject: Subject };
export type PiNext = { kind: "record"; record: PiRecord } | { kind: "advance"; finished: boolean; completed: number };
export type PiLanding = { finished: boolean; completed: number };
export type PiRead = { page: FetchedPage | null };
