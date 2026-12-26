/**
 * An Excel workbook (.xlsx, .xlsm, or a Google Sheet downloaded as Excel) as tabs of text, each cell as Excel shows it.
 * The file is untrusted: only the workbook's own parts are unpacked, under a cap checked as the bytes come out, cells
 * are counted as they are read, and formulas, macros and links are never run or followed (a formula's saved result is
 * its value). Written by hand, as the writer is (modules/kernel/xlsx.ts): a zip of a few XML parts needs no dependency.
 */
import { numberFromSheet } from "../../convex/lib/objects/cellFormats.ts";
import { crc32 } from "../../modules/kernel/xlsx.ts";

export const XLSX_LIMITS = {
  /** The file itself. */
  file: 25 * 1024 * 1024,
  /** Its parts that hold cells, unpacked, all together. */
  unpacked: 150 * 1024 * 1024,
  /** Cells that hold something, and the blanks before them in their rows. */
  cells: 1_000_000,
  blanks: 5_000_000,
  /** Characters the cells show: one long text or format can be named by many cells. */
  text: 50_000_000,
  /** Excel's own last row. */
  rows: 1_048_576,
  columns: 1_000,
  tabs: 200,
};
export type XlsxLimits = typeof XLSX_LIMITS;

export type XlsxRow = { /** Its number in Excel, from 1. */ at: number; cells: string[]; hidden: boolean };
export type XlsxCell = { /** Its row's number in Excel. */ at: number; column: string };
export type XlsxTab = {
  name: string;
  hidden: boolean;
  /** The rows that hold anything, in order. */
  rows: XlsxRow[];
  /** Rows a merged cell gave its value to. */
  merged: number;
  /** Cells that hold something and read as blank: an error (#N/A), or a formula saved without a result. */
  errors: XlsxCell[];
  unsaved: XlsxCell[];
  /** Hidden columns that hold something, by letter. */
  hiddenColumns: string[];
};

/** Why a workbook can't be read. `kind` picks the words (spreadsheet-file.ts). */
export class XlsxError extends Error {
  readonly kind: "damaged" | "large" | "not-xlsx";
  constructor(kind: XlsxError["kind"]) { super(kind); this.kind = kind; }
}
const damaged = () => new XlsxError("damaged");
const large = () => new XlsxError("large");

type Entry = { method: number; crc: number; packed: number; size: number; at: number };

/** The zip's directory. Sizes in it are claims: `unpack` holds each part to its own. */
export function directory(bytes: Uint8Array): Map<string, Entry> {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  for (const last = Math.max(0, end - 65_535); end >= last && v.getUint32(end, true) !== 0x06054b50; end--);
  if (end < 0 || v.getUint32(end, true) !== 0x06054b50) throw damaged();
  const count = v.getUint16(end + 10, true);
  let at = v.getUint32(end + 16, true);
  const out = new Map<string, Entry>();
  const utf8 = new TextDecoder();
  for (let i = 0; i < count; i++) {
    if (v.getUint32(at, true) !== 0x02014b50) throw damaged();
    const nameLength = v.getUint16(at + 28, true), extraLength = v.getUint16(at + 30, true);
    const entry: Entry = { method: v.getUint16(at + 10, true), crc: v.getUint32(at + 16, true), packed: v.getUint32(at + 20, true), size: v.getUint32(at + 24, true), at: v.getUint32(at + 42, true) };
    // Some writers put even small sizes in the zip64 field.
    for (let x = at + 46 + nameLength, stop = x + extraLength; x + 4 <= stop; x += 4 + v.getUint16(x + 2, true)) {
      if (v.getUint16(x, true) !== 1) continue;
      let p = x + 4;
      for (const key of ["size", "packed", "at"] as const) if (entry[key] === 0xffffffff) { entry[key] = Number(v.getBigUint64(p, true)); p += 8; }
    }
    const name = utf8.decode(bytes.subarray(at + 46, at + 46 + nameLength)).replace(/^\/+/, "").toLowerCase();
    if (out.has(name)) throw damaged();
    out.set(name, entry);
    at += 46 + nameLength + extraLength + v.getUint16(at + 32, true);
  }
  return out;
}

