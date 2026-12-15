import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

export const fullstackgtmArgs = [
  "--experimental-strip-types",
  "--no-warnings",
  fileURLToPath(new URL("../../scripts/fullstackgtm.ts", import.meta.url)),
] as const;

const crmCommands = new Set([
  "help", "--help", "-h", "snapshot", "audit", "rules", "dedupe", "reassign", "fix", "suggest",
  "bulk-update", "plans", "apply", "report",
]);
const planCommands = new Set(["list", "show", "approve", "reject", "--help", "-h"]);
const marketCommands = new Set([
  "schema", "worksheet", "hints", "observe-template", "review", "observe", "fronts", "axes",
  "scale", "report", "--help", "-h",
]);

export function allowedEvalCommand(kind: "crm" | "market", argv: string[]): boolean {
  const [command, subcommand] = argv;
  // The CLI removes --profile and its value before dispatch. Keep the checked command intact.
  if (argv.some((arg) => arg === "--profile" || isAbsolute(arg) || arg.split(/[\\/]/).includes(".."))) return false;
  if (kind === "market") {
    return command === "market" && (!subcommand || marketCommands.has(subcommand)) && !argv.includes("--unverified");
  }
  if (!crmCommands.has(command) || (command === "plans" && subcommand && !planCommands.has(subcommand))) return false;
  return !argv.some((arg, i) =>
    arg === "--allow-plugins" || arg === "--channel" || arg === "--token-env" ||
    (arg === "--provider" && argv[i + 1] !== "hubspot"));
}

export function restrictToTools(
  tools: { name: string }[],
  execute: (name: string, input: unknown) => Promise<string>,
) {
  const names = new Set(tools.map((tool) => tool.name));
  return async (name: string, input: unknown) => {
    if (!names.has(name)) throw new Error(`Unknown tool: ${name}`);
    return execute(name, input);
  };
}

export async function createEvalWorkspace(prefix: string) {
  // macOS can put TMPDIR under a symlink, which the CLI's signed plan store rejects.
  const tmp = await mkdtemp(join(await realpath(tmpdir()), prefix));
  const home = join(tmp, "home");
  const workdir = join(tmp, "work");
  await mkdir(home);
  await mkdir(workdir);
  return { tmp, home, workdir };
}
