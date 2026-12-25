"use client";

import type { ReactNode } from "react";
import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import { LoadingRows } from "@/components/dashboard";
import { lazyPart, PartFailed } from "@/lib/lazy-part";

const cardPart = lazyPart(() => import("./suggested-icp"));

/**
 * "Who do you sell to?" above an empty list (`children`), when the workspace has no ICP (`ask`; undefined while that is
 * read). The two appear together, once the card is here and knows what to ask, so it never pushes the list down.
 */
export function FirstIcp({ ask, children }: { ask: boolean | undefined; children: ReactNode }) {
  const { part: card, failed } = cardPart.usePart(ask === true);
  const suggestion = useQuery(api.icpSuggestions.current, ask ? {} : "skip");
  const list = useQuery(api.icps.list, ask ? {} : "skip");
  if (ask === undefined || (ask && !failed && !(card && suggestion !== undefined && list !== undefined))) return <LoadingRows />;
  return (
    <>
      {ask && (card ? <card.SuggestedIcp className="mb-4" /> : <PartFailed name="“Who do you sell to?”" />)}
      {children}
    </>
  );
}