/** One part as text, or null when the zip has none. Stops as soon as more comes out than `budget.left` or the part's stated size. */
export async function unpack(bytes: Uint8Array, zip: Map<string, Entry>, name: string, budget: { left: number }): Promise<string | null> {
  const e = zip.get(name.toLowerCase());
  if (!e) return null;
  if (e.size > budget.left) throw large();
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (v.getUint32(e.at, true) !== 0x04034b50) throw damaged();
  const from = e.at + 30 + v.getUint16(e.at + 26, true) + v.getUint16(e.at + 28, true);
  if (from + e.packed > bytes.length) throw damaged();
  const packed = bytes.subarray(from, from + e.packed);
  let data: Uint8Array;
  if (e.method === 0) data = packed;
  else if (e.method === 8) {
    data = new Uint8Array(e.size);
    let n = 0;
    const reader = new Blob([packed as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
    try {
      for (let r = await reader.read(); !r.done; r = await reader.read()) {
        if (n + r.value.length > e.size) throw damaged();
        data.set(r.value, n);
        n += r.value.length;
      }
    } catch {
      await reader.cancel().catch(() => undefined);
      throw damaged();
    }
    if (n !== e.size) throw damaged();
  } else throw damaged();
  if (data.length !== e.size || crc32(data) !== e.crc) throw damaged();
  budget.left -= data.length;
  return new TextDecoder(data[0] === 0xff && data[1] === 0xfe ? "utf-16le" : "utf-8").decode(data);
}

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescape = (s: string) => (s.includes("&") ? s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w+));/gi, (all, hex, dec, name) => {
  if (name) return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : all;
  const code = hex ? parseInt(hex, 16) : Number(dec);
  return code <= 0x10ffff ? String.fromCodePoint(code) : "";
}) : s);
/** Text as Excel stores it: `_x000D_` is a carriage return. */
const cellText = (s: string) => (s.includes("_x") ? s.replace(/_x([0-9a-f]{4})_/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))) : s).replace(/\r\n?/g, "\n");

