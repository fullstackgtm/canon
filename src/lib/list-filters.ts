"use client";

import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { serializeUrlState } from "./url-state-core";

type Fields = Record<string, string>;
type List = "contacts" | "accounts" | "deals";
type Preferences<T> = {
  storageOnly?: readonly (keyof T)[];
  urlOnly?: readonly (keyof T)[];
  previousKey?: string;
};

function readSaved<T extends Fields>(key: string, defaults: T, previousKey?: string): T {
  const value = { ...defaults };
  try {
    const raw = window.localStorage.getItem(key) ?? (previousKey ? window.localStorage.getItem(previousKey) : null);
    const saved = JSON.parse(raw ?? "null");
    for (const name in defaults) {
      if (typeof saved?.[name] === "string") value[name] = saved[name] as T[typeof name];
    }
  } catch { /* Storage may be unavailable or contain invalid JSON. */ }
  return value;
}

function save(key: string, value: Fields) {
  try { window.localStorage.setItem(key, JSON.stringify(value)); } catch { /* Filters still work for this visit. */ }
}

function hasFilterParams<T extends Fields>(params: Pick<URLSearchParams, "has">, defaults: T, options: Preferences<T>) {
  return Object.keys(defaults).some((name) => !options.urlOnly?.includes(name) && !options.storageOnly?.includes(name) && params.has(name));
}

function visible<T extends Fields>(params: Pick<URLSearchParams, "has" | "get">, defaults: T, saved: T, options: Preferences<T>): T {
  const explicit = hasFilterParams(params, defaults, options);
  const result = { ...saved };
  for (const name in defaults) {
    if (options.urlOnly?.includes(name) || (explicit && !options.storageOnly?.includes(name))) {
      result[name] = (params.get(name) ?? defaults[name]) as T[typeof name];
    }
  }
  return result;
}

export function useListFilters<T extends Fields>(list: List, memberId: string | undefined, defaults: T, options: Preferences<T> = {}): [T, (patch: Partial<T>) => void] {
  const params = useSearchParams();
  // A Canon member ID is specific to one user in one workspace.
  const key = memberId ? `canon.listFilters:${list}:${memberId}` : undefined;
  const current = useRef<{
    key: string | undefined;
    value: T;
    navigation?: { before: typeof params; after: string };
  } | null>(null);
  const pending = useRef<Partial<T>>({});
  const [snapshot, setSnapshot] = useState<typeof current.current>(null);
  const previousKey = options.previousKey;
  useEffect(() => {
    if (!key || current.current?.key === key) return;
    const patch = pending.current;
    pending.current = {};
    const saved = readSaved(key, defaults, previousKey);
    const value = { ...saved, ...patch };
    if (Object.keys(patch).length) save(key, value);
    current.current = { key, value };
    setSnapshot(current.current);
  }, [key, defaults, previousKey]);

  const active = snapshot?.key === key ? snapshot : null;
  const navigation = active?.navigation;
  // Next publishes search params in a transition. Keep controlled inputs current until then.
  const visibleParams = navigation?.before === params && navigation ? new URLSearchParams(navigation.after) : params;
  return [visible(visibleParams, defaults, active?.value ?? defaults, options), (patch) => {
    const location = window.location;
    const query = new URLSearchParams(location.search);
    const previous = current.current;
    const base = previous && previous.key === key ? previous.value : key ? readSaved(key, defaults, previousKey) : defaults;
    const next = { ...visible(query, defaults, base, options), ...patch };
    const urlPatch: Partial<T> = {};
    const editsFilters = Object.keys(patch).some((name) => !options.urlOnly?.includes(name));
    const explicit = hasFilterParams(query, defaults, options);
    const value = { ...base };
    for (const name in defaults) {
      if (options.urlOnly?.includes(name)) {
        if (Object.hasOwn(patch, name)) urlPatch[name] = next[name];
      } else if (editsFilters) {
        const inUrl = !options.storageOnly?.includes(name);
        value[name] = next[name];
        if (inUrl && (key || explicit)) urlPatch[name] = next[name];
        if (!key && (Object.hasOwn(patch, name) || (explicit && inUrl))) pending.current[name] = next[name];
      }
    }
    const search = serializeUrlState<T>(query.toString(), defaults, urlPatch);
    if (editsFilters) {
      if (key) save(key, value);
      current.current = { key, value, navigation: { before: params, after: search } };
      setSnapshot(current.current);
    }
    if (search !== query.toString()) {
      window.history.replaceState(null, "", `${location.pathname}${search ? `?${search}` : ""}${location.hash}`);
    }
  }];
}

export function useDebouncedFilter(value: string): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), 300);
    return () => clearTimeout(timer);
  }, [value]);
  return settled;
}
