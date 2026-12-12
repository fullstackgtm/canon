/** Both event fields open editable drafts. Only the person submits the prompt. */
export const OPEN_ASK_EVENT = "fsgtm:open-ask-canon";

export type OpenAskDetail = { question?: string; draft?: string };

export function openAskCanon(detail: OpenAskDetail = {}) {
  window.dispatchEvent(new CustomEvent<OpenAskDetail>(OPEN_ASK_EVENT, { detail }));
}