type Attrs = (name: string) => string | undefined;
/** The attribute's value, whatever its prefix (`r:id` is asked for as `id`). */
const attrsOf = (raw: string): Attrs => (name) => {
  for (const m of raw.matchAll(/(?:^|\s)([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) if (m[1].slice(m[1].indexOf(":") + 1) === name) return unescape(m[2] ?? m[3]);
  return undefined;
};
const yes = (v: string | undefined) => v === "1" || v === "true";

/** Walk an XML part once, in order. Names come without their prefix. A part cut short, with an element left open, is damaged. A DOCTYPE, which no Office file has, is refused: nothing it declares is read. */
export function walk(xml: string, on: { open: (name: string, attrs: Attrs) => void; close?: (name: string) => void; text?: (text: string) => void }) {
  let i = 0;
  const inside: string[] = [];
  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) break;
    if (lt > i) on.text?.(unescape(xml.slice(i, lt)));
    const past = (end: string) => { const at = xml.indexOf(end, lt); if (at < 0) throw damaged(); return at; };
    const next = xml[lt + 1];
    if (next === "!") {
      if (xml.startsWith("<![CDATA[", lt)) { const end = past("]]>"); on.text?.(xml.slice(lt + 9, end)); i = end + 3; }
      else if (xml.startsWith("<!--", lt)) i = past("-->") + 3;
      else throw damaged();
      continue;
    }
    if (next === "?") { i = past("?>") + 2; continue; }
    let gt = lt + 1;
    for (let quote = ""; gt < xml.length; gt++) {
      const c = xml[gt];
      if (quote) { if (c === quote) quote = ""; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === ">") break;
    }
    if (gt >= xml.length) throw damaged();
    const closing = next === "/", alone = xml[gt - 1] === "/";
    let stop = lt + (closing ? 2 : 1);
    const start = stop;
    while (stop < gt && !/[\s/]/.test(xml[stop])) stop++;
    const full = xml.slice(start, stop);
    const name = full.slice(full.indexOf(":") + 1);
    if (closing && inside.pop() !== name) throw damaged();
    if (!closing && !alone) inside.push(name);
    if (!closing) on.open(name, attrsOf(xml.slice(stop, alone ? gt - 1 : gt)));
    if (closing || alone) on.close?.(name);
    i = gt + 1;
  }
  if (inside.length) throw damaged();
}

/** Excel's built-in number formats a cell can name without the file spelling them out. */
const BUILT_IN: Readonly<Record<number, string>> = {
  1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00", 5: '"$"#,##0', 6: '"$"#,##0', 7: '"$"#,##0.00', 8: '"$"#,##0.00', 9: "0%", 10: "0.00%", 11: "0.00E+00", 12: "# ?/?", 13: "# ??/??",
  14: "m/d/yyyy", 15: "d-mmm-yy", 16: "d-mmm", 17: "mmm-yy", 18: "h:mm", 19: "h:mm:ss", 20: "h:mm", 21: "h:mm:ss", 22: "m/d/yyyy h:mm",
  37: "#,##0", 38: "#,##0", 39: "#,##0.00", 40: "#,##0.00", 41: "#,##0", 42: '"$"#,##0', 43: "#,##0.00", 44: '"$"#,##0.00', 45: "mm:ss", 46: "[h]:mm:ss", 47: "mm:ss", 48: "0.0E+0",
};
// The East Asian built-ins, all dates.
for (const id of [27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58]) (BUILT_IN as Record<number, string>)[id] = "yyyy-mm-dd";

/** A number in full, without the float noise a file stores (0.30000000000000004) and never as 1.2E+10. */
function plain(n: number): string {
  const s = String(Number(n.toPrecision(15)));
  const m = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(s);
  if (!m) return s;
  const digits = m[2] + (m[3] ?? ""), exp = Number(m[4]);
  return m[1] + (exp < 0 ? `0.${"0".repeat(-exp - 1)}${digits}` : digits.padEnd(exp + 1, "0"));
}

type Piece = { kind: "text"; text: string } | { kind: "digit"; char: string } | { kind: "code"; char: string };
type Section = { when?: (n: number) => boolean; pieces: Piece[]; date: boolean; elapsed: boolean };

function sectionsOf(code: string): Section[] {
  const sections: Section[] = [{ pieces: [], date: false, elapsed: false }];
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    const s = sections[sections.length - 1];
    const upTo = (end: string) => { const at = code.indexOf(end, i + 1); const text = code.slice(i + 1, at < 0 ? code.length : at); i = at < 0 ? code.length : at; return text; };
    if (c === ";") sections.push({ pieces: [], date: false, elapsed: false });
    else if (c === '"') s.pieces.push({ kind: "text", text: upTo('"') });
    else if (c === "\\") s.pieces.push({ kind: "text", text: code[++i] ?? "" });
    // A blank as wide as the next character, and a character that fills the cell.
    else if (c === "_") { i++; s.pieces.push({ kind: "text", text: " " }); }
    else if (c === "*") i++;
    else if (c === "[") {
      const inside = upTo("]");
      const test = /^(<=|>=|<>|<|>|=)(-?\d+(?:\.\d+)?)$/.exec(inside);
      if (inside[0] === "$") s.pieces.push({ kind: "text", text: inside.slice(1).split("-")[0] });
      else if (/^(?:h+|m+|s+)$/i.test(inside)) { s.date = s.elapsed = true; for (const char of inside.toLowerCase()) s.pieces.push({ kind: "code", char }); }
      else if (test) {
        const to = Number(test[2]);
        s.when = { "<": (n: number) => n < to, ">": (n: number) => n > to, "<=": (n: number) => n <= to, ">=": (n: number) => n >= to, "=": (n: number) => n === to, "<>": (n: number) => n !== to }[test[1]];
      }
    } else if (/^general/i.test(code.slice(i))) { s.pieces.push({ kind: "code", char: "G" }); i += 6; }
    else if (/^(?:am\/pm|a\/p)/i.test(code.slice(i))) i += /^am/i.test(code.slice(i)) ? 4 : 2;
    else if (/^e[+-]/i.test(code.slice(i))) { s.pieces.push({ kind: "code", char: "E" }); i++; }
    else if (/[ymdhsge]/i.test(c)) { s.date = true; s.pieces.push({ kind: "code", char: c.toLowerCase() }); }
    else if ("0#?".includes(c)) s.pieces.push({ kind: "digit", char: c });
    else if (".,%@/".includes(c)) s.pieces.push({ kind: "code", char: c });
    else s.pieces.push({ kind: "text", text: c });
  }
  return sections;
}

