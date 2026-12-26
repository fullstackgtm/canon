/**
 * The file a person has, as the CSV every import reads: an Excel workbook's tab, a Google Sheet downloaded as Excel, or
 * a CSV whose column names are not on its first line (LinkedIn's Connections.csv). There is one importer, so what comes
 * out is a CSV with its header first. Its rows keep the numbers they have in the person's file: the lines left out are
 * blank, which every import skips. Runs in the browser; the server only ever gets the CSV.
 */
import { isCards } from "./sheet-accept.ts";
import { toCsv } from "../../convex/lib/addEntry.ts";
import { decodeCsvWithEncoding, delimiterOf, IMPORT_ROWS_MAX, parseCsv, READ_AS_WINDOWS } from "../../convex/lib/objects/csvImport.ts";
import type { XlsxRow, XlsxTab } from "./xlsx-read.ts";

const SAVE_AS = "Open it, choose Save As, pick Excel Workbook (.xlsx), and choose that file.";
/** Why a file can't be imported, from its name alone, or null when it may be one that can. `people`: contact cards are taken too (contacts-file.ts). */
export function refusedByName(file: Pick<File, "name" | "type">, people = false): string | null {
  const ext = /\.([a-z0-9]+)$/i.exec(file.name)?.[1].toLowerCase();
  const cards = isCards(file);
  if (cards && people) return null;
  if (ext === "xls") return `${file.name} is in Excel's old .xls format, which Canon can't read. ${SAVE_AS}`;
  if (ext === "xlsb" || ext === "ods") return `Canon can't read .${ext} files. ${SAVE_AS}`;
  if (ext === "numbers") return `Canon can't read Numbers files. In Numbers, choose File, Export To, Excel, and choose that file.`;
  if (ext === "csv" || ext === "xlsx" || ext === "xlsm" || file.type === "text/csv") return null;
  if (cards) return `${file.name} holds contacts. Choose it where you add people: open People and press Add.`;
  return `Canon can't read ${file.name} as a spreadsheet. Choose an Excel workbook (.xlsx) or a CSV file.`;
}

type Tab = Pick<XlsxTab, "name" | "rows"> & Partial<XlsxTab>;
export type Spreadsheet = {
  file: File;
  /** The tabs with rows. A CSV is one. */
  tabs: Tab[];
  excel: boolean;
  /** A CSV that isn't UTF-8: the server says so of the file itself, and tableOf of one it rewrote. */
  windows: boolean;
  /** What a CSV's cells are apart by. A semicolon says its decimal point is a comma (cellFormats.ts), so tableOf keeps it. */
  separator?: string;
  hiddenTabs: string[];
};
/** What the person chose; the rest is worked out. */
export type SheetChoice = { tab: number; headerRow?: number; hidden?: boolean };
export type SheetTable = {
  sheet: Spreadsheet;
  choice: SheetChoice;
  /** What the import reads. */
  file: File;
  headerRow: number;
  /** The first rows, for picking the one with the column names. */
  heads: Array<{ row: number; text: string }>;
  hiddenRows: number;
  /** Rows under the column names that come in, and their cells ("C7") that hold something and come in blank. */
  rows: number;
  lost: string[];
  /** How the rows were read, for the person to check. */
  notes: string[];
};

/** The first bytes of an encrypted workbook and of an old .xls alike; only the first holds a stream of this name. */
const isOld = (b: Uint8Array) => b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0;
const isZip = (b: Uint8Array) => b[0] === 0x50 && b[1] === 0x4b && ((b[2] === 3 && b[3] === 4) || (b[2] === 5 && b[3] === 6));
/** What a file may weigh before it is read: a workbook (xlsx-read.ts holds it to the same), and a CSV. */
const WORKBOOK_MAX = 25 * 1024 * 1024, CSV_MAX = 50 * 1024 * 1024;
const isEncrypted = (b: Uint8Array) => new TextDecoder("latin1").decode(b).includes([..."EncryptedPackage"].join("\0"));

