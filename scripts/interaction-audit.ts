import { createRequire } from "node:module";
import type ts from "typescript";
import { createHash } from "node:crypto";
import { gtmHumanOnlyFunctions } from "../src/lib/gtm-human-only-mutations.ts";
import { gtmParityBaseline } from "../src/lib/gtm-parity-baseline.ts";
import { getFunctionName } from "convex/server";
import { METHOD_COVERS, methodCoverGaps } from "../src/app/mcp/_canonCallTool.ts";

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { gtmSurfaceRequirements as surfaceRequirements } from "../src/lib/gtm-surface-manifest.ts";

type InteractionSurfaceResult = {
  area: string;
  module: string;
  dashboard: string;
  mutation: string;
  mcp: boolean;
  gaps: string[];
};

type InteractionSurfaceAudit = {
  ready: boolean;
  totals: {
    interactions: number;
    mcp: number;
  };
  results: InteractionSurfaceResult[];
  /** `<function> on <object>`: a function canon_call's METHOD_COVERS names, on an object no method reaches it on. */
  methodGaps: string[];
  scopedReads: Array<{ dashboard: string; action: string; source: string }>;
  /** Deliberately off hosted /mcp (src/lib/gtm-human-only-mutations.ts). */
  humanOnly: Array<{ dashboard: string; mutation: string; why: string }>;
  /** Read-only dashboard actions without a hosted tool. */
  baselined: Array<{ dashboard: string; mutation: string; reason: string }>;
  /** Baseline entries that are now covered, human-only, or no longer called from the dashboard. Delete them. */
  staleBaseline: string[];
  staleHumanOnly: string[];
  hostedHumanOnly: string[];
  forwardedCalls: Array<{ dashboard: string; call: string }>;
};

export function repoPath(path: string) {
  return relative(process.cwd(), path).replace(/\\/g, "/");
}

export function sourceFiles(root: string): string[] {
  if (!existsSync(root)) return [];

  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(root, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    if (entry.isFile() && /\.(tsx?|jsx?)$/.test(entry.name)) return [path];
    return [];
  });
}

export function sourceText(path: string) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

export function dashboardPathFromPage(pagePath: string) {
  const route = pagePath
    .replace(/^src\/app/, "")
    .replace(/\/page\.tsx?$/, "")
    .replace(/\/index$/, "");
  return route || "/";
}

function moduleForDashboardPage(pagePath: string) {
  const pageRoute = dashboardPathFromPage(repoPath(pagePath));
  let best:
    | {
        area: string;
        module: string;
        routeLength: number;
      }
    | null = null;

  for (const requirement of surfaceRequirements) {
    for (const dashboard of requirement.dashboard) {
      const route = dashboardPathFromPage(dashboard);
      const isMatch =
        pageRoute === route ||
        (route !== "/dashboard" && pageRoute.startsWith(`${route}/`));
      if (!isMatch || route.length <= (best?.routeLength ?? -1)) continue;
      best = {
        area: requirement.area,
        module: requirement.module,
        routeLength: route.length,
      };
    }
  }

  return {
    area: best?.area ?? "Unmapped",
    module: best?.module ?? pageRoute,
  };
}

// The dashboard's unscoped batch create and the hosted action use the same save path.
const reviewedAliases: Record<string, string> = {
  "api.objects.createMany": "api.objects.createManyScoped",
  // Many companies in one press: an agent adds the parent and moves each with account.setParent, the same write.
  "api.duplicates.group": "api.objects.callScoped",
  "api.duplicates.ungroup": "api.objects.callScoped",
  // canon_call dispatches only the reviewed methods. methodCoverGaps also checks their object coverage.
  ...Object.fromEntries(Object.values(METHOD_COVERS).map((ref) => [`api.${getFunctionName(ref).replace(":", ".")}`, "api.objects.callScoped"])),
};

// Only load the compiler for this audit, not on every CLI invocation.
const compiler = () => createRequire(import.meta.url)("typescript") as typeof ts;