const two = (n: number) => String(n).padStart(2, "0");

/** A date, a time or both, written so no reader can take the day for the month: 2026-12-15, 14:30 or 2026-12-15 14:30. */
function dateText(value: number, section: Section, since1904: boolean): string {
  const codes = new Set(section.pieces.flatMap((p) => (p.kind === "code" ? [p.char] : [])));
  const time = codes.has("h") || codes.has("s");
  const seconds = Math.round(value * 86_400);
  const clock = (total: number) => {
    const minutes = Math.floor(total / 60), rest = codes.has("s") ? `:${two(total % 60)}` : "";
    if (codes.has("h")) return `${two(Math.floor(minutes / 60))}:${two(minutes % 60)}${rest}`;
    return codes.has("m") ? `${two(section.elapsed ? minutes : minutes % 60)}${rest}` : String(section.elapsed ? total : total % 60);
  };
  if (section.elapsed) return clock(seconds);
  const day = codes.has("y") || codes.has("d") || (codes.has("m") && !time) || codes.has("e") || codes.has("g");
  if (!day) return clock(seconds % 86_400);
  // Excel counts a 29 February 1900 that never was.
  const days = Math.floor(seconds / 86_400);
  const date = new Date(since1904 ? Date.UTC(1904, 0, 1 + days) : Date.UTC(1899, 11, 30 + days + (days < 60 ? 1 : 0)));
  if (codes.has("y") && !codes.has("m") && !codes.has("d")) return String(date.getUTCFullYear());
  return `${date.toISOString().slice(0, 10)}${time ? ` ${clock(seconds % 86_400)}` : ""}`;
}

/** A positive number in a format's digits, or null when the format rounds it away (thousands, exponents, fractions): the number itself says more. */
function digitsText(value: number, pieces: Piece[]): string | null {
  const isCode = (p: Piece, char: string) => p.kind === "code" && p.char === char;
  if (pieces.some((p) => isCode(p, "E") || isCode(p, "@"))) return null;
  const last = pieces.findLastIndex((p) => p.kind === "digit");
  if (last < 0) return pieces.some((p) => isCode(p, "G")) ? null : pieces.map((p) => (p.kind === "text" ? p.text : "")).join("");
  const first = pieces.findIndex((p) => p.kind === "digit");
  const point = pieces.findIndex((p) => isCode(p, "."));
  // A comma with no digit after it on its side of the point shows thousands. A slash between digits is a fraction.
  const ones = point < 0 ? last : pieces.findLastIndex((p, i) => i < point && p.kind === "digit");
  if (pieces.some((p, i) => i > ones && isCode(p, ","))) return null;
  if (pieces.slice(first, last).some((p) => isCode(p, "/"))) return null;
  const whole = pieces.map((p, i) => ({ p, i })).filter(({ p, i }) => p.kind === "digit" && (point < 0 || i < point));
  const parts = pieces.map((p, i) => ({ p, i })).filter(({ p, i }) => p.kind === "digit" && point >= 0 && i > point);
  const scaled = Number((value * 100 ** pieces.filter((p) => isCode(p, "%")).length).toPrecision(15));
  const places = Math.min(parts.length, 15);
  const [int, frac = ""] = plain(scaled * 10 ** places < 1e15 ? Number(`${Math.round(Number(`${plain(scaled)}e${places}`))}e-${places}`) : scaled).split(".");
  const digits = int === "0" ? "" : int;
  const out = pieces.map((p): string => (p.kind === "text" ? p.text : isCode(p, "%") ? "%" : isCode(p, "/") ? "/" : ""));
  // Digits fill the places from the right, and the first place takes all that are left: (555) 010-0142.
  let left = digits.length;
  for (let k = whole.length - 1; k >= 0; k--) {
    let text = "";
    do {
      if (left > 0) text = digits[--left] + text;
      else if (whole[k].p.kind === "digit" && (whole[k].p as { char: string }).char === "0") text = "0" + text;
    } while (k === 0 && left > 0);
    out[whole[k].i] = text;
  }
  let kept = parts.length;
  while (kept > 0 && (parts[kept - 1].p as { char: string }).char !== "0" && !Number(frac[kept - 1] ?? 0)) kept--;
  parts.forEach(({ i }, k) => { out[i] = k < kept ? frac[k] ?? "0" : ""; });
  if (point >= 0 && kept) out[point] = whole.length ? "." : `${digits || "0"}.`;
  return out.join("");
}

