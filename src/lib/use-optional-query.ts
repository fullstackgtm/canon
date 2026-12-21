"use client";

import { useMemo } from "react";
import { useQueries, type OptionalRestArgsOrSkip, type RequestForQueries } from "convex/react";
import { getFunctionName, type FunctionReference, type FunctionReturnType } from "convex/server";
import { convexToJson, jsonToConvex, type Value } from "convex/values";

/**
 * A query the page can do without: null when it failed, instead of throwing to the nearest error screen, and undefined
 * while it loads. Convex runs a failed query again when its data changes, so the value can still arrive. Use useQuery
 * for what the page is about.
 */
export function useOptionalQuery<Q extends FunctionReference<"query">>(query: Q, ...[args = {}]: OptionalRestArgsOrSkip<Q>): FunctionReturnType<Q> | null | undefined {
  const name = getFunctionName(query);
  const key = args === "skip" ? null : JSON.stringify(convexToJson(args as Value));
  const queries = useMemo((): RequestForQueries => {
    if (key === null) return {};
    return { value: { query, args: jsonToConvex(JSON.parse(key)) as Record<string, Value> } };
    // `query` is a new proxy on every access; its name is what identifies it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, key]);
  const { value } = useQueries(queries) as { value?: FunctionReturnType<Q> | Error };
  return value instanceof Error ? null : value;
}