function apiReference(t: typeof ts, arg?: ts.Expression) {
  if (!arg || !t.isPropertyAccessExpression(arg) || !t.isPropertyAccessExpression(arg.expression)) return;
  const root = arg.expression.expression;
  if (t.isIdentifier(root) && root.text === "api") return `api.${arg.expression.name.text}.${arg.name.text}`;
}

// Follow the registered tools' declarations, including their imported handlers. Never start
// at a route, auth helper or even an unregistered tool in the same file.
function hostedCalls(t: typeof ts, moduleOp: string) {
  const root = resolve("src/app/mcp");
  const files = [...sourceFiles(root), moduleOp];
  const program = t.createProgram(files, { noResolve: true, noLib: true, types: [], allowImportingTsExtensions: true });
  const checker = program.getTypeChecker();
  const entry = program.getSourceFile(resolve(root, "_canonTools.ts"));
  const calls = new Set<string>();
  const visited = new Set<ts.Node>();
  function declaration(node: ts.Node) {
    const symbol = checker.getSymbolAtLocation(node);
    return symbol && (symbol.flags & t.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol).valueDeclaration;
  }
  function credit(arg?: ts.Expression) {
    if (arg && t.isConditionalExpression(arg)) {
      credit(arg.whenTrue);
      credit(arg.whenFalse);
      return;
    }
    const ref = apiReference(t, arg);
    if (ref) calls.add(ref);
  }
  function object(node?: ts.Expression) {
    if (!node) return;
    const decl = declaration(node);
    const value = decl && t.isVariableDeclaration(decl) ? decl.initializer : node;
    return value && t.isObjectLiteralExpression(value) ? value : undefined;
  }
  const groups = new Map<string, Set<string>>();
  function actionsOf(node: ts.CallExpression) {
    const actions = object(node.arguments[2]);
    return actions?.properties.filter(t.isPropertyAssignment) ?? [];
  }
  // Only follow helpers called from run. A reference in the schema, description or
  // outcome reader cannot dispatch a request.
  function handler(node: ts.Node) {
    if (visited.has(node) || t.isTypeNode(node)) return;
    visited.add(node);
    if (t.isCallExpression(node)) {
      const fn = node.expression;
      if (t.isPropertyAccessExpression(fn) && ["mutation", "action"].includes(fn.name.text)) credit(node.arguments[0]);
      // Reports can dispatch to fallbackTools[tool.name].run. Only registered actions are reachable.
      if (t.isPropertyAccessExpression(fn) && fn.name.text === "run" && t.isElementAccessExpression(fn.expression)
          && fn.expression.argumentExpression.getText() === "tool.name") {
        for (const prop of object(fn.expression.expression)?.properties ?? []) {
          if (!t.isPropertyAssignment(prop) || !t.isCallExpression(prop.initializer) || builder(prop.initializer.expression) !== "groupTool") continue;
          const names = groups.get(prop.name.getText());
          for (const action of actionsOf(prop.initializer)) if (names?.has(action.name.getText())) step(action.initializer);
        }
      }
      const decl = declaration(fn);
      if (decl && (t.isFunctionDeclaration(decl) || t.isVariableDeclaration(decl))) handler(decl);
    }
    t.forEachChild(node, handler);
  }
  function builder(fn: ts.Expression) {
    const decl = declaration(fn);
    if (!decl || decl.getSourceFile().fileName !== resolve(root, "_canonJobTools.ts")) return;
    if ((t.isFunctionDeclaration(decl) || t.isVariableDeclaration(decl)) && decl.name && t.isIdentifier(decl.name)) return decl.name.text;
  }
  // groupTool dispatches exactly its third argument. A query cannot call an action or mutation.
  function step(node: ts.Expression) {
    if (t.isObjectLiteralExpression(node)) {
      for (const prop of node.properties) if (t.isSpreadAssignment(prop)) step(prop.expression);
    } else if (t.isCallExpression(node)) {
      const kind = builder(node.expression);
      if (kind === "dangerous" && node.arguments[0]) step(node.arguments[0]);
      if (kind === "a" || kind === "m" || kind === "readAction") credit(node.arguments[0]);
    }
  }
  function visit(node: ts.Node) {
    if (visited.has(node) || t.isTypeNode(node)) return;
    visited.add(node);
    if (t.isCallExpression(node)) {
      if (builder(node.expression) === "groupTool") {
        const name = node.arguments[0];
        if (!name || !t.isStringLiteral(name)) return;
        const actions = actionsOf(node);
        groups.set(name.text, new Set(actions.map(prop => prop.name.getText())));
        for (const prop of actions) step(prop.initializer);
        return;
      }
      if (!t.isPropertyAccessExpression(node.expression) || node.expression.name.text !== "map") return;
    }
    if (t.isObjectLiteralExpression(node)) {
      for (const prop of node.properties) {
        if (t.isSpreadAssignment(prop)) visit(prop.expression);
        else if (prop.name && t.isIdentifier(prop.name) && prop.name.text === "run") handler(prop);
      }
      return;
    }
    if (t.isIdentifier(node)) {
      const decl = declaration(node);
      if (decl && t.isVariableDeclaration(decl) && decl.initializer) visit(decl.initializer);
    }
    t.forEachChild(node, visit);
  }
  const exports = entry && checker.getSymbolAtLocation(entry);
  const tools = exports && checker.getExportsOfModule(exports).find((item) => item.name === "canonTools");
  if (tools?.valueDeclaration) visit(tools.valueDeclaration);
  return calls;
}

