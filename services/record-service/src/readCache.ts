import type { Workspace } from "./workspace.ts";

const MAX_ENTRIES = 128;
const MAX_BYTES = 4 * 1024 * 1024;

function canonical(value: unknown) {
  return JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v);
}

// Include both UTC and local calendar dates so today() formula aggregates invalidate on midnight rollover regardless of DuckDB/OS timezone.
function dayKey(d: Date) {
  const local = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return `${d.toISOString().slice(0, 10)}|${local}`;
}

/** One LRU for all workspaces. Only committed generations on the current calendar day can be reused. */
export class ReadCache {
  private entries = new Map<string, string>();
  private bytes = 0;
  private readonly now: () => Date;

  constructor(now: () => Date = () => new Date()) {
    this.now = now;
  }

  async read<T>(w: Workspace | null, route: string, object: string, request: unknown, load: () => Promise<T>): Promise<T> {
    if (!w || w.writing) return load();
    const gen = w.writeGen;
    const day = dayKey(this.now());
    const key = JSON.stringify([w.id, route, object, canonical(request), gen, day]);
    const hit = this.entries.get(key);
    if (hit !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, hit);
      return JSON.parse(hit);
    }
    const result = await load();
    if (gen !== w.writeGen || w.writing || day !== dayKey(this.now()) || this.entries.has(key)) return result;
    const json = JSON.stringify(result);
    const size = 2 * (key.length + json.length);
    if (size <= MAX_BYTES) {
      while (this.entries.size >= MAX_ENTRIES || this.bytes + size > MAX_BYTES) {
        const [old, value] = this.entries.entries().next().value!;
        this.entries.delete(old);
        this.bytes -= 2 * (old.length + value.length);
      }
      this.entries.set(key, json);
      this.bytes += size;
    }
    return result;
  }
}
