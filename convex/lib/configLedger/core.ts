export type Actor = { person: string | null; via: "app" | "system" | { agent: string } | { rule: string } | { integration: string } };
export type Body<T> = { doc: T; live?: true } | { status: "active" | "paused" } | { removed: true } | { publish: number } | { discard: number; reason?: string };
export type Entry<T> = { seq: number; version?: number; parent: number | null; body: Body<T>; actor: Actor; createdAt: number; note?: string; restoredFrom?: number; decisionFor?: number };
export type Head = { seq: number; latest: number; live: number | null };
export type State<T> = { head: Head; entries: Entry<T>[] };
export const empty = <T>(): State<T> => ({ head: { seq: 0, latest: 0, live: null }, entries: [] });
export function documentAt<T>(entries: Entry<T>[], version: number): T {
  const entry = entries.find(e => e.version === version && "doc" in e.body);
  if (!entry || !("doc" in entry.body)) throw new Error("Document version not found");
  return entry.body.doc;
}
export function liveDocument<T>(state: State<T>): T | null {
  return state.head.live === null ? null : documentAt(state.entries, state.head.live);
}
export function openVersions<T>(entries: Entry<T>[]): Set<number> {
  const open = new Set<number>();
  let live: number | null = null;
  for (const entry of entries) {
    if ("status" in entry.body) continue;
    if ("publish" in entry.body) { live = entry.body.publish; open.clear(); }
    else if ("removed" in entry.body) { live = null; open.clear(); }
    else if ("discard" in entry.body) open.delete(entry.body.discard);
    else if (entry.restoredFrom !== undefined || ("doc" in entry.body && entry.body.live)) { live = entry.version!; open.clear(); }
    else if (entry.parent === live) open.add(entry.version!);
  }
  return open;
}
export function versionState<T>(head: Head, entry: Entry<T>, decision: Entry<T> | null, open: boolean) {
  decision ??= entry.restoredFrom !== undefined || ("doc" in entry.body && entry.body.live) ? entry : null;
  const status = head.live === entry.version ? "approved" : decision && "discard" in decision.body ? "rejected" : open ? "proposed" : "superseded";
  return { status, decidedBy: decision?.actor.person ?? undefined, decidedAt: decision?.createdAt, reason: decision && "discard" in decision.body ? decision.body.reason : undefined } as const;
}
export type Command<T> = { kind: "status"; status: "active" | "paused" } | { kind: "draft"; doc: T; parent: number | null } | { kind: "live"; doc: T; parent: number | null } | { kind: "publish"; version: number } | { kind: "discard"; version: number; reason?: string } | { kind: "revert"; version: number; parent: number | null } | { kind: "remove"; parent: number | null };
export function transition<T>(head: Head, target: Entry<T> | null, command: Command<T>, actor: Actor, now: number, open: boolean): { entry: Entry<T>; head: Head } {
  let body: Body<T>;
  let live = head.live;
  let latest = head.latest;
  const parent = head.live;
  if ("parent" in command && command.parent !== head.live) throw new Error(`Stale parent; current version is ${head.live}`);
  if (command.kind === "status") body = { status: command.status };
  else if (command.kind === "draft" || command.kind === "live") { body = { doc: command.doc, ...(command.kind === "live" ? { live: true as const } : {}) }; latest++; if (command.kind === "live") live = latest; }
  else if (command.kind === "remove") { body = { removed: true }; live = null; }
  else {
    if (!target || !("doc" in target.body) || target.version !== command.version) throw new Error("Document version not found");
    if (command.kind === "revert") { body = { doc: target.body.doc }; live = ++latest; }
    else {
      if (!open) throw new Error("This version is not an open draft");
      if (command.kind === "publish") {
        if (target.parent !== head.live) throw new Error(`Stale parent; current version is ${head.live}`);
        body = { publish: target.version }; live = target.version;
      } else body = { discard: target.version, ...(command.reason ? { reason: command.reason } : {}) };
    }
  }
  return {
    entry: { seq: head.seq + 1, ...("doc" in body ? { version: latest } : {}), parent, body, actor, createdAt: now,
      ...(command.kind === "revert" ? { restoredFrom: command.version } : {}),
      ...(command.kind === "publish" || command.kind === "discard" ? { decisionFor: command.version } : {}) },
    head: { seq: head.seq + 1, latest, live },
  };
}
export function apply<T>(state: State<T>, command: Command<T>, actor: Actor, now: number): State<T> {
  const target = "version" in command ? state.entries.find(e => e.version === command.version && "doc" in e.body) ?? null : null;
  const next = transition(state.head, target, command, actor, now, target?.version !== undefined && openVersions(state.entries).has(target.version));
  return { head: next.head, entries: [...state.entries, next.entry] };
}
