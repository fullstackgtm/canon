import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createElement, type ElementType, type Key, type ReactNode } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { SAFE_STUBS } from "./support/safeStubs.ts";
import * as cliPairing from "../src/lib/cliPairing.ts";

const require = createRequire(import.meta.url);

test("CLI decisions require the requester for the entered code, including keyboard submit", () => {
  const pending = { userCode: "ABCD-2345", requestId: "request", requesterLabel: "test laptop", createdAt: 1 };
  let pairing: unknown;
  let submit: () => void;
  let deny: () => void;
  const decisions: unknown[] = [];
  const capture = (render: typeof jsx) => (tag: ElementType, props: {
    onSubmit: (event: { preventDefault(): void }) => void; type: string; onClick: () => void;
  }, key?: Key) => {
    if (tag === "form") submit = () => props.onSubmit({ preventDefault() {} });
    if (tag === "button" && props.type === "button") deny = props.onClick;
    return render(tag, props, key);
  };
  const stubs: Record<string, unknown> = {
    ...SAFE_STUBS,
    "@/lib/cliPairing": cliPairing,
    "react/jsx-runtime": { Fragment, jsx: capture(jsx), jsxs: capture(jsxs) },
    "next/navigation": { useSearchParams: () => new URLSearchParams("code=ABCD-2345") },
    "convex/react": {
      useMutation: () => (args: object) => { decisions.push({ ...args }); return { orgName: "Test" }; },
      useQuery: (query: string) => query === "list" ? [] : query === "describe" ? pairing : null,
    },
    "../../../../convex/_generated/api": { api: { users: { me: "me" }, mcpApprovals: { policy: "policy" }, cliAuth: { list: "list", revoke: "revoke", describe: "describe", approve: "approve" } } },
    "@/lib/authMode": { LOCAL_AUTH: false, CONVEX_AUTH: false },
    "./access-choices": { AccessChoices: () => null, button: "", defaults: { access: "readWrite", approvals: "ask", renews: false } },
    "./connect": {},
    "@/components/shell/connect-agent": { ConnectAgent: () => null },
    "@/components/shell/copy-button": {},
    "../../../../convex/lib/capabilities": { can: () => false },
    "@/lib/toast": { toast: {} },
    "../settings/settings-ui": { SettingsTabs: () => null },
    "@/components/dashboard": { ViewFrame: ({ children }: { children?: ReactNode }) => children },
  };
  const { outputText } = ts.transpileModule(readFileSync(new URL("../src/app/dashboard/cli-auth/page.tsx", import.meta.url), "utf8"), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
  });
  const exports: { default?: () => ReactNode } = {};
  runInNewContext(outputText, { exports, require: (id: string) => Object.hasOwn(stubs, id) ? stubs[id] : require(id) });
  for (pairing of [
    undefined, null, {}, { ...pending, userCode: "WXYZ-9876" }, { ...pending, provider: "hubspot" },
    { ...pending, requestId: undefined }, { ...pending, requesterLabel: undefined },
    { requesterLabel: pending.requesterLabel, createdAt: pending.createdAt }, pending,
  ]) {
    const html = renderToStaticMarkup(createElement(exports.default!));
    const count = decisions.length;
    submit!();
    deny!();
    assert.equal(html.includes(pending.requesterLabel), decisions.length > count);
  }
  assert.deepEqual(decisions, [
    { requestId: "request", userCode: "ABCD-2345", decision: "approved", access: "readWrite", approvals: "ask", renews: false },
    { requestId: "request", userCode: "ABCD-2345", decision: "denied" },
  ]);
});
