// Stubs for the shared safety helpers, for render tests that load a page with a hand-written module map. They keep the
// helpers' real behavior where a page's output depends on it: a link renders only for an http(s) address.
import { createElement, type ReactNode } from "react";
import * as safeUrl from "../../convex/lib/safeUrl.ts";

type LinkProps = { href: unknown; fallback?: ReactNode; children?: ReactNode } & Record<string, unknown>;

export const SAFE_STUBS: Record<string, unknown> = {
  "@/lib/safeUrl": safeUrl,
  "@/components/ui/safe-external-link": {
    SafeExternalLink: ({ href, fallback = null, children, ...props }: LinkProps) => {
      const safe = safeUrl.safeHttpUrl(href);
      return safe ? createElement("a", { ...props, href: safe, target: "_blank", rel: "noreferrer noopener" }, children) : fallback;
    },
  },
  "@/lib/clipboard": { copyText: async () => true },
  "@/lib/safeStorage": { storedGet: () => null, storedSet: () => {}, storedRemove: () => {} },
  "@/hooks/use-origin": { useOrigin: () => "" },
  // Nothing that loads when it is wanted has loaded.
  "@/lib/lazy-part": { lazyPart: () => ({ warm: () => {}, usePart: () => ({ part: null, failed: false }) }), PartFailed: () => null },
  "@/components/ui/confirm-dialog": { ConfirmDialog: () => null, ReasonDialog: () => null, useConfirm: () => [null, async () => true] },
};