/** A number as its cell shows it, less the commas that group thousands: beside a typed 80.000 they would read as decimals. Dates are written year first; where the format would lose part of the number, the number is given in full. */
export function shownNumber(value: number, code: string, since1904 = false, sections = sectionsOf(code)): string {
  const numeric = sections.filter((s, i) => i < 3 && !s.pieces.some((p) => p.kind === "code" && p.char === "@"));
  const section = numeric.some((s) => s.when) ? numeric.find((s) => !s.when || s.when(value)) : numeric.length > 1 && value < 0 ? numeric[1] : numeric.length > 2 && value === 0 ? numeric[2] : numeric[0];
  if (!section) return plain(value);
  if (section.date) return value >= 0 && value < 2_958_466 ? dateText(value, section, since1904) : plain(value);
  const text = digitsText(Math.abs(value), section.pieces);
  // What shows no digit and no word ("-" for zero, or nothing at all) is still a number.
  if (text === null || !/[\p{L}\d]/u.test(text)) return plain(value);
  const tidy = text.replace(/\s+/g, " ").trim();
  // Red, or in brackets, is how a sheet says minus.
  if (value >= 0 || !/\d/.test(tidy)) return tidy;
  const bare = tidy.replace(/^\D+/, (before) => before.replace(/[-(\s]/g, "")).replace(/[\s)-]+$/, "");
  return /[1-9]/.test(bare) ? `-${bare}` : bare;
}

/** A cell's address as its row and column, both from 0 ("B3" is 2, 1). */
function addressOf(ref: string): { row: number; column: number } | null {
  const m = /^\$?([A-Z]{1,3})\$?(\d{1,7})$/.exec(ref);
  return m && { row: Number(m[2]) - 1, column: [...m[1]].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1 };
}
/** A column's letter in Excel, from 0. */
export const letterOf = (i: number): string => (i < 26 ? String.fromCharCode(65 + i) : letterOf(Math.floor(i / 26) - 1) + String.fromCharCode(65 + (i % 26)));

/** Excel's own longest number format. */
const FORMAT_MAX = 255;
type Styles = Array<{ code: string; sections: Section[] }>;
function stylesOf(xml: string | null): Styles {
  const codes = new Map<number, string>(), read = new Map<string, Styles[number]>();
  const styles: Styles = [];
  let inCells = false;
  if (xml) walk(xml, {
    open: (name, a) => {
      if (name === "numFmt") codes.set(Number(a("numFmtId")), a("formatCode") ?? "");
      else if (name === "cellXfs") inCells = true;
      else if (name === "xf" && inCells) { const id = Number(a("numFmtId") ?? 0); const named = codes.get(id) ?? BUILT_IN[id] ?? "General", code = named.length > FORMAT_MAX ? "General" : named; if (!read.has(code)) read.set(code, { code, sections: sectionsOf(code) }); styles.push(read.get(code)!); }
    },
    close: (name) => { if (name === "cellXfs") inCells = false; },
  });
  return styles;
}

function stringsOf(xml: string | null, max: number): string[] {
  const out: string[] = [];
  let text = "", inText = false, phonetic = false;
  if (xml) walk(xml, {
    open: (name) => { if (name === "si") text = ""; else if (name === "t") inText = !phonetic; else if (name === "rPh") phonetic = true; },
    close: (name) => { if (name === "si") { if (out.push(cellText(text)) > max) throw large(); } else if (name === "t") inText = false; else if (name === "rPh") phonetic = false; },
    text: (t) => { if (inText) text += t; },
  });
  return out;
}

