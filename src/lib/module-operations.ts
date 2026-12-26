import type { FunctionReturnType } from "convex/server";
import { ConvexError } from "convex/values";
import { api } from "../../convex/_generated/api.js";
import type { FormsSetup } from "../../convex/enquiries.ts";
import { decodeCsv } from "../../convex/lib/objects/csvImport.ts";
import type { CsvImportShape } from "../../modules/kernel/csvImport.ts";
import { runModuleOp } from "./module-op.ts";
import { matchCsvColumns, readCsvFile, type CsvFile, type CsvMapping, type CsvRead } from "./moduleCsvImport.ts";
import type { ViewerClient, ViewerOutcome, ViewerSession } from "./viewer-session.ts";

type Deliver<T> = (value: T) => undefined;

/** Module dialogs close on any resolved promise. Keep delivery inside run and reject a refused or abandoned submission. */
export async function confirmModuleChange<T>(
  session: ViewerSession, work: (client: ViewerClient) => Promise<T>, publish: Deliver<T>,
): Promise<void> {
  let failure: unknown;
  const outcome = await session.run(work, publish, (cause) => { failure = cause; });
  if (outcome === "cancelled" || !session.isActive()) throw new Error("The viewer changed.");
  if (outcome === "failed") throw failure;
}

type Install = { kind: "upgrade"; source: string } | { kind: "installed"; title: string };

async function install(client: ViewerClient, source: string): Promise<Install> {
  const preview = await client.action(api.modules.previewInstall, { source });
  if (preview.upgrade) return { kind: "upgrade", source };
  await client.action(api.modules.install, {
    source: preview.source, sha: preview.pinned.sha, manifestHash: preview.manifestHash,
  });
  return { kind: "installed", title: preview.title };
}

export function installCanonModule(session: ViewerSession, source: string, publish: Deliver<Install>, onError: Deliver<unknown>) {
  return session.run((client) => install(client, source), publish, onError);
}

/** Turn on Inbound, installing it first where a workspace has never had it, so an admin gets from Home to a form in one press. */
export async function turnOnInbound(client: ViewerClient, { moduleId, module }: Pick<FormsSetup, "moduleId" | "module">) {
  if (module === "none") await install(client, "canon:inbound");
  for (let tries = 0; ; tries++) {
    try { return void await client.mutation(api.modules.setEnabled, { moduleId, enabled: true }); } catch (cause) {
      // Canon is still writing down that the module was installed (convex/lib/modules/activityCapture.ts), which takes a moment.
      if (tries === 20 || !(cause instanceof ConvexError) || !/Retry after publication finishes/.test(String(cause.data))) throw cause;
      await client.step(() => new Promise((again) => setTimeout(again, 500)));
    }
  }
}

/** Say who a held form submission is from: one of the records it matches, someone new, or nobody worth keeping. */
export function resolveSubmission(client: ViewerClient, { key, version }: { key: string; version: number }, action: "link" | "create" | "dismiss", candidateId?: string) {
  return client.action(api.modules.call, { module: "inbound", call: "resolve", args: { key, expect: version, action, ...(candidateId ? { candidateId } : {}) } });
}

type Report = FunctionReturnType<typeof api.modules.savedReports>[number];
type ReportDraft = {
  module: string; report: string; name: string; spec: Report["spec"]; shared: boolean; dirty: boolean;
  active: Pick<Report, "_id" | "name" | "mine" | "shared"> | null;
};
type SavedReport = { kind: "updated"; name: string } | { kind: "created"; name: string; id: Report["_id"] };

