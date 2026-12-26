/** What was said on recorded calls, as the search by remembered words finds it (lib/objects/textSearch.ts): each hit is the record its meeting is about. */
import { internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import type { ActionCtx } from "../../_generated/server";
import { rowsById } from "../../associations";
import type { ActionCaller } from "../../records";
import { hiddenFields, may } from "../access";
import type { RegisterListRow } from "../objects/listSpec";
import { compileTextSearch, TARGET_TITLE, textHits, type TextEntry, type TextHit, type TextRecord } from "../objects/textSearch";
import type { RecordClient } from "../recordClient";
import { meetingWordsSeen } from "../scopedRecordClient";

export async function saidInCalls(ctx: ActionCtx, client: RecordClient, caller: ActionCaller, req: { q: string; limit?: number; objects?: string[] }): Promise<TextHit[]> {
  const s = compileTextSearch(req);
  if (!s.words.length) return [];
  const orgId = caller.orgId as Id<"organizations">;
  const saying = await ctx.runQuery(internal.callImports.saying, { orgId, userId: caller.userId as Id<"users">, q: req.q });
  // Found by its recorded words only by someone who may have the meeting's own.
  const readable = await meetingWordsSeen(client, orgId, saying.map((c) => c.meetingId));
  const calls = saying.flatMap((c) => { const meeting = readable.get(c.meetingId); return meeting ? [{ ...c, title: (meeting.says ?? c).title }] : []; });
  if (!calls.length) return [];
  // A record is named only to someone who sees it and may read its name.
  const named = async (object: "contact" | "account", ids: string[]) => {
    const rows = ids.length && may(caller.access, object, "read") && !hiddenFields(caller.access, object).includes(TARGET_TITLE[object]) ? await rowsById(client, orgId, object, [...new Set(ids)]) : new Map<string, RegisterListRow>();
    return new Map([...rows].map(([id, r]): [string, TextRecord] => [id, { title: r.title, updatedAt: r.updatedAt, companyId: r.accountId ?? null }]));
  };
  const [contact, account] = await Promise.all([named("contact", calls.flatMap((c) => c.contactIds)), named("account", calls.flatMap((c) => c.accountIds))]);
  const deal = new Map(calls.flatMap((c) => (c.deal ? [[c.deal.id, c.deal] as const] : [])));
  const records = { deal, contact, account, lead: new Map<string, TextRecord>() };
  const seen = new Set<string>();
  const entries = calls.flatMap((c): TextEntry[] => {
    const refs = { deal: c.deal ? [c.deal.id] : [], contact: c.contactIds, account: c.accountIds };
    const about = (["deal", "contact", "account"] as const).filter((object) => refs[object].some((id) => records[object].has(id)));
    // One about records the caller sees none of is not found, as any other activity (textSearch.ts).
    if (seen.has(c.meetingId) || (c.linked && !about.length)) return [];
    if (s.objects && !s.objects.includes("meeting") && !about.some((object) => s.objects!.includes(object))) return [];
    seen.add(c.meetingId);
    return [{ object: "meeting", id: c.meetingId, title: c.title, updatedAt: c.updatedAt, at: c.at, texts: [{ field: "transcript", text: c.text }], refs }];
  });
  return textHits(entries, records, s);
}