function tabOf(xml: string, strings: readonly string[], styles: Styles, since1904: boolean, budget: { cells: number; blanks: number; text: number }, limits: XlsxLimits): Omit<XlsxTab, "name" | "hidden"> {
  const rows = new Map<number, XlsxRow>();
  const merges: Array<{ top: number; bottom: number; column: number }> = [];
  const hiddenRanges: Array<[number, number]> = [];
  const errors: XlsxCell[] = [], unsaved: XlsxCell[] = [];
  let row = -1, column = -1, hiddenRow = false;
  let type = "n", style = 0, value = "", inline = "", formula = false, inValue = false, inText = false, phonetic = false;
  // A number is a number whatever typed text is beside it: 12 shown as 12.000 is 12, and is 12.000 in a text field.
  const shown = (n: number) => { const s = styles[style]; return numberFromSheet(!s || s.code === "General" ? plain(n) : shownNumber(n, s.code, since1904, s.sections)); };
  const put = (at: XlsxRow, i: number, text: string) => {
    if (--budget.cells < 0 || (budget.text -= text.length) < 0 || (budget.blanks -= Math.max(0, i - at.cells.length)) < 0) throw large();
    while (at.cells.length < i) at.cells.push("");
    at.cells[i] = text;
  };
  const read = (): string => {
    if (type === "s") {
      const text = value.trim() === "" ? "" : strings[Number(value)];
      // A text the workbook doesn't hold: blank would hide it.
      if (text === undefined) throw damaged();
      return text;
    }
    if (type === "inlineStr") return cellText(inline);
    if (type === "str") return cellText(value);
    if (type === "b") return value === "" ? "" : yes(value.trim()) ? "TRUE" : "FALSE";
    if (type === "e") { errors.push({ at: row + 1, column: letterOf(column) }); return ""; }
    if (type === "d") return value.replace(/^(\d{4}-\d\d-\d\d)T00:00(?::00(?:\.0+)?)?Z?$/, "$1");
    const n = Number(value);
    return value.trim() === "" ? "" : Number.isFinite(n) ? shown(n) : value;
  };
  walk(xml, {
    open: (name, a) => {
      if (name === "row") {
        const r = Number(a("r"));
        row = Number.isInteger(r) && r > 0 ? r - 1 : row + 1;
        column = -1;
        hiddenRow = yes(a("hidden"));
      } else if (name === "c") {
        const at = a("r") === undefined ? null : addressOf(a("r")!);
        if (at) { row = at.row; column = at.column; } else column++;
        type = a("t") ?? "n"; style = Number(a("s") ?? 0); value = ""; inline = ""; formula = false;
      } else if (name === "v") inValue = true;
      else if (name === "t") inText = !phonetic;
      else if (name === "rPh") phonetic = true;
      else if (name === "f") formula = true;
      else if (name === "col" && yes(a("hidden"))) { if (hiddenRanges.push([Number(a("min")) - 1, Number(a("max")) - 1]) > 16_384) throw large(); }
      else if (name === "mergeCell") {
        const [from, to] = (a("ref") ?? "").split(":").map(addressOf);
        if (from && to && to.row > from.row) { if (merges.length >= limits.cells) throw large(); merges.push({ top: from.row, bottom: to.row, column: from.column }); }
      }
    },
    text: (t) => { if (inValue) value += t; else if (inText) inline += t; },
    close: (name) => {
      if (name === "v") inValue = false;
      else if (name === "t") inText = false;
      else if (name === "rPh") phonetic = false;
      else if (name === "c") {
        const text = read();
        if (formula && value === "" && type !== "str" && type !== "inlineStr" && type !== "e") unsaved.push({ at: row + 1, column: letterOf(column) });
        if (!text.trim()) return;
        if (row < 0 || column < 0 || row >= limits.rows) throw damaged();
        if (column >= limits.columns) throw large();
        let at = rows.get(row);
        if (!at) rows.set(row, at = { at: row + 1, cells: [], hidden: hiddenRow });
        put(at, column, text);
      }
    },
  });
  // A cell merged down several rows is the value of each of them. Only rows that hold something of their own count.
  const merged = new Set<number>();
  let steps = limits.cells;
  const ordered = [...rows.keys()].sort((x, y) => x - y);
  for (const m of merges) {
    const text = rows.get(m.top)?.cells[m.column];
    if (!text) continue;
    let k = 0;
    for (let hi = ordered.length; k < hi;) { const mid = (k + hi) >> 1; if (ordered[mid] <= m.top) k = mid + 1; else hi = mid; }
    for (; k < ordered.length && ordered[k] <= m.bottom; k++) {
      if (--steps < 0) throw large();
      const at = rows.get(ordered[k])!;
      if (at.cells[m.column]) continue;
      put(at, m.column, text);
      merged.add(ordered[k]);
    }
  }
  const list = ordered.map((r) => rows.get(r)!);
  const filled = new Set(hiddenRanges.length ? list.flatMap((r) => r.cells.flatMap((c, i) => (c ? [i] : []))) : []);
  const hiddenColumns = [...filled].filter((i) => hiddenRanges.some(([from, to]) => i >= from && i <= to)).sort((x, y) => x - y).map(letterOf);
  return { rows: list, merged: merged.size, errors, unsaved, hiddenColumns };
}