const list = (all: readonly (string | number)[], max = 8) => `${all.slice(0, max).join(", ")}${all.length > max ? ` and ${(all.length - max).toLocaleString("en-US")} more` : ""}`;
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** Read the file, or refuse it in words that say what to do. */
export async function openSpreadsheet(file: File): Promise<Spreadsheet> {
  const refusal = refusedByName(file);
  if (refusal) throw new Error(refusal);
  const start = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  const tooLarge = `${file.name} is too large to read here. Copy the tab you need into a new workbook, without its empty rows and columns, or split it into smaller files.`;
  if (file.size > (isZip(start) || isOld(start) ? WORKBOOK_MAX : CSV_MAX)) throw new Error(tooLarge);
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (isOld(bytes)) throw new Error(isEncrypted(bytes)
    ? `${file.name} is locked with a password. In Excel, choose File, Info, Protect Workbook, Encrypt with Password, clear the password, save it, and choose it again.`
    : `${file.name} is in Excel's old .xls format, which Canon can't read. ${SAVE_AS}`);
  if (!isZip(bytes)) {
    if (/\.xls[xm]$/i.test(file.name)) throw new Error(`${file.name} is damaged or isn't an Excel workbook. Open it in Excel, save a new copy as .xlsx, and choose that one.`);
    const { text, encoding } = decodeCsvWithEncoding(buffer);
    const separator = separatorUnder(text) ?? delimiterOf(text);
    const rows = csvRows(text, separator);
    if (!rows) throw new Error(tooLarge);
    return { file, tabs: [{ name: file.name, rows }], excel: false, windows: encoding === "windows-1252", separator, hiddenTabs: [] };
  }
  const { readXlsx, XlsxError } = await import("./xlsx-read.ts");
  let tabs: XlsxTab[];
  try { tabs = await readXlsx(bytes); } catch (e) {
    if (!(e instanceof XlsxError)) throw e;
    throw new Error(e.kind === "large" ? tooLarge
      : e.kind === "not-xlsx" ? `${file.name} isn't an Excel workbook Canon can read. ${SAVE_AS}`
      : `${file.name} is damaged, so Canon can't read it. Open it in Excel, save a new copy as .xlsx, and choose that one.`);
  }
  // A tab with nothing under its first row is no list, unless the workbook has no other.
  const lists = tabs.filter((t) => listed(t.rows) > 0);
  const held = lists.length ? lists : tabs.filter((t) => t.rows.length);
  const shown = held.filter((t) => !t.hidden);
  if (!held.length) throw new Error(`${file.name} has no rows. Choose the file that holds your list.`);
  return { file, tabs: shown.length ? shown : held, excel: true, windows: false, hiddenTabs: shown.length ? held.filter((t) => t.hidden).map((t) => t.name) : [] };
}

/** The rows a header is looked for in, and offered from. */
const HEAD_ROWS = 50, HEADS_SHOWN = 15;
const filled = (r: XlsxRow) => r.cells.filter((c) => c.trim()).length;
/** The column names are on the first row that fills more than half the table's width: notes and a title above it are narrow. The last row is never them. */
export function headerAt(rows: readonly XlsxRow[]): number {
  const width = Math.max(0, ...rows.slice(0, HEAD_ROWS).map(filled));
  return rows.slice(0, Math.min(HEAD_ROWS, rows.length - 1)).find((r) => filled(r) * 2 > width)?.at ?? rows[0]?.at ?? 1;
}
/**
 * A CSV starts with its column names. Nothing is guessed from how full its lines are: the one exception is notes as
 * LinkedIn writes them, lines with no separator in them, then a blank line, then a table of two lines or more.
 */
function csvHeaderAt(rows: readonly XlsxRow[]): number {
  const table = rows.findIndex((r) => r.cells.length > 1);
  const [before, head, under] = [rows[table - 1], rows[table], rows[table + 1]];
  return before && head.at > before.at + 1 && under?.cells.length === head.cells.length ? head.at : rows[0]?.at ?? 1;
}
/** What separates a CSV's cells when its first line has nothing to tell: what the first line that has something uses. Null leaves it to the reader. */
function separatorUnder(text: string): string | undefined {
  // Enough for the notes, not the file.
  const head = text.slice(0, 65_536);
  if (parseCsv(head)[0]?.length !== 1) return undefined;
  const found = [",", ";", "\t"].map((separator) => { const rows = parseCsv(head, separator), at = rows.findIndex((r) => r.length > 1); return { separator, at, cells: at < 0 ? 0 : rows[at].length }; }).filter((f) => f.at >= 0);
  return found.sort((x, y) => x.at - y.at || y.cells - x.cells)[0]?.separator;
}
/** Cells a CSV may have, blank ones too: counted before any is made. */
const CSV_CELLS = 5_000_000;
function csvRows(text: string, separator: string): XlsxRow[] | null {
  let cells = 0;
  for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); if ((c === 44 || c === 59 || c === 9 || c === 10 || c === 13) && ++cells > CSV_CELLS) return null; }
  return parseCsv(text, separator).flatMap((cells, i) => (cells.some((c) => c.trim()) ? [{ at: i + 1, cells, hidden: false }] : []));
}

