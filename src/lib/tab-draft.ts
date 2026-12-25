import { useCallback, useState, type Dispatch, type SetStateAction } from "react";

/** What a person typed, kept in this tab until it is saved or discarded: a phone can drop the page while they are on a call. */
export function readKept<T>(key: string): T | null {
  try {
    return JSON.parse(window.sessionStorage.getItem(key) ?? "null") as T | null;
  } catch {
    return null;
  }
}

export function keep(key: string, value: unknown) {
  try {
    if (value === null) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, JSON.stringify(value));
  } catch { /* Kept for this visit. */ }
}

/** useState whose value is still there after the page is dropped and opened again in this tab. */
export function useKept<T>(key: string, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => readKept<T>(key) ?? initial);
  const set = useCallback<Dispatch<SetStateAction<T>>>((next) => setValue((was) => {
    const now = typeof next === "function" ? (next as (was: T) => T)(was) : next;
    keep(key, now);
    return now;
  }), [key]);
  return [value, set];
}

/** The drafts of the forms under it (RecordDraftContext), kept the same way under one key. */
export class KeptDrafts extends Map<string, unknown> {
  private readonly key: string;
  constructor(key: string) {
    super();
    this.key = key;
    for (const [field, value] of Object.entries(readKept<Record<string, unknown>>(key) ?? {})) super.set(field, value);
  }
  override set(field: string, value: unknown) {
    super.set(field, value);
    keep(this.key, Object.fromEntries(this));
    return this;
  }
  override clear() {
    super.clear();
    keep(this.key, null);
  }
}
