"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import type { ViewerSession } from "@/lib/viewer-session";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { lazyPart, PartFailed } from "@/lib/lazy-part";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { inspectionHref, inspectionTarget, type RecordTarget } from "./record-target";
import { announceRecordsSaved, RecordDraftContext, RecordInspectionContext } from "./record-context";

// The dialog pulls in the whole record page (deal plays, module pages, the
// generated recipes). Load it only when a record is inspected, so the
// dashboard shell that mounts this provider on every route stays small.
const recordPart = lazyPart(() => import("./record-page"));

type DraftOwner = { identity: ViewerSession; generation: number; store: Map<string, Map<string, unknown>> };

function useDraftOwner(identity: DraftOwner["identity"]): DraftOwner {
  const [owner, setOwner] = useState<DraftOwner>(() => ({ identity, generation: 0, store: new Map() }));
  if (identity !== owner.identity) {
    const next = { identity, generation: owner.generation + 1, store: new Map() };
    setOwner(next);
    return next;
  }
  return owner;
}

export function RecordInspection({ children }: { children: ReactNode }) {
  const session = useViewerSession();
  const owner = useDraftOwner(session);
  const pathname = usePathname(), params = useSearchParams(), router = useRouter();
  const target = useMemo(() => inspectionTarget(params, pathname), [params, pathname]);
  const origin = useRef<string | null>(null);
  const open = useCallback((next: RecordTarget) => {
    if (!session.isActive()) return;
    const href = inspectionHref(pathname, params.toString(), next);
    if (target) router.replace(href, { scroll: false });
    else {
      origin.current = pathname;
      router.push(href, { scroll: false });
    }
  }, [session, router, pathname, params, target]);
  const close = () => {
    if (!session.isActive()) return;
    if (origin.current === pathname) {
      origin.current = null;
      router.back();
    } else router.replace(inspectionHref(pathname, params.toString(), null), { scroll: false });
  };
  useEffect(() => { if (!target || origin.current !== pathname) origin.current = null; }, [target, pathname]);
  const recordKey = target ? JSON.stringify([target.object, target.id]) : "";
  let drafts = owner.store.get(recordKey);
  if (!drafts) owner.store.set(recordKey, drafts = new Map());
  const { part: record, failed } = recordPart.usePart(target !== null);
  const context = useMemo(() => ({ target, open }), [target, open]);
  return <RecordInspectionContext.Provider value={context}>
    {children}
    {target && record && <RecordDraftContext.Provider value={drafts}>
      <record.RecordDialog key={`${owner.generation}:${recordKey}`} {...target} onClose={close} onSaved={(saves, objects, edits, provisional, moved) => announceRecordsSaved(session, saves, objects, edits, provisional, moved)} />
    </RecordDraftContext.Provider>}
    {target && !record && failed && <Dialog open onOpenChange={(on) => { if (!on) close(); }}>
      <DialogContent aria-describedby={undefined} className="rounded-none"><DialogTitle className="sr-only">Record</DialogTitle><PartFailed name="This record" /></DialogContent>
    </Dialog>}
  </RecordInspectionContext.Provider>;
}
