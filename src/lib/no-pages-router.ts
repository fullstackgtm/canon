/** What `next/router` is in the browser (next.config.ts). Clerk calls it only under a Pages Router, which this app hasn't got. */
export function useRouter(): never {
  throw new Error("This app has no Pages Router. Use next/navigation.");
}
