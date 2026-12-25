/**
 * How a spreadsheet wrote its amounts and dates. 12.000,50 and 12,000.50 are one amount, and 03/04/2026 is April 3 or
 * March 4, so a cell alone can't always say. Each column is read as one convention, decided from all its cells, then
 * from the rest of the file. What neither settles is null: a cell that could be read both ways is refused until the
 * person says which (csvImport.ts, `formats`), never guessed. Once a file's columns are decided every cell is rewritten
 * to what reads one way (plainCell), so nothing after that needs to know how it was written. Pure, shared by every CSV import and the browser.
 */
import { numberSays, plainDigits, typedStyle, type NumberStyle } from "../../../modules/kernel/text.ts";
import { isAmerican } from "../region.ts";

/** A cell Canon's export guarded against spreadsheet formulas (src/lib/csv-export.ts) as the text it was: `'=x` is `=x`. */
export const unguarded = (cell: string) => (/^'(?:[=@+\-\t\r\n]|\s+[=@+\-])/.test(cell) ? cell.slice(1) : cell);

/** The sign a percentage ends with. */
export const PERCENT = /\s*%\s*$/;

export type DateOrder = "monthFirst" | "dayFirst";
export type CellStyle = NumberStyle | DateOrder;
export type FormatKind = "number" | "date";

/** Money signs and the currencies each may mean, the usual one first; a sign with no usual one starts with null. */
const SIGNS: Readonly<Record<string, readonly (string | null)[]>> = {
  "$": ["USD", "CAD", "AUD", "NZD", "SGD", "HKD", "MXN", "TWD", "CLP", "COP", "ARS"],
  "€": ["EUR"], "£": ["GBP"], "₹": ["INR"], "₪": ["ILS"], "₩": ["KRW"], "₺": ["TRY"], "₴": ["UAH"], "₦": ["NGN"], "₫": ["VND"], "฿": ["THB"], "₱": ["PHP"],
  "¥": ["JPY", "CNY"], "zł": ["PLN"], "kč": ["CZK"], "ft": ["HUF"], "lei": ["RON"], "fr": ["CHF"], "sfr": ["CHF"], "kr": [null, "SEK", "NOK", "DKK", "ISK"],
  "us$": ["USD"], "$us": ["USD"], "$ca": ["CAD"], "c$": ["CAD"], "ca$": ["CAD"], "a$": ["AUD"], "au$": ["AUD"], "nz$": ["NZD"], "s$": ["SGD"], "hk$": ["HKD"], "r$": ["BRL"], "mx$": ["MXN"],
};
const CODES = new Set(("AED ARS AUD BDT BGN BHD BRL CAD CHF CLP CNY COP CRC CZK DKK EGP EUR GBP GEL GHS HKD HUF IDR ILS INR ISK JOD JPY KES KRW KWD KZT LKR MAD "
  + "MXN MYR NGN NOK NZD OMR PEN PHP PKR PLN QAR RON RSD SAR SEK SGD THB TND TRY TWD TZS UAH UGX USD UYU VND ZAR").split(" "));

/** The currencies a sign or code may mean, or null when it is neither. */
function currenciesOf(mark: string): readonly (string | null)[] | null {
  const key = mark.trim().toLowerCase().replace(/\.$/, "");
  return SIGNS[key] ?? (CODES.has(key.toUpperCase()) ? [key.toUpperCase()] : null);
}

/** A Currency cell as its code: a code in any case, or a sign that means one currency. Anything else stays as written. */
export function currencyCell(cell: string): string {
  const named = currenciesOf(cell);
  return named?.length === 1 ? named[0]! : cell;
}

/** `marks`: what is written before and after the figure. */
type Amount = { marks: readonly [string, string]; digits: string; scale: "" | "k" | "m" | "b"; currencies: readonly (string | null)[] | null };

/** A cell's figure apart from its sign, code and short scale: "€ 1.200k" is 1.200, k and EUR. Null when it isn't one figure. */
function amountOf(cell: string): Amount | null {
  // "12.000,-" is 12.000,0: its comma can only be the decimal point.
  const text = cell.trim().replace(/\u2212/g, "-").replace(/^([^,]*\d),[-–—]+(?=\D*$)/, "$1,0").replace(/[.,][-–—]+(?=\D*$)/, "");
  const m = /^([+-]?)((?:[^\d.,+-]|\.(?!\d)|(?<=\b(?:s?fr|kr))\.)*)([+-]?)((?:\d|[.,](?=\d))[\d.,'’\s]*)(\D*)$/i.exec(text);
  if (!m || (m[1] && m[3])) return null;
  let after = m[5].trim();
  const short = /^([kmb])(?!\p{L})\s*/iu.exec(after) ?? (after.length === 4 && CODES.has(after.slice(1).toUpperCase()) ? /^([kmb])/i.exec(after) : null);
  if (short) after = after.slice(short[0].length).trim();
  const marks = [m[2].trim(), after].filter(Boolean).map(currenciesOf);
  if (marks.includes(null)) return null;
  const currencies = marks.length < 2 ? marks[0] ?? null : marks[0]!.filter((c) => marks[1]!.includes(c));
  if (currencies?.length === 0) return null;
  return { marks: [m[2].trim(), after], digits: m[1] + m[3] + m[4].replace(/['’\s]/g, ""), scale: (short?.[1].toLowerCase() ?? "") as Amount["scale"], currencies };
}

/** The currencies an amount cell's own sign or code may mean, the usual one first; null when it names none. */
export const cellCurrencies = (cell: string): readonly (string | null)[] | null => amountOf(unguarded(cell))?.currencies ?? null;

/** A figure's plain number in a style, its short scale written out, or null when its marks don't fit it (1.23.4). */
function plainNumber({ digits, scale }: Amount, style: NumberStyle): string | null {
  const s = plainDigits(digits, style);
  // Rounded past float noise: 7.5k is 7500, not 7499.999….
  return s && scale ? String(Math.round(Number(s) * { k: 1e3, m: 1e6, b: 1e9 }[scale] * 1e6) / 1e6) : s;
}

/**
 * A number cell as plain digits with a decimal point: signs, codes and grouping off, "7.5k" written out. A figure that
 * can only be one style is read as that one, whatever its column is. Text that is no figure stays, to be refused.
 */
export function readNumber(cell: string, style: NumberStyle = "dot"): string {
  const amount = amountOf(cell);
  // Not one plain figure (1e5): off with the marks Canon has always ignored, and Number decides.
  // Two signs that disagree ($12 €) are left whole.
  if (!amount) return new Set(cell.match(/[$€£]/g)).size > 1 ? cell : cell.replace(/[$€£,\s]/g, "");
  const says = numberSays(amount.digits, !!amount.scale);
  return plainNumber(amount, says === "dot" || says === "comma" ? says : style) ?? cell;
}

/** An amount a person typed, as plain digits: "12.500,00", "€12.500" and "12,500" alike. Money has no third decimal, so what could be one groups thousands. */
export const typedMoney = (text: string): string => readNumber(text, typedStyle(text));

/** A figure of three decimals without the chance of being thousands: 12.500 is 12.5, 12.345 is 12.3450. */
export const plainDecimals = (text: string): string => text.replace(/(?<![\d.,])([1-9]\d{0,2})\.(\d{3})(?![\d.,])/, (_, whole: string, part: string) => {
  const kept = part.replace(/0+$/, "");
  return kept ? `${whole}.${kept.length === 3 ? `${part}0` : kept}` : whole;
});

export const NUMERIC_DAY = /^(\d{1,2})([-/.])(\d{1,2})[-/.](?:\d{4}|\d{2})(?!\d)/;

/** What a date says of its order: the one it can only be, "either" (03/04/2026), or null (2026-04-03, 4 Mar, 03/03/2026). */
function daySays(cell: string): DateOrder | "either" | null {
  const m = NUMERIC_DAY.exec(cell.trim());
  if (!m) return null;
  const a = Number(m[1]), b = Number(m[3]);
  if (a > 12 && b > 12) return null;
  return a > 12 ? "dayFirst" : b > 12 ? "monthFirst" : a === b ? null : "either";
}

/** A number cell without the brackets of an accountant's minus or a percent sign: neither says how it is written. */
export const bareFigure = (cell: string): string => cell.trim().replace(/^\((.*)\)$/, "$1").replace(PERCENT, "");

const says = (kind: FormatKind, cell: string): CellStyle | "either" | null => {
  if (kind === "date") return daySays(cell);
  const amount = amountOf(bareFigure(cell));
  return amount && numberSays(amount.digits, !!amount.scale);
};

/** `money`: the column holds amounts, which have no third decimal: Canon never reads one into them without asking. */
export type FormatColumn = { column: number; field: string; kind: FormatKind; money?: boolean };
/** What is known beside a column's own cells. */
export type FileFormat = {
  /** The file separates cells with semicolons, as spreadsheets do where the comma is the decimal point. */
  semicolons?: boolean;
  /** The workspace is an American one: a date nothing else settles is month first, as Canon has always read it. */
  american?: boolean;
  /** What the person chose, by column. */
  chosen?: ReadonlyArray<{ column: number; as: CellStyle }>;
};
/** How a column reads. `as` is null while a cell in it could be read both ways and nothing says which. */
export type ColumnFormat = FormatColumn & {
  as: CellStyle | null;
  /** A cell to show how the column reads. */
  cell: string;
  /** Whether that cell could be read the other way, so the person may choose. */
  either: boolean;
  /** Worth telling the person: Canon asks, they chose, or the file isn't written the American way. */
  tell: boolean;
  /** An amount column with 12.000 and 12,000 in it. No one style is right for both, so the ones the chosen style would give a third decimal are refused. */
  clash?: true;
};

/** Whether the workspace writes dates month first: dollars on a United States clock, or on no clock of its own yet. */
export const writesMonthFirst = (currency: string, timezone = "UTC"): boolean =>
  isAmerican(currency, timezone) || (currency === "USD" && /^(?:UTC$|Etc\/)/.test(timezone));

/** Decide how each number and date column of a file is written. `records` include the header. */
export function columnFormats(columns: readonly FormatColumn[], records: readonly (readonly string[])[], file: FileFormat = {}): ColumnFormat[] {
  const heard = columns.map((c) => {
    const first = new Map<string, string>();
    for (let i = 1; i < records.length; i++) {
      const cell = unguarded(records[i][c.column] ?? "").trim();
      const said = cell ? says(c.kind, cell) : null;
      if (said === "either") {
        const key = c.kind === "date" ? NUMERIC_DAY.exec(cell)![2] === "." ? "dotted" : "slashed" : cell.includes(",") ? "eitherComma" : "eitherDot";
        if (!first.has(key)) first.set(key, cell);
      } else if (said && !first.has(said)) first.set(said, cell);
    }
    const [a, b] = c.kind === "date" ? ["dayFirst", "monthFirst"] as const : ["comma", "dot"] as const;
    return { ...c, first, own: first.has(a) === first.has(b) ? null : first.has(a) ? a : b, mixed: first.has(a) && first.has(b) };
  });
  /** The one style the file's other columns of a kind agree on. */
  const agreed = (kind: FormatKind) => {
    const styles = new Set(heard.flatMap((h) => (h.kind === kind && h.own ? [h.own] : [])));
    return styles.size === 1 ? [...styles][0] : null;
  };
  const numbers = agreed("number") ?? (file.semicolons ? "comma" : null);
  const days = agreed("date");
  return heard.map(({ column, field, kind, money, first, own, mixed }): ColumnFormat => {
    const chosen = file.chosen?.find((c) => c.column === column && (kind === "date" ? c.as === "dayFirst" || c.as === "monthFirst" : c.as === "comma" || c.as === "dot"))?.as;
    const eitherDot = first.get("eitherDot"), eitherComma = first.get("eitherComma"), dotted = first.get("dotted"), slashed = first.get("slashed");
    const either = kind === "date" ? dotted ?? slashed : eitherDot ?? eitherComma;
    let as: CellStyle | null;
    if (chosen) as = chosen;
    else if (own) as = own;
    else if (!either) as = kind === "date" ? "monthFirst" : "dot";
    else if (kind === "date") as = mixed ? (file.american ? "monthFirst" : null)
      : dotted && !slashed ? "dayFirst" : days ?? (numbers === "comma" ? "dayFirst" : file.american ? "monthFirst" : null);
    else if (mixed || (eitherDot && eitherComma)) as = null;
    // 12,000 is twelve thousand unless the rest of the file writes decimals with a comma. 12.000 is nothing until something says.
    else as = eitherComma ? (numbers === "comma" ? null : "dot") : numbers;
    // An amount of 12.000 beside 12,500.50 isn't twelve: the column's other cells say nothing of who wrote this one.
    if (money && !chosen && (as === "dot" ? eitherDot : as === "comma" ? eitherComma : undefined)) as = null;
    const foreign = kind === "date" ? as === "dayFirst" && !!either : as === "comma";
    return {
      column, field, kind, as, cell: either ?? first.get(as ?? "") ?? "", either: !!either,
      tell: as === null || !!chosen || foreign || (!own && !!either && (kind === "date" || !!eitherDot)),
      ...(money ? { money } : {}), ...(money && eitherDot && eitherComma ? { clash: true as const } : {}),
    };
  });
}

/** Whether a cell needs its column's style, which nothing has settled. */
export const unsettled = (format: ColumnFormat | undefined, cell: string): boolean => !!format && (format.as === null || (!!format.clash && cell.includes(format.as === "comma" ? "," : "."))) && says(format.kind, unguarded(cell)) === "either";

/**
 * A number cell of a decided column as a figure that reads the same in every style: "12.000,50 €" is "12000.50 €". Its
 * signs, codes, brackets and percent stay. `cents`: the figure is in cents. One nothing settles, and text that is no
 * figure, stay as they are, to be asked about or refused.
 */
export function plainNumberCell(raw: string, format: ColumnFormat, cents = false): string {
  if (unsettled(format, raw)) return raw;
  const cell = unguarded(raw).trim();
  const amount = amountOf(bareFigure(cell));
  const says = amount && numberSays(amount.digits, !!amount.scale);
  const plain = amount ? plainNumber(amount, says === "dot" || says === "comma" ? says : format.as === "comma" ? "comma" : "dot") : cents && Number.isFinite(Number(cell || NaN)) ? cell : null;
  if (plain === null) return raw;
  const figure = [amount?.marks[0], plainDecimals(cents ? String(Number(plain) / 100) : plain), amount?.marks[1]].filter(Boolean).join(" ");
  return `${/^\(.*\)$/.test(cell) ? `(${figure})` : figure}${PERCENT.test(cell) ? "%" : ""}`;
}

/** How each field's cells still read once its columns are decided and rewritten: a column with cells nothing settled speaks for its field. */
export function openFormats(formats: readonly ColumnFormat[]): Map<string, ColumnFormat> {
  const by = new Map<string, ColumnFormat>();
  for (const f of formats) {
    const open = f.as === null || f.clash;
    if (open || !by.has(f.field)) by.set(f.field, open ? { ...f, as: null } : f);
  }
  return by;
}

/** Several cells of one field as one. Figures are kept apart: 500 and 900 side by side would read as 500,900, so two that differ are refused. */
export const joinedCell = (cells: readonly string[], kind?: FormatKind): string => (kind === "number" ? [...new Set(cells)].join(" / ") : cells.join(" "));
