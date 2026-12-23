"use client";

import { useWorkspaceMoney } from "../records/money";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "convex/react";
import type { Id } from "../../../convex/_generated/dataModel";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { actionCacheFor, actionKey, viewerHasUnrestrictedRecords } from "@/lib/action-cache";
import { getErrorMessage } from "@/lib/utils";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../../convex/_generated/api";
import { indexObjectDef, type ObjectDef } from "../../../convex/lib/objects/registry";
import { relationsOf } from "../../../convex/lib/objects/reportSpec";
import type { ReportSpec } from "../../../modules/kernel/reportValidators";
import type { ObjectDescription, TeamMember } from "../records/fields";
import { present, type FieldInfo, type Presented } from "./present";

export type RunResult = FunctionReturnType<typeof api.reports.run>;

const SYSTEM: Record<string, FieldInfo> = {
  recordTitle: { label: "Name", type: "text" },
  createdAt: { label: "Created", type: "datetime" },
  updatedAt: { label: "Last modified", type: "datetime" },
};

/** A field of the object `d` describes, or one of the register's own (name, created, last modified). */
export const info = (d: ObjectDescription | null | undefined, name: string): FieldInfo | undefined =>
  SYSTEM[name] ?? (d?.fields.find((f) => f.apiName === name) as FieldInfo | undefined);

/** The descriptions a report's labels come from: its object's, and each related object a key reads. */
export function useReportDescriptions(spec: Pick<ReportSpec, "object" | "groupBy"> | null) {
  const desc = useQuery(api.objects.describe, spec ? { object: spec.object, includeMethods: false } : "skip");
  const def = useMemo(() => (desc ? indexObjectDef(desc as unknown as ObjectDef) : null), [desc]);
  const relations = useMemo(() => (def && spec ? relationsOf(spec.object, def) : []), [def, spec]);
  const relObject = (i: number) => relations.find((r) => r.via === spec?.groupBy[i]?.via)?.object;
  const rel0 = useQuery(api.objects.describe, relObject(0) ? { object: relObject(0)!, includeMethods: false } : "skip");
  const rel1 = useQuery(api.objects.describe, relObject(1) ? { object: relObject(1)!, includeMethods: false } : "skip");
  return { desc, def, relations, keyDescs: [spec?.groupBy[0]?.via ? rel0 : desc, spec?.groupBy[1]?.via ? rel1 : desc] as const };
}

/** A run result as people read it, labelled from the result's own spec. */
export function usePresented(result: RunResult | null): Presented | null {
  const { currency } = useWorkspaceMoney();
  const team = useQuery(api.users.list) as TeamMember[] | undefined;
  const { desc, relations, keyDescs } = useReportDescriptions(result?.spec ?? null);
  if (!result) return null;
  const s = result.spec;
  const keyFields = s.groupBy.map((g, i) => info(keyDescs[i], g.field));
  return present(s, result, keyFields, s.measures.map((m) => (m.field ? info(desc, m.field) : undefined)), team ?? [], s.groupBy.map((g) => relations.find((r) => r.via === g.via)?.label), currency);
}

type RunArgs = { reportId: Id<"reports"> } | { spec: ReportSpec };
export type RunAnswer = { result?: RunResult; error?: string };

/**
 * Run a report as the viewer, once per `args`. A run the viewer saw in the last
 * 20 seconds draws at once while it runs again (lib/action-cache.ts); an error
 * always shows and is never kept.
 */
export function useReportRun(args: RunArgs | null): RunAnswer {
  const session = useViewerSession();
  const { mine: viewer } = useViewerSnapshot();
  const cacheable = viewerHasUnrestrictedRecords(viewer);
  const cacheableRef = useRef(cacheable);
  useLayoutEffect(() => { cacheableRef.current = cacheable; });
  const key = args ? actionKey("reports:run", args) : "";
  const cached = () => (key && cacheable ? actionCacheFor(session).get<RunResult>(key) : undefined);
  const [answer, setAnswer] = useState<RunAnswer & { key: string; session: typeof session }>(() => ({ key, session, result: cached() }));
  const current = answer.key === key && answer.session === session ? answer : { key, session, result: cached() };
  if (current !== answer) setAnswer(current);
  useEffect(() => {
    if (!key) return;
    let live = true;
    const cache = actionCacheFor(session);
    const token = cache.begin();
    const request = JSON.parse(key.slice("reports:run:".length)) as RunArgs;
    void session.run(
      (client) => client.action(api.reports.run, request),
      (result) => {
        if (!live) return;
        if (cacheableRef.current) cache.set(key, result, token);
        setAnswer({ key, session, result });
      },
      (cause) => {
        cache.delete(key);
        if (live) setAnswer({ key, session, error: getErrorMessage(cause) });
      },
    );
    return () => { live = false; };
  }, [key, session]);
  return { result: current.result, error: current.error };
}
