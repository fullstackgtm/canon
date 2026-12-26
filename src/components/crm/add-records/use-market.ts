"use client";

/** Live numbers for a search: the people the free source has for it, and the companies in its market. */
import { useEffect, useRef, useState } from "react";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../../../convex/_generated/api";
import { marketIsNarrow, type Market } from "../../../../convex/lib/addRecords";
import type { IcpSpec } from "../../../../modules/kernel/icpSpec";
import { useViewerSession } from "@/components/shell/viewer-session";

export type Preview = FunctionReturnType<typeof api.addRecords.previewMarket>;
export type MarketSize = FunctionReturnType<typeof api.addRecords.marketSizes>[number];

/** The free source refuses a fast run of searches, so a count waits until the sentence has been still this long. */
const PAUSE_MS = 800;

type Counted = { key: string; preview: Preview };

/** `shown` stays the last count that came back while a new one is fetched or after one fails. `off`: the search has no count to ask for. */
export function useMarketPreview(spec: IcpSpec, off = false) {
  const session = useViewerSession();
  const narrow = !off && marketIsNarrow(spec.market);
  const key = narrow ? JSON.stringify({ market: spec.market, persona: spec.persona, exclude: spec.exclude }) : null;
  const cache = useRef(new Map<string, Preview>());
  const [shown, setShown] = useState<Counted | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!key) return;
    let current = true;
    const args = JSON.parse(key) as Pick<IcpSpec, "market" | "persona" | "exclude">;
    const hit = cache.current.get(key);
    const timer = setTimeout(() => {
      if (hit) { setShown({ key, preview: hit }); setFailed(null); return; }
      void session.run((client) => client.action(api.addRecords.previewMarket, args), (preview) => {
        cache.current.set(key, preview);
        if (!current) return;
        setShown({ key, preview });
        setFailed(null);
      }, () => { if (current) setFailed(key); });
    }, hit ? 0 : PAUSE_MS);
    return () => { current = false; clearTimeout(timer); };
  }, [key, session, attempt]);

  return {
    preview: shown?.preview ?? null,
    current: key !== null && shown?.key === key,
    failed: key !== null && failed === key,
    counting: key !== null && shown?.key !== key && failed !== key,
    retry: () => { setFailed(null); setAttempt((n) => n + 1); },
  };
}

/** Company counts per market, in the order given: the last ones while new ones load, and none if they can't. */
export function useMarketSizes(markets: readonly Market[]): { sizes: readonly MarketSize[]; loading: boolean } {
  const session = useViewerSession();
  const key = JSON.stringify(markets);
  const [sizes, setSizes] = useState<{ key: string; sizes: readonly MarketSize[] }>();
  useEffect(() => {
    const asked = JSON.parse(key) as Market[];
    if (!asked.length) return;
    let current = true;
    const timer = setTimeout(() => void session.run((client) => client.action(api.addRecords.marketSizes, { markets: asked }),
      (next) => { if (current) setSizes({ key, sizes: next }); },
      () => { if (current) setSizes({ key, sizes: [] }); }), 250);
    return () => { current = false; clearTimeout(timer); };
  }, [key, session]);
  return { sizes: sizes?.sizes ?? [], loading: markets.length > 0 && sizes?.key !== key };
}

/** Companies a market has that the workspace doesn't, or null when either count is unknown. */
export const missing = (size: MarketSize | undefined) => (size && size.market !== null && size.have !== null ? Math.max(0, size.market - size.have) : null);
