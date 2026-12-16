import type { ViewerSession } from "./viewer-session.ts";
import type { BriefFocus } from "../../convex/lib/ask/askLoop.ts";

/** Both event fields open editable drafts. Only the person submits the prompt. */
export const OPEN_ASK_EVENT = "fsgtm:open-ask-canon";
export type AskMode = "read" | "act";
export type AskSubject = BriefFocus & { title: string };
export type OpenAskDetail = { question?: string; draft?: string; mode?: AskMode; focus?: AskSubject };

export const SELLER_PROMPTS = [
  { label: "Plan my day", draft: "Review my open deals, recent meetings and overdue tasks. Pick the three most important follow-ups for today. For each, cite the record, explain why now and suggest one concrete next step." },
  { label: "Find deals at risk", draft: "Check open deals due this month and past due. Which ones lack a confirmed next step or have gone quiet? Cite the most recent evidence and date for each risk. Flag gaps in the data." },
  { label: "Draft a follow-up", draft: "Find my most recent customer meeting. Summarize what we agreed, who owns each step and any deadlines. Cite the meeting and draft a short follow-up email. Leave unconfirmed commitments out." },
];

const openedBy = new WeakMap<Event, ViewerSession>();

export function openAskCanon(session: ViewerSession, detail: OpenAskDetail = {}) {
  if (!session.isActive()) return;
  const event = new CustomEvent<OpenAskDetail>(OPEN_ASK_EVENT, { detail });
  openedBy.set(event, session);
  window.dispatchEvent(event);
}

export function currentAsk(session: ViewerSession, event: Event) {
  if (!session.isActive() || openedBy.get(event) !== session) return;
  return (event as CustomEvent<OpenAskDetail>).detail;
}

export function openRecordBrief(session: ViewerSession, focus: AskSubject) {
  openAskCanon(session, {
    focus,
    draft: "Brief me on this " + focus.object + ". What changed since the last conversation? Check recent meetings and messages, cite dated evidence for open commitments and risks, and recommend one next step. Flag anything you cannot verify.",
  });
}