function dashboardCalls(t: typeof ts, page: string) {
  const file = t.createSourceFile(page, sourceText(page), t.ScriptTarget.Latest);
  const hooks = new Set<string>();
  const namespaces = new Set<string>();
  const hookNames = new Set(["useMutation", "useAction"]);
  for (const stmt of file.statements) {
    if (!t.isImportDeclaration(stmt) || !t.isStringLiteral(stmt.moduleSpecifier) || stmt.moduleSpecifier.text !== "convex/react") continue;
    const bindings = stmt.importClause?.namedBindings;
    if (bindings && t.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    if (bindings && t.isNamedImports(bindings)) {
      for (const item of bindings.elements) if (hookNames.has((item.propertyName ?? item.name).text)) hooks.add(item.name.text);
    }
  }
  const calls: { mutation: string; scoped: boolean; unresolved: boolean; forwarding?: string }[] = [];
  function visit(node: ts.Node) {
    if (t.isCallExpression(node)) {
      const fn = node.expression;
      const hook = t.isIdentifier(fn) ? hooks.has(fn.text)
        : t.isPropertyAccessExpression(fn) && t.isIdentifier(fn.expression) && namespaces.has(fn.expression.text) && hookNames.has(fn.name.text);
      const direct = t.isPropertyAccessExpression(fn) && ["mutation", "action"].includes(fn.name.text);
      if (hook || direct) {
        const ref = apiReference(t, node.arguments[0]);
        const mutation = ref ?? `${fn.getText(file)} at line ${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}`;
        calls.push({ mutation, scoped: direct && fn.name.text === "action", unresolved: !ref, forwarding: ref ? undefined : node.getText(file) });
      }
    }
    t.forEachChild(node, visit);
  }
  visit(file);
  return calls;
}

// This pre-existing direct call is the read-only twin of deals.forCompany.
// Recheck parity if the reviewed handler changes or its source is unavailable.
function reviewedCompanyRead() {
  const source = sourceText(resolve(process.cwd(), "convex/deals.ts")).replaceAll("\r\n", "\n");
  const handler = source.match(/export const forCompanyScoped = action\(\{[\s\S]*?\n\}\);/)?.[0];
  return handler && createHash("sha256").update(handler).digest("hex") === "b56233c4ecc6bf658fa47a5b7e32d60feb1fb41bd7d2791f1ae56887739bb9cf";
}

export function interactionSurfaceAudit(): InteractionSurfaceAudit {
  // Viewer operations can move out of a component without dropping out of the audit.
  const moduleOp = resolve(process.cwd(), "src/lib/module-op.ts");
  const viewerHelpers = sourceFiles(resolve(process.cwd(), "src/lib"))
    .filter((file) => /from ["'][^"']*\/viewer-session(?:\.ts)?["']/.test(sourceText(file)));
  const dashboardFiles = [
    ...sourceFiles(resolve(process.cwd(), "src/app/dashboard")),
    ...sourceFiles(resolve(process.cwd(), "src/components")),
    ...sourceFiles(resolve(process.cwd(), "src/hooks")),
    ...viewerHelpers,
    moduleOp,
  ];
  const t = compiler();
  const hosted = hostedCalls(t, moduleOp);
  const covered = (name: string) => hosted.has(name) || hosted.has(reviewedAliases[name]!);
  const dashboardNames = new Set<string>();
  const forwardedCalls: InteractionSurfaceAudit["forwardedCalls"] = [];
  // These generic wrappers forward a caller's reference. Report them separately from concrete operations.
  const wrappers = new Set([
    "src/components/convex-auth-lifetime.ts:super.action(ref, ...args)",
    "src/components/convex-auth-lifetime.ts:super.mutation(ref, ...args)",
    "src/lib/use-scoped-query.ts:client.action(action, request)",
  ]);
  const scopedReads: InteractionSurfaceAudit["scopedReads"] = [];
  const seen = new Set<string>();
  const results: InteractionSurfaceResult[] = [];
  const humanOnly: InteractionSurfaceAudit["humanOnly"] = [];
  const baselined: InteractionSurfaceAudit["baselined"] = [];
  const stillUncovered = new Set<string>();

  for (const page of dashboardFiles) {
    const dashboard = repoPath(page);
    const moduleInfo = moduleForDashboardPage(page);

    for (const { mutation, scoped, unresolved, forwarding } of dashboardCalls(t, page)) {
      if (forwarding && wrappers.has(`${dashboard}:${forwarding}`)) {
        forwardedCalls.push({ dashboard, call: forwarding });
        continue;
      }
      dashboardNames.add(mutation);
      if (scoped && mutation === "api.deals.forCompanyScoped" && reviewedCompanyRead()) {
        scopedReads.push({ dashboard, action: mutation, source: "convex/deals.ts#forCompanyScoped reads the admitted company and runs forCompanyAdmitted" });
        continue;
      }
      const key = `${dashboard}:${mutation}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (Object.hasOwn(gtmHumanOnlyFunctions, mutation)) {
        humanOnly.push({ dashboard, mutation, why: gtmHumanOnlyFunctions[mutation]! });
        continue;
      }

      const mcp = covered(mutation);
      const gaps = unresolved ? ["expected a literal api.module.function"] : mcp ? [] : ["missing hosted MCP tool"];

      if (!mcp && Object.hasOwn(gtmParityBaseline, mutation)) {
        stillUncovered.add(mutation);
        baselined.push({ dashboard, mutation, reason: gtmParityBaseline[mutation]! });
        continue;
      }

      results.push({
        area: moduleInfo.area,
        module: moduleInfo.module,
        dashboard,
        mutation,
        mcp,
        gaps,
      });
    }
  }

  results.sort((a, b) =>
    `${a.area}:${a.module}:${a.mutation}:${a.dashboard}`.localeCompare(
      `${b.area}:${b.module}:${b.mutation}:${b.dashboard}`,
    ),
  );

  const totals = {
    interactions: results.length,
    mcp: results.filter((result) => result.mcp).length,
  };

  const staleHumanOnly = Object.keys(gtmHumanOnlyFunctions).filter((name) => !dashboardNames.has(name)).sort();
  const hostedHumanOnly = Object.keys(gtmHumanOnlyFunctions).filter(covered).sort();
  const staleBaseline = Object.keys(gtmParityBaseline).filter((name) => !stillUncovered.has(name)).sort();
  const methodGaps = methodCoverGaps();

  return {
    ready: totals.mcp === totals.interactions && ![staleBaseline, staleHumanOnly, hostedHumanOnly, methodGaps].some((entries) => entries.length),
    totals,
    results,
    methodGaps,
    scopedReads,
    humanOnly,
    baselined,
    staleBaseline,
    staleHumanOnly,
    hostedHumanOnly,
    forwardedCalls,
  };
}
