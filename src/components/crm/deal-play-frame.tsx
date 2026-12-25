"use client";

/**
 * What a deal's page holds of its play (docs/deal-plays.md) before the play's own code, `deal-play.tsx`, has
 * downloaded: the read of dealPlays.get, which runs meanwhile, and the page's header. A page without a play never
 * downloads it.
 */
import { useCallback, useEffect, useState } from "react";
import { api } from "../../../convex/_generated/api";
import type { ControlPlane } from "../../../convex/dealPlays";
import type { PageSpec, PlayComponent, RecordComponent } from "../../../recipes";
import { PageSections, type Renderers } from "@/components/records/page-sections";
import { useViewerSession } from "@/components/shell/viewer-session";
import { lazyPart, PartFailed } from "@/lib/lazy-part";
import { getErrorMessage } from "@/lib/utils";
import type { ViewerClient } from "@/lib/viewer-session";
import { viewerToast } from "@/lib/viewer-toast";

export const playPart = lazyPart(() => import("./deal-play"));

type Team = ReadonlyArray<{ _id: string; name?: string }>;
export type Run = <T>(change: (client: ViewerClient) => Promise<T>, done?: string, publish?: (value: T) => undefined) => Promise<void>;

/** The sections drawn by the record page, including the pipeline stage rail. */
export type RecordRenderers = Pick<Renderers, Extract<RecordComponent | import("../../../recipes/data").DataComponent | "header", keyof Renderers>>;

/** `page` is the workspace recipe's `deal.page` slot. Every section, the play's and the record's, shows in its order. */
export function DealPlay({ streamId, amount, currency, closeDate, team, page, record, relationsKey, onRoster }: { onRoster?: (roster: { companyId: string | null; domain: string | null; members: string }) => void; relationsKey?: string; streamId: string; amount: number | null; currency: string | null; closeDate: string | null; team: Team | undefined; page: PageSpec; record: RecordRenderers }) {
  const session = useViewerSession();
  const { part, failed: partFailed } = playPart.usePart(true);
  const [data, setData] = useState<ControlPlane | null | undefined>(undefined);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback((client: ViewerClient) => client.action(api.dealPlays.get, { streamId }), [streamId]);
  useEffect(() => {
    let live = true;
    void session.run(load,
      (r) => { if (live) { setFailed(null); setData(r); } },
      (cause) => { if (live) { setData(null); setFailed(getErrorMessage(cause)); } },
    );
    return () => { live = false; };
  }, [load, session, relationsKey]);
  const members = JSON.stringify(data?.people.map((p) => [p.contactId, p.role]));
  const companyId = data?.deal.companyId;
  const domain = data?.deal.domain;
  useEffect(() => {
    if (members && companyId !== undefined) onRoster?.({ companyId, domain: domain ?? null, members });
  }, [onRoster, companyId, domain, members]);
  const running = data?.research?.status === "running" || data?.peopleResearch?.status === "running" || data?.stateRun?.status === "running";
  useEffect(() => {
    if (!running) return;
    let live = true;
    const t = setInterval(() => void session.run(load, (next) => { if (live) setData(next); }, () => {}), 4000);
    return () => { live = false; clearInterval(t); };
  }, [running, load, session, relationsKey]);
  const run = useCallback<Run>(async (change, done, publish) => {
    if (!session.isActive()) return;
    setBusy(true);
    await session.run(async (client) => {
      const result = await change(client);
      return { result, updated: await load(client) };
    }, ({ result, updated }) => {
      setBusy(false);
      setData(updated);
      publish?.(result);
      if (done) void viewerToast(session).success(done);
    }, (cause) => {
      setBusy(false);
      void session.run(load, (next) => { setData(next); }, () => {});
      void viewerToast(session).error(getErrorMessage(cause));
    });
  }, [load, session]);

  // While the play or its code loads, the page's header still says which deal this is. No other section shows yet: one
  // drawn now would be drawn anew inside the play, and a half-typed edit in it lost.
  if (data === undefined || (data && !part && !partFailed)) return <><PageSections object="deal" page={page.filter((s) => s.component === "header")} stage={null} renderers={{ ...NO_PLAY, ...record, header: (section, inner) => record.header(section, { ...inner, loading: true }) }} /><div className="my-4 border border-border bg-card p-4 text-sm text-muted-foreground">Loading the play…</div></>;
  const recordOnly = <PageSections object="deal" page={page} stage={null} renderers={{ ...NO_PLAY, ...record }} />;
  if (failed) return <><div role="alert" className="mb-6 border border-destructive/50 bg-card p-4 text-sm text-destructive">The play couldn&apos;t load. {failed}</div>{recordOnly}</>;
  if (data === null) return recordOnly;
  if (!part) return <><div className="mb-6 border border-destructive/50 bg-card"><PartFailed name="The play" /></div>{recordOnly}</>;
  return <part.Plane data={{ ...data, deal: { ...data.deal, amount, currency, closeDate } }} busy={busy} run={run} team={team} page={page} record={record} />;
}

/** The play's sections, drawn only once the play loads: none of them can show without it. */
export const NO_PLAY: Pick<Renderers, PlayComponent> = {
  queue: () => null, summary: () => null, fanOut: () => null, prep: () => null,
  plan: () => null, keeper: () => null, brief: () => null, accountMap: () => null, touches: () => null,
};
