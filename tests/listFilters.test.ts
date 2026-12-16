import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as core from "../src/lib/url-state-core.ts";
import type { useListFilters } from "../src/lib/list-filters.ts";

const source = readFileSync(new URL("../src/lib/list-filters.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } });

function browser() {
  const storage = new Map<string, string>();
  const mount = (page: Parameters<typeof useListFilters>[0], query = "", preview = false) => {
    let active = true;
    const session = { isActive: () => active };
    let url = new URL(`https://example.test/dashboard/${page}${query}`);
    let params = url.searchParams;
    let index = 0;
    const slots: unknown[] = [];
    const effects = new Map<number, { deps: unknown[]; effect: () => void }>();
    const queued: (() => void)[] = [];
    const exports = {} as { useListFilters: typeof useListFilters };
    runInNewContext(outputText, {
      exports, URLSearchParams,
      window: {
        get location() { return url; },
        history: { replaceState: (_state: unknown, _title: string, href: string) => { url = new URL(href, url); } },
        localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) },
      },
      require: (id: string) => ({
        "./url-state-core": core,
        "@/components/shell/viewer-session": { useViewerSession: () => session },
        "@/components/shell/viewer-snapshot": { useViewerSnapshot: () => ({ mine: { preview } }) },
        "next/navigation": { useSearchParams: () => params },
        react: {
          useState(initial: unknown) {
            const slot = index++;
            if (!(slot in slots)) slots[slot] = initial;
            return [slots[slot], (value: unknown) => { slots[slot] = value; }];
          },
          useLayoutEffect(effect: () => void) { effect(); },
          useRef(current: unknown) {
            const slot = index++;
            return slots[slot] ??= { current };
          },
          useEffect(effect: () => void, deps: unknown[]) {
            const slot = index++;
            if (!deps.every((dep, i) => Object.is(dep, effects.get(slot)?.deps[i]))) queued.push(effect);
            effects.set(slot, { deps, effect });
          },
        },
      })[id],
    });
    return {
      revoke: () => { active = false; },
      url: () => url,
      publishUrl: () => { params = url.searchParams; },
      render<T extends Record<string, string>>(member: string | undefined, defaults: T, options?: Parameters<typeof useListFilters<T>>[3]) {
        const render = () => { index = 0; return exports.useListFilters(page, member, defaults, options); };
        const view = render();
        if (!queued.length) return view;
        queued.splice(0).forEach((effect) => effect());
        return render();
      },
    };
  };
  return { mount, storage };
}

test("reopening any of the three lists restores its latest filters and reset", () => {
  const { mount } = browser();
  const views = [
    { page: "contacts", defaults: { q: "", field: "", query: "", missing: "" }, options: { storageOnly: ["field", "query", "missing"] }, first: { q: "dir", field: "title", query: "director" }, latest: { q: "director", missing: "true" } },
    { page: "accounts", defaults: { q: "", status: "", segment: "", fill: "" }, options: { urlOnly: ["fill"] }, first: { q: "Acme", status: "qualified" }, latest: { segment: "enterprise" } },
    { page: "deals", defaults: { q: "", status: "open", owner: "", from: "" }, options: {}, first: { q: "Renewal", owner: "rep1" }, latest: { status: "all", from: "2026-01-01" } },
  ] as const;
  for (const { page, defaults: fields, options, first, latest } of views) {
    const defaults: Record<string, string> = fields;
    const firstVisit = mount(page);
    const [, apply] = firstVisit.render("member-A", defaults, options);
    apply(first);
    apply(latest);
    assert.deepEqual({ ...firstVisit.render("member-A", defaults, options)[0] }, { ...defaults, ...first, ...latest }, "controls show the latest edits before the router commits the URL");
    firstVisit.publishUrl();
    assert.equal(firstVisit.url().searchParams.get("q"), "q" in latest ? latest.q : first.q);
    assert.equal(firstVisit.url().searchParams.has("field"), false);
  }
  for (const { page, defaults: fields, options, first, latest } of views) {
    const defaults: Record<string, string> = fields;
    const returned = mount(page);
    const [restored, reset] = returned.render("member-A", defaults, options);
    assert.deepEqual({ ...restored }, { ...defaults, ...first, ...latest });
    assert.deepEqual({ ...mount(page).render("member-B", defaults, options)[0] }, defaults);
    reset(defaults);
    assert.deepEqual({ ...mount(page).render("member-A", defaults, options)[0] }, defaults);
  }
});

test("explicit links override saved URL filters without saving a transient dialog", () => {
  const { mount } = browser();
  const defaults = { q: "", status: "", fill: "" };
  const options = { urlOnly: ["fill"] } as const;
  mount("accounts").render("member-A", defaults, options)[1]({ q: "Acme", status: "qualified" });
  const linked = mount("accounts", "?q=&fill=import&other=kept#results");
  const [state, change] = linked.render("member-A", defaults, options);
  assert.deepEqual({ ...state }, { ...defaults, fill: "import" });
  change({ fill: "" });
  assert.equal(linked.url().searchParams.get("q"), "");
  assert.equal(linked.url().searchParams.has("fill"), false);
  assert.equal(linked.url().searchParams.get("other"), "kept");
  assert.equal(linked.url().hash, "#results");
  assert.deepEqual({ ...mount("accounts").render("member-A", defaults, options)[0] }, { ...defaults, q: "Acme", status: "qualified" });
});

test("edits made before identity loads merge into the member's saved filters", () => {
  const { mount, storage } = browser();
  const defaults = { q: "", field: "", sort: "" };
  const options = { storageOnly: ["field", "sort"] } as const;
  mount("contacts").render("member-A", defaults, options)[1]({ q: "old", field: "title", sort: "email" });
  const visit = mount("contacts");
  visit.render(undefined, defaults, options)[1]({ q: "director", field: "" });
  assert.equal(visit.render(undefined, defaults, options)[0].q, "director");
  assert.equal(storage.size, 1);
  assert.deepEqual({ ...visit.render("member-A", defaults, options)[0] }, { q: "director", field: "", sort: "email" });
  assert.deepEqual({ ...visit.render("member-B", defaults, options)[0] }, defaults);
});

test("preview and revoked list controls cannot overwrite a member's search or another page's URL", () => {
  const { mount } = browser();
  const defaults = { q: "" };
  const visit = mount("contacts");
  const [, update] = visit.render("member", defaults);
  update({ q: "private" });
  visit.revoke();
  update({ q: "late" });
  assert.equal(visit.url().searchParams.get("q"), "private");

  const preview = mount("contacts", "", true);
  const [initial, filter] = preview.render("member", defaults);
  assert.equal(initial.q, "");
  filter({ q: "preview" });
  assert.equal(preview.url().searchParams.get("q"), "preview");
  assert.equal(mount("contacts").render("member", defaults)[0].q, "private");
});

test("opportunities keeps the previous close date until new filters are saved or reset", () => {
  const { mount, storage } = browser();
  const defaults = { owner: "", from: "", to: "" };
  const options = { previousKey: "canon.deals.closeRange:member-A" };
  storage.set(options.previousKey, JSON.stringify({ from: "2026-01-01", to: 42 }));
  const [state, change] = mount("deals").render("member-A", defaults, options);
  assert.deepEqual({ ...state }, { ...defaults, from: "2026-01-01" });
  change(defaults);
  assert.deepEqual({ ...mount("deals").render("member-A", defaults, options)[0] }, defaults);
});
