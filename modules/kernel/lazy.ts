/**
 * Values built on first read. Convex evaluates every module a function's file imports on each uncached run
 * (docs/dev-loop.md, "What a Convex query loads"), so a table, schema or pattern that only some calls need is built
 * by the call that reads it. Pure: no imports.
 */

/** `build`'s value, built on the first call and kept. */
export function lazy<T>(build: () => T): () => T {
  let held: { value: T } | undefined;
  return () => (held ??= { value: build() }).value;
}

/** An object whose values are each built on first read. Its keys are there from the start, so `in`, Object.hasOwn and Object.keys build nothing. */
export function lazyObject<T extends object>(parts: { readonly [K in keyof T]: () => T[K] }): T {
  const out = {} as T;
  for (const key of Object.keys(parts) as (keyof T)[]) Object.defineProperty(out, key, { get: lazy(parts[key]), enumerable: true });
  return out;
}

/** A function whose own setup (a checker's shape, a table) runs on its first call. */
export function lazyFunction<A extends unknown[], R>(build: () => (...args: A) => R): (...args: A) => R {
  const held = lazy(build);
  return (...args) => held()(...args);
}
