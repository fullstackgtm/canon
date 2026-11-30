/**
 * localStorage that never throws. A private window, blocked site data or a full quota makes the browser's storage
 * throw on read or write; then values live in memory for this tab instead, so the page keeps working without them.
 */
const memory = new Map<string, string>();

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function storedGet(key: string): string | null {
  if (memory.has(key)) return memory.get(key) ?? null;
  try {
    return storage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function storedSet(key: string, value: string): void {
  try {
    const store = storage();
    if (store) {
      store.setItem(key, value);
      memory.delete(key);
      return;
    }
  } catch {
    // fall back to memory only
  }
  memory.set(key, value);
}

export function storedRemove(key: string): void {
  memory.delete(key);
  try {
    storage()?.removeItem(key);
  } catch {
    // nothing stored to remove
  }
}