export function saveModuleReport(session: ViewerSession, draft: ReportDraft, publish: Deliver<SavedReport>, onError: Deliver<unknown>) {
  return session.run(async (client): Promise<SavedReport> => {
    const { active, module, report, spec, shared, dirty } = draft;
    if (active && (active.mine || (shared && dirty))) {
      await client.mutation(api.modules.saveReport, {
        module, report, spec, reportId: active._id, ...(shared === active.shared ? {} : { shared }),
      });
      return { kind: "updated", name: active.name };
    }
    const name = draft.name.trim() || (active ? `${active.name} (copy)` : "");
    if (!name) throw new Error("Name the report to save it.");
    const id = await client.mutation(api.modules.saveReport, { module, report, spec, name, shared });
    return { kind: "created", name, id };
  }, publish, onError);
}

export function readModuleCsv(
  session: ViewerSession, shape: CsvImportShape, picked: Pick<File, "arrayBuffer">,
  publish: Deliver<{ file: CsvFile; mapping: CsvMapping }>, onError: Deliver<unknown>,
) {
  return session.run(async (client) => {
    const file = readCsvFile(decodeCsv(await client.step(() => picked.arrayBuffer())));
    return { file, mapping: matchCsvColumns(shape, file.header) };
  }, publish, onError);
}

type ImportAttempt = () => Promise<ViewerOutcome>;
type Progress = { done: number; total: number };
type ImportFailure = { imported: number; line: number; cause: unknown };
export type ModuleImportProgress = Progress & (
  | { kind: "progress" }
  | { kind: "complete"; imported: number }
  | (ImportFailure & ({ kind: "refused"; retry: ImportAttempt } | { kind: "unconfirmed" }))
);

export function createModuleImport(
  session: ViewerSession,
  { module, call, batch, rows, lines }: { module: string } & Pick<CsvImportShape, "call" | "batch"> & Pick<CsvRead, "rows" | "lines">,
  publish: Deliver<ModuleImportProgress>,
): ImportAttempt {
  const total = rows.length;
  if (!total || total !== lines.length || !Number.isInteger(batch) || batch < 1) throw new Error("Invalid module import.");

  function attempt(from: number): ImportAttempt {
    let pending: Promise<ViewerOutcome> | undefined;
    return () => pending ??= send(from);
  }

  async function send(from: number): Promise<ViewerOutcome> {
    for (let i = from; i < total; i += batch) {
      const done = Math.min(i + batch, total);
      const outcome = await session.run(
        (client) => client.action(api.modules.call, { module, call, args: { rows: rows.slice(i, done) } }),
        () => {
          publish(done === total ? { kind: "complete", done, total, imported: done - from } : { kind: "progress", done, total });
        },
        (cause) => {
          const failure = { done: i, total, line: lines[i], imported: i - from, cause };
          publish(cause instanceof ConvexError
            ? { ...failure, kind: "refused", retry: attempt(i) }
            : { ...failure, kind: "unconfirmed" });
        },
      );
      if (outcome !== "published") return outcome;
    }
    return "published";
  }

  return attempt(0);
}

type WizardInput = { module: string; data: Record<string, unknown> } & ({ op: string } | { call: string });
type WizardResult = Awaited<ReturnType<typeof runModuleOp>> | FunctionReturnType<typeof api.modules.call>;
type WizardEvent = { kind: "saved" } | { kind: "refreshed"; result: WizardResult } | { kind: "refreshFailed" };

export async function submitModuleWizard(
  session: ViewerSession, input: WizardInput, refresh: () => Promise<boolean>, publish: Deliver<WizardEvent>, onError: Deliver<unknown>,
) {
  let saved: WizardResult | undefined;
  const outcome = await session.run<WizardResult>(
    (client) => "op" in input
      ? runModuleOp(client, input)
      : client.action(api.modules.call, { module: input.module, call: input.call, args: input.data }),
    (result) => {
      saved = result;
      publish({ kind: "saved" });
    },
    onError,
  );
  if (outcome !== "published" || !saved) return outcome;
  const result = saved;
  return session.run(
    (client) => client.step(refresh),
    (ok) => { publish(ok ? { kind: "refreshed", result } : { kind: "refreshFailed" }); },
    () => { publish({ kind: "refreshFailed" }); },
  );
}
