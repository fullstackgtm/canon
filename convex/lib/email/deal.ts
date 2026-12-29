/**
 * An email written on a deal (convex/dealEmails.ts): who may be in copy, which files may go with it, and which stage
 * says a proposal is out. Pure: no database access, no Node-only imports.
 */
import { sniffVisitorFile } from "../../../modules/kernel/visitorFiles.ts";
import { stageOf, stageOutcome, type Pipeline } from "../pipelines.ts";
import { normalizeSuppression } from "../suppressions/domain.ts";
import { validAddress } from "./compose.ts";

export const CC_MAX = 5;
export const FILES_MAX = 3;
/** What the files on one email weigh together: well under Gmail's 25 MB and Outlook's 20 MB once encoded, and what one workspace archive file may be. */
export const FILE_BYTES_MAX = 10 * 1024 * 1024;
/** How long a file no email took is kept. */
export const UNUSED_FILE_MS = 24 * 60 * 60_000;
/** Unused files one member may hold at a time. */
export const UNUSED_FILES_MAX = 10;

const plainAddress = (address: string) => address.trim().toLowerCase();

type Copies<F> = { cc?: readonly string[]; files?: readonly F[] };
/** Whose copies and files go with an email: one written on a deal takes them from the deal alone. The send and the approval card both ask here. */
export const copiesOf = <F>(args: Copies<F> & { deal?: Copies<F> }): { cc: readonly string[]; files: F[] } => {
  const { cc = [], files = [] } = args.deal ?? args;
  return { cc, files: [...new Set(files)] };
};

/** The people in copy as they are sent and checked: each once, and never who the email is to. Or why they can't be. */
export function readCc(cc: readonly string[], to: string | null): { cc: string[]; problem?: undefined } | { cc?: undefined; problem: string } {
  const out = [...new Set(cc.map(plainAddress).filter(Boolean))].filter((address) => address !== (to && plainAddress(to)));
  // Do-not-contact is looked up by address, so one that can be written another way (a trailing dot, an accented domain) isn't taken.
  const bad = out.find((address) => !validAddress(address) || normalizeSuppression("domain", address.split("@")[1]) !== address.split("@")[1]);
  if (bad) return { problem: `${bad.slice(0, 80)} isn't a valid email address to copy.` };
  if (out.length > CC_MAX) return { problem: `Copy at most ${CC_MAX} people.` };
  return { cc: out };
}

/** A file's name as the buyer will see it: any language, without what could break a header, a path or the direction it reads in. */
export function fileNameOf(raw: string): string {
  const name = raw.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069"\\/:*?<>|]+/g, " ").replace(/\s+/g, " ").replace(/^[. ]+/, "").trim();
  const stem = name.replace(/\.pdf$/i, "").trim();
  return `${[...stem].slice(0, 120).join("") || "file"}.pdf`;
}

/** Why these bytes can't go with an email, or null. The bytes decide, never the type the browser claims. */
export function pdfProblem(bytes: Uint8Array, name: string): string | null {
  if (!bytes.length) return "That file is empty.";
  if (bytes.length > FILE_BYTES_MAX) return `Files on an email can be ${FILE_BYTES_MAX / 1048576} MB together. Send a bigger one as a link.`;
  if (sniffVisitorFile(bytes, name)?.type !== "application/pdf") return "Attach a PDF. Export other documents to PDF first, so the buyer sees what you see.";
  return null;
}

/** "Value Proposition" is a stage before one. */
const PROPOSAL = /\bproposals?(?=\b|[a-z_])|\bquot(?:e|ation)|\bpric(?:e|ing)/i;

/**
 * Where a deal can go once a proposal is out: the open stages after the one it is in, and the one among them that says
 * so by its name, when one does. None for a closed deal or one that is already past it.
 */
export function proposalStages(pipelines: readonly Pipeline[], stage: string | null): { suggested: string | null; later: Array<{ value: string; label: string }> } {
  const none = { suggested: null, later: [] };
  const now = stage === null ? null : stageOf(pipelines, stage);
  if (!now || stageOutcome(now.stage).isClosed) return none;
  const at = now.pipeline.stages.findIndex((s) => s.value === stage);
  const says = (s: { value: string; label: string }) => PROPOSAL.test(s.label) || PROPOSAL.test(s.value);
  // A stage a CRM sync brought in sits after the closed ones until someone orders it: there, position says nothing.
  const placed = !now.pipeline.stages.slice(0, at).some((s) => stageOutcome(s).isClosed);
  if (now.pipeline.stages.slice(placed ? 0 : at, at + 1).some(says)) return none;
  const later = now.pipeline.stages.filter((s, i) => (placed ? i > at : i !== at) && s.active && !stageOutcome(s).isClosed).map(({ value, label }) => ({ value, label }));
  return { suggested: later.find(says)?.value ?? null, later };
}
