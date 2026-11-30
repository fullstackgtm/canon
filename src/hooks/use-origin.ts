import { useSyncExternalStore } from "react";

const never = () => () => {};

/**
 * This site's origin (`https://app.example`), or "" on the server and while hydrating, so a page that shows a full
 * link renders the same HTML on both sides instead of reading `window.location` during render.
 */
export function useOrigin(): string {
  return useSyncExternalStore(never, () => window.location.origin, () => "");
}
