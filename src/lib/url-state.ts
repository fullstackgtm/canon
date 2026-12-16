"use client";

import { useCallback, useMemo } from "react";
import { useCurrentVisit } from "./use-current-visit";
import { useViewerSession } from "@/components/shell/viewer-session";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { parseUrlState, serializeUrlState, type UrlStateShape } from "./url-state-core";

export { parseUrlState, serializeUrlState } from "./url-state-core";

/**
 * Filter/sort/tab state stored in the URL query string so it survives
 * navigation and can be shared. Values equal to the default are omitted.
 *
 *   const [state, setState] = useUrlState({ q: "", sort: "name" });
 *   setState({ sort: "created" });
 */
export function useUrlState<T extends UrlStateShape>(
  defaults: T,
): [T, (patch: Partial<T>, opts?: { push?: boolean }) => void] {
  const session = useViewerSession();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const current = useCurrentVisit(session, pathname, searchParams.toString());
  // Callers usually pass an inline object literal; key on its content.
  const defaultsKey = JSON.stringify(defaults);

  const state = useMemo(
    () => parseUrlState(searchParams, JSON.parse(defaultsKey) as T),
    [searchParams, defaultsKey],
  );

  const setState = useCallback(
    (patch: Partial<T>, opts?: { push?: boolean }) => {
      if (!current()) return;
      const qs = serializeUrlState(
        searchParams.toString(),
        JSON.parse(defaultsKey) as T,
        patch,
      );
      // A pushed entry is one the back button undoes, such as opening a dialog.
      router[opts?.push ? "push" : "replace"](qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [router, pathname, searchParams, defaultsKey, current],
  );

  return [state, setState];
}