/** How many rows are under the column names. */
export function listed(rows: readonly XlsxRow[]): number {
  const at = headerAt(rows);
  return rows.filter((r) => r.at > at).length;
}

/** One tab as the CSV the importer reads. */
export function tableOf(sheet: Spreadsheet, choice: SheetChoice): SheetTable {
  const tab = sheet.tabs[choice.tab];
  const rows = choice.hidden ? tab.rows : tab.rows.filter((r) => !r.hidden);
  const headerRow = choice.headerRow !== undefined && rows.some((r) => r.at === choice.headerRow) ? choice.headerRow : sheet.excel ? headerAt(rows) : csvHeaderAt(rows);
  const header = rows.find((r) => r.at === headerRow);
  const body = rows.filter((r) => r.at > headerRow);
  const above = rows.filter((r) => r.at < headerRow).map((r) => r.at);
  const hidden = tab.rows.filter((r) => r.hidden && r.at > headerRow).map((r) => r.at);
  if (!header || !body.length) throw new Error(`${sheet.tabs.length > 1 ? `The ${tab.name} tab` : sheet.file.name} needs a row of column names and at least one row under it${hidden.length ? ". Its other rows are hidden: show them in Excel, save it, and choose it again" : ""}.`);
  const name = sheet.tabs.length > 1 ? `${sheet.file.name}, ${tab.name} tab` : sheet.file.name;
  let file = sheet.file, renumbered = false;
  // A CSV that already starts with its header is read as it is.
  if (sheet.excel || headerRow > 1) {
    const last = body[body.length - 1].at;
    renumbered = last - 1 > IMPORT_ROWS_MAX;
    const lines: string[][] = [header.cells];
    for (const r of body) {
      if (!renumbered) while (lines.length < r.at - 1) lines.push([]);
      lines.push(r.cells);
    }
    file = new File([toCsv(lines, sheet.separator)], name, { type: "text/csv" });
  }
  const inBody = new Set(body.map((r) => r.at));
  const [errors, unsaved] = [tab.errors, tab.unsaved].map((cells = []) => cells.filter((c) => inBody.has(c.at)).map((c) => `${c.column}${c.at}`));
  const notes = sheet.windows && file !== sheet.file ? [READ_AS_WINDOWS] : [];
  if (sheet.hiddenTabs.length) notes.push(`Hidden ${sheet.hiddenTabs.length === 1 ? "tab" : "tabs"} not read: ${list(sheet.hiddenTabs)}.`);
  if (above.length) notes.push(`${above.length === 1 ? `Row ${above[0]} is` : `Rows ${list(above)} are`} above the column names and left out.`);
  if (hidden.length) notes.push(`${count(hidden.length, "hidden row")} ${choice.hidden ? "included" : "left out"}: ${list(hidden)}.`);
  if (tab.hiddenColumns?.length) notes.push(`Hidden ${tab.hiddenColumns.length === 1 ? "column" : "columns"} included: ${list(tab.hiddenColumns)}.`);
  if (tab.merged) notes.push(`Merged cells: ${count(tab.merged, "row")} took the value of the cell merged over ${tab.merged === 1 ? "it" : "them"}.`);
  if (errors.length) notes.push(`${count(errors.length, "cell")} with an error such as #N/A ${errors.length === 1 ? "comes" : "come"} in blank: ${list(errors)}.`);
  if (unsaved.length) notes.push(`${count(unsaved.length, "formula")} ${unsaved.length === 1 ? "has" : "have"} no saved result and ${unsaved.length === 1 ? "comes" : "come"} in blank: ${list(unsaved)}. Open the file in Excel, save it, and choose it again to bring ${unsaved.length === 1 ? "it" : "them"} in.`);
  if (renumbered) notes.push("Row numbers here count only the rows that come in, not the ones in your file.");
  return {
    sheet, choice, file, headerRow, hiddenRows: hidden.length, rows: body.length, lost: [...errors, ...unsaved], notes,
    heads: rows.slice(0, HEADS_SHOWN).map((r) => ({ row: r.at, text: r.cells.filter((c) => c.trim()).join(", ").slice(0, 80) })),
  };
}
