/**
 * One override rule (docs/module-objects.md, D16). A setting that more than one layer can hold resolves in one of two
 * ways, and says which: `nearest`, the closest layer that sets it wins whole, or `add`, every layer's entries hold and
 * the closest wins per key. Layers are given farthest from the person first: workspace, role, team, person.
 */

/** The closest layer's value, of those that set one. */
export function nearest<T>(layers: readonly (T | null | undefined)[]): T | null {
  for (let i = layers.length - 1; i >= 0; i--) if (layers[i] !== null && layers[i] !== undefined) return layers[i]!;
  return null;
}

/** Every layer's entries, closest layer first, one for each key. */
export function add<T>(layers: readonly (readonly T[])[], key: (entry: T) => string): T[] {
  const out = new Map<string, T>();
  for (let i = layers.length - 1; i >= 0; i--) for (const entry of layers[i]!) if (!out.has(key(entry))) out.set(key(entry), entry);
  return [...out.values()];
}