/** Every tab of a workbook, in order. */
export async function readXlsx(bytes: Uint8Array, limits: XlsxLimits = XLSX_LIMITS): Promise<XlsxTab[]> {
  if (bytes.length > limits.file) throw large();
  try {
    const zip = directory(bytes);
    const budget = { left: limits.unpacked, cells: limits.cells, blanks: limits.blanks, text: limits.text };
    const part = (name: string) => unpack(bytes, zip, name, budget);
    const targets = (xml: string | null, base: string) => {
      const out = new Map<string, { type: string; path: string }>();
      if (xml) walk(xml, { open: (name, a) => {
        const target = a("Target");
        // An external link is another file or address: never opened.
        if (name !== "Relationship" || !target || a("TargetMode") === "External") return;
        const path: string[] = [];
        for (const step of (target.startsWith("/") ? target.slice(1) : `${base}${target}`).split("/")) if (step === "..") path.pop(); else if (step !== ".") path.push(step);
        out.set(a("Id") ?? "", { type: (a("Type") ?? "").split("/").pop()!, path: path.join("/") });
      } });
      return out;
    };
    const root = [...targets(await part("_rels/.rels"), "").values()].find((t) => t.type === "officeDocument")?.path ?? "xl/workbook.xml";
    const book = root.endsWith(".xml") ? await part(root) : null;
    if (book === null) throw new XlsxError("not-xlsx");
    const base = root.slice(0, root.lastIndexOf("/") + 1);
    const rels = targets(await part(`${base}_rels/${root.slice(base.length)}.rels`), base);
    const listed: Array<{ name: string; hidden: boolean; path: string }> = [];
    let since1904 = false, isBook = false;
    walk(book, { open: (name, a) => {
      if (name === "workbook") isBook = true;
      else if (name === "workbookPr") since1904 = yes(a("date1904"));
      else if (name === "sheet") {
        const to = rels.get(a("id") ?? "");
        // A chart on a tab of its own holds no rows.
        if (to?.type === "worksheet") listed.push({ name: a("name") ?? "", hidden: (a("state") ?? "visible") !== "visible", path: to.path });
      }
    } });
    if (!isBook) throw new XlsxError("not-xlsx");
    if (listed.length > limits.tabs) throw large();
    const of = async (type: string) => { const to = [...rels.values()].find((r) => r.type === type); return to ? part(to.path) : null; };
    const strings = stringsOf(await of("sharedStrings"), limits.cells);
    const styles = stylesOf(await of("styles"));
    const tabs: XlsxTab[] = [];
    for (const { name, hidden, path } of listed) {
      const xml = await part(path);
      if (xml === null) throw damaged();
      tabs.push({ name, hidden, ...tabOf(xml, strings, styles, since1904, budget, limits) });
    }
    return tabs;
  } catch (e) {
    if (e instanceof XlsxError) throw e;
    // A read past the end of the bytes, or a number where none can be.
    if (e instanceof RangeError) throw damaged();
    throw e;
  }
}
