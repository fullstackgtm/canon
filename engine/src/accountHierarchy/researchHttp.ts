import { publicHttpGet } from "../publicHttp.ts";
import { htmlToText, RESEARCH_PAGE_HEADERS, MAX_PAGE_BYTES, type PageReader } from "./research.ts";

/** Node entry points can pin public DNS results to the request socket. */
export const fetchPublicResearchPage: PageReader = async (url) => {
  try {
    const response = await publicHttpGet(url, { headers: RESEARCH_PAGE_HEADERS, maxBytes: MAX_PAGE_BYTES, timeoutMs: 20_000 });
    if (response.status < 200 || response.status >= 300) return { ok: false, detail: `HTTP ${response.status}` };
    return { ok: true, text: htmlToText(new TextDecoder().decode(response.body)) };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
};
