// GENERATED from engine/src/portable/hash.ts by scripts/sync-object-core.ts. Edit the source, then rerun the script.
/**
 * FNV-1a (32-bit) over a string's UTF-16 code units: the stable short-id hash the engine uses for plan, run, finding
 * and schedule ids. Pure and free of Node imports, so default-runtime Convex modules can load it too. Not a
 * cryptographic hash: never use it to authenticate anything.
 */
export function fnv1a32(value: string, seed = 0x811c9dc5): number {
  let hash = seed;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** FNV-1a as eight lowercase hex digits. */
export const fnv1a = (value: string): string => fnv1a32(value).toString(16).padStart(8, "0");
