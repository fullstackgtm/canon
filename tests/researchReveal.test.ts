import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";
import { parseHTML } from "linkedom";
import {
  act,
  createElement,
  createRef,
  useImperativeHandle,
  type ComponentType,
  type ReactNode,
} from "react";
import {
  buildStartingPlan,
  unknownTeamShape,
  type OnboardingAnswers,
} from "../convex/lib/startingPlan.ts";
import {
  availableScreens,
  requestedScreen,
  screenForKey,
} from "../src/app/start/research-reveal-state.ts";

test("navigation skips pending findings and reaches save with the first result", () => {
  assert.equal(screenForKey("offer", "End", availableScreens([])), null);
  const partial = availableScreens(["offer", "buyers"]);
  assert.equal(screenForKey("offer", "ArrowRight", partial), "buyers");
  assert.equal(screenForKey("buyers", "ArrowRight", partial), "plan");
  assert.deepEqual(availableScreens(["team"]), ["offer", "team", "plan", "waitlist"]);
  assert.deepEqual(availableScreens(["team"], true), ["team", "waitlist"]);
  assert.equal(screenForKey("buyers", "Home", partial), "offer");
  assert.equal(screenForKey("buyers", "Tab", partial), null);
  assert.equal(screenForKey("team", "End", availableScreens(["team"])), "waitlist");
  assert.equal(requestedScreen("team-loading"), "team");
  assert.equal(requestedScreen("buyers-reveal"), "buyers");
  assert.equal(requestedScreen("waitlist"), "waitlist");
  assert.equal(requestedScreen("invalid"), null);
});

test("a setup draft survives a queued tour step, navigation keys and a failed save without replacing CRM evidence", async () => {
  const { window, document } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  const { outputFiles } = buildSync({
    stdin: {
      contents:
        'export { useResearchReveal } from "./research-reveal"; export { ResearchSetup } from "./research-setup";',
      resolveDir: resolve("src/app/start"),
    },
    bundle: true,
    write: false,
    platform: "node",
    packages: "external",
    jsx: "automatic",
    external: ["@/components/ui/dialog", "*/convex/_generated/api"],
  });
  const team = unknownTeamShape();
  const source = { url: "https://example.test", quote: "js.hsforms.net" };
  team.crm = { value: "hubspot", evidence: [source] };
  const session = { token: "test", teamShape: team, onboardingAnswers: {} };
  let online = false;
  let plan = buildStartingPlan({ team });
  const save = async ({ token, ...answers }: OnboardingAnswers & { token: string }) => {
    if (!online) throw new Error("offline");
    assert.equal(token, session.token);
    plan = buildStartingPlan({ team, answers });
  };
  const require = createRequire(import.meta.url);
  const childrenOnly = ({ children }: { children?: ReactNode }) => children;
  const stubs: Record<string, unknown> = {
    "convex/react": { useMutation: (mutation: unknown) => mutation },
    "../../../convex/_generated/api": { api: { researchSessions: { updateOnboarding: save } } },
    "@/components/ui/dialog": {
      Dialog: childrenOnly,
      DialogContent: childrenOnly,
      DialogTrigger: () => null,
      DialogTitle: childrenOnly,
      DialogDescription: childrenOnly,
    },
  };
  let tick: () => void;
  const compiled = {
    exports: {} as {
      useResearchReveal: typeof import("../src/app/start/research-reveal").useResearchReveal;
      ResearchSetup: ComponentType<{
        session: typeof session;
        open: boolean;
        onOpenChange: (value: boolean) => void;
      }>;
    },
  };
  runInNewContext(outputFiles[0].text, {
    module: compiled,
    exports: compiled.exports,
    document,
    URL,
    URLSearchParams,
    Element: window.Element,
    window: {
      location: new URL("http://localhost/start/test"),
      history: { replaceState() {} },
      matchMedia: () => ({ addEventListener() {}, removeEventListener() {} }),
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window),
      setTimeout: (cb: () => void) => {
        tick = cb;
      },
    },
    requestAnimationFrame: (cb: () => void) => cb(),
    cancelAnimationFrame() {},
    clearTimeout() {},
    require: (id: string) => stubs[id] ?? require(id),
  });
  const { useResearchReveal, ResearchSetup } = compiled.exports;
  const controls = createRef<ReturnType<typeof useResearchReveal>>();
  function Stage() {
    const flow = useResearchReveal(["offer", "team", "plan"], 0);
    useImperativeHandle(controls, () => flow);
    return flow.setup.open ? createElement(ResearchSetup, { session, ...flow.setup }) : null;
  }
  const root = createRoot(document.body);
  const submit = () =>
    act(async () => {
      document
        .querySelector("form")!
        .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    });
  try {
    await act(async () => root.render(createElement(Stage)));
    await act(async () => controls.current!.toggleTour());
    await act(async () => controls.current!.setup.onOpenChange(true));
    const sellers = document.querySelector('select[name="sellers"]')!;
    sellers.querySelector<HTMLOptionElement>('option[value="11-49"]')!.selected = true;
    await act(async () => {
      sellers.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    await act(async () => {
      tick();
      window.dispatchEvent(Object.assign(new window.Event("keydown"), { key: "End" }));
    });
    await submit();
    assert.equal(controls.current!.setup.open, true);
    online = true;
    await submit();
    assert.equal(controls.current!.setup.open, false);
    assert.equal(controls.current!.screen, "team");
    assert.equal(controls.current!.touring, false);
    assert.deepEqual(plan.modules.find((m) => m.id === "@canon/reports")?.evidence, [source]);
  } finally {
    await act(async () => root.unmount());
  }
});
