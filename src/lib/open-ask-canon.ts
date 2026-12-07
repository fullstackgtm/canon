/**
 * Opens the Ask Canon panel from anywhere (src/components/shell/ask-canon.tsx listens). `question` is sent at once in
 * a new thread, as ⌘K does; `draft` only fills a new thread's prompt, for a start the person finishes.
 */
export const OPEN_ASK_EVENT = "fsgtm:open-ask-canon";

export type OpenAskDetail = { question?: string; draft?: string };

export function openAskCanon(detail: OpenAskDetail = {}) {
  window.dispatchEvent(new CustomEvent<OpenAskDetail>(OPEN_ASK_EVENT, { detail }));
}
