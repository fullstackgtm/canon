// A person's own file becomes the rows the importer reads: an Excel tab as Excel shows it, and a CSV whose column names
// are not on its first line. A miss here saves wrong values (a serial number for a date, a phone without its zero).
import assert from "node:assert/strict";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import { autoMap, cleanCell, parseCsv, plainRecords } from "../convex/lib/objects/csvImport.ts";
import { columnFormats } from "../convex/lib/objects/cellFormats.ts";
import { resolveObjectDef, STANDARD_OBJECTS } from "../convex/lib/objects/registry.ts";
import { crc32, zipStore } from "../modules/kernel/xlsx.ts";
import { contactsCsv, readContacts } from "../src/lib/contacts-file.ts";
import { openSpreadsheet, tableOf } from "../src/lib/spreadsheet-file.ts";
import { readXlsx, shownNumber, XLSX_LIMITS, XlsxError } from "../src/lib/xlsx-read.ts";

const utf8 = new TextEncoder();
const rel = (id: string, type: string, target: string, more = "") => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"${more}/>`;
const FORMATS = ["General", "yyyy-mm-dd", '"$"#,##0.00', "0%", "00000", "(###) ###-####", "#,##0.000", '"1.000-"000'];
function parts(tabs: Array<{ name: string; xml: string; hidden?: boolean }>, strings: string[] = []): Record<string, string> {
  return {
    "_rels/.rels": `<Relationships>${rel("a", "officeDocument", "xl/workbook.xml")}</Relationships>`,
    "xl/workbook.xml": `<workbook xmlns:r="r"><sheets>${tabs.map((t, i) => `<sheet name="${t.name}" sheetId="${i + 1}"${t.hidden ? ' state="hidden"' : ""} r:id="s${i}"/>`).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships>${tabs.map((_, i) => rel(`s${i}`, "worksheet", `/xl/worksheets/sheet${i + 1}.xml`)).join("")}${rel("x", "sharedStrings", "sharedStrings.xml")}${rel("y", "styles", "styles.xml")}${rel("z", "externalLink", "http://127.0.0.1/", ' TargetMode="External"')}</Relationships>`,
    "xl/sharedStrings.xml": `<sst>${strings.map((s) => `<si>${s}</si>`).join("")}</sst>`,
    "xl/styles.xml": `<styleSheet><numFmts>${FORMATS.map((f, i) => `<numFmt numFmtId="${170 + i}" formatCode="${f.replace(/"/g, "&quot;")}"/>`).join("")}</numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs>${FORMATS.map((_, i) => `<xf numFmtId="${170 + i}"/>`).join("")}</cellXfs></styleSheet>`,
    ...Object.fromEntries(tabs.map((t, i) => [`xl/worksheets/sheet${i + 1}.xml`, t.xml])),
  };
}
const zip = (files: Record<string, string>) => zipStore(Object.entries(files).map(([name, text]) => ({ name, data: utf8.encode(text) })));
const asFile = (bytes: Uint8Array | string, name: string) => new File([bytes as Uint8Array<ArrayBuffer>], name);
const rowsOf = async (file: File) => parseCsv(await file.text());

test("a number comes in as its cell shows it, dates year first, and in full where the format hides part of it", () => {
  for (const [value, code, shown] of [
    [46371, "m/d/yyyy", "2026-12-15"], [46371.604166666664, "m/d/yy h:mm AM/PM", "2026-12-15 14:30"], [46371, "[$-409]d-mmm-yy;@", "2026-12-15"], [46371, "yyyy", "2026"], [0.5, "h:mm", "12:00"], [1.5, "[h]:mm", "36:00"], [0.5, "h:mm:ss", "12:00:00"], [62 / 86_400, "mm:ss", "01:02"], [1.5, "[mm]:ss", "2160:00"],
    [1234.5, '_("$"* #,##0.00_);_("$"* \\(#,##0.00\\);_("$"* "-"??_);_(@_)', "$1234.50"], [-1234.5, '"$"#,##0.00_);[Red]\\("$"#,##0.00\\)', "-$1234.50"], [-5, "0;[Red]0", "-5"], [0, '#,##0;-#,##0;"-"', "0"],
    [48000, '[$€-407]#,##0', "€48000"], [48370, '0.0,"K"', "48370"], [48370, '"$"#,##0,.0"K"', "48370"], [48_370_000, '"$"#,##0,,.0"M"', "48370000"], [-1e-16, '#,##0.00;(#,##0.00)', "0.00"], [-0.004, '"$"#,##0.00_);\\("$"#,##0.00\\)', "$0.00"], [0.155, "0.0%", "15.5%"], [1.005, "0.00", "1.01"], [2.5, "0.##", "2.5"],
    [5550100142, "(###) ###-####", "(555) 010-0142"], [5550142, "[<=9999999]###-####;(###) ###-####", "555-0142"], [2139, "00000", "02139"], [42, '"ID-"0000', "ID-0042"], [123456789, "000-00-0000", "123-45-6789"],
    [12025550123, "0.00E+00", "12025550123"], [12025550123, "General", "12025550123"], [0.30000000000000004, "General", "0.3"], [1.25e-7, "General", "0.000000125"], [0.5, "# ?/?", "0.5"], [7, "@", "7"],
  ] as const) assert.equal(shownNumber(value, code), shown, `${value} as ${code}`);
  assert.equal(shownNumber(46371 - 1462, "yyyy-mm-dd", true), "2026-12-15");
});

const PEOPLE = `<worksheet><cols><col min="6" max="6" hidden="1"/></cols><sheetData>
  <row r="1"><c r="A1" t="inlineStr"><is><t>Prospects &amp; friends</t></is></c></row>
  <row r="3"><c r="A3" t="s"><v>0</v></c><c r="B3" t="s"><v>1</v></c><c r="C3" t="inlineStr"><is><t>Seen</t></is></c><c r="D3" t="inlineStr"><is><t>Value</t></is></c><c r="E3" t="inlineStr"><is><t>Zip</t></is></c><c r="F3" t="inlineStr"><is><t>Note</t></is></c></row>
  <row r="4"><c r="A4" t="inlineStr"><is><t>Acme, Inc</t></is></c><c r="B4" t="s"><v>2</v></c><c r="C4" s="1"><v>46371</v></c><c r="D4" s="2"><f>1+1</f><v>1200</v></c><c r="E4" s="4"><v>2139</v></c><c r="F4" t="str"><f>"a"</f><v>say "hi"</v></c></row>
  <row r="5" hidden="1"><c r="A5" t="inlineStr"><is><t>Hidden Co</t></is></c><c r="B5" t="inlineStr"><is><t>Hal</t></is></c></row>
  <row r="7"><c r="B7" t="inlineStr"><is><t>Bo</t></is></c><c r="C7" t="e"><v>#N/A</v></c><c r="D7" s="2"><f>B1*2</f></c></row>
</sheetData><mergeCells><mergeCell ref="A4:A7"/><mergeCell ref="A1:F1"/></mergeCells></worksheet>`;
const STRINGS = ["<r><t>Com</t></r><r><t>pany</t></r>", "<t>Name</t><rPh><t>ネーム</t></rPh>", "<t>Ann_x000D_\nLee</t>"];

test("a workbook's tab is the file the importer reads, each row at its own number, and says what it left out", async () => {
  const file = asFile(zip(parts([{ name: "People", xml: PEOPLE }, { name: "Empty", xml: "<worksheet><sheetData/></worksheet>" }, { name: "Old", xml: PEOPLE, hidden: true }], STRINGS)), "List.xlsx");
  const sheet = await openSpreadsheet(file);
  assert.deepEqual(sheet.tabs.map((t) => t.name), ["People"]);
  const table = tableOf(sheet, { tab: 0 });
  assert.equal(table.headerRow, 3);
  assert.deepEqual(await rowsOf(table.file), [
    ["Company", "Name", "Seen", "Value", "Zip", "Note"], [""], [""],
    ["Acme, Inc", "Ann\nLee", "2026-12-15", "$1200.00", "02139", 'say "hi"'], [""], [""],
    ["Acme, Inc", "Bo"],
  ]);
  for (const said of [/Row 1 is above/, /1 hidden row left out: 5/, /Hidden column included: F/, /Merged cells/, /1 cell with an error.*: C7/, /1 formula has no saved result.*: D7/, /Hidden tab not read: Old/]) assert.ok(table.notes.some((n) => said.test(n)), String(said));
  assert.deepEqual((await rowsOf(tableOf(sheet, { tab: 0, hidden: true }).file))[4], ["Hidden Co", "Hal"]);
  assert.deepEqual((await rowsOf(tableOf(sheet, { tab: 0, headerRow: 4 }).file))[0][0], "Acme, Inc");
});

test("a number shown with three decimals can't be taken for thousands beside an amount typed 50.000, and is text as its cell shows it", async () => {
  const cells = [12, 12.5, 12.345, 12000].map((n, i) => `<row r="${i + 2}"><c r="A${i + 2}" t="inlineStr"><is><t>R${i}</t></is></c><c r="B${i + 2}" s="6"><v>${n}</v></c><c r="C${i + 2}" s="${i % 2 ? 7 : 0}"><v>${[100.123, 12, 1.5, 7][i]}</v></c></row>`).join("");
  const xml = `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c><c r="B1" t="inlineStr"><is><t>Fee</t></is></c><c r="C1" t="inlineStr"><is><t>Code</t></is></c></row>${cells}</sheetData></worksheet>`;
  const table = tableOf(await openSpreadsheet(asFile(zip(parts([{ name: "T", xml }])), "T.xlsx")), { tab: 0 });
  const records = await rowsOf(table.file);
  assert.deepEqual(records.slice(1).map((r) => r.slice(1).map((c) => c.trim())), [["12.000", "100.123"], ["12.500", "1.000-012"], ["12.345", "1.5"], ["12000.000", "1.000-007"]]);
  const amount = resolveObjectDef(STANDARD_OBJECTS.deal).byApiName.get("amount")!;
  const typed = [...records, ["R4", "50.000", ""]];
  const formats = columnFormats([{ column: 1, field: "amount", kind: "number", money: true }], typed, { chosen: [{ column: 1, as: "comma" }] });
  assert.deepEqual(plainRecords(typed, formats).slice(1).map((r) => cleanCell("deal", amount, r[1])), ["1200", "1250", "1235", "1200000", "5000000"]);
});

test("LinkedIn's Connections.csv is read from its column names, and its URL is the person's", async () => {
  const contact = resolveObjectDef(STANDARD_OBJECTS.contact), account = resolveObjectDef(STANDARD_OBJECTS.account);
  const notes = 'Notes:\n"When exporting your connection data, you may notice that some of the email addresses are missing, for example."\n\n';
  // The file since 20 December 2026, and the one before it.
  for (const [columns, row, person] of [
    ["First Name,Last Name,URL,Connected On", "Ann,Lee,https://www.linkedin.com/in/ann,20 Dec 2026", ["fullName", "fullName", "linkedinUrl", null]],
    ["First Name,Last Name,URL,Email Address,Company,Position,Connected On", "Ann,Lee,https://www.linkedin.com/in/ann,,Acme,CEO,01 Dec 2026", ["fullName", "fullName", "linkedinUrl", "email", "company", "title", null]],
  ] as const) {
    const table = tableOf(await openSpreadsheet(asFile(`${notes}${columns}\n${row}\n`, "Connections.csv")), { tab: 0 });
    const records = await rowsOf(table.file);
    assert.deepEqual([records[0], records[4]], [columns.split(","), row.split(",")]);
    assert.deepEqual(autoMap("contact", contact, records[0]), person);
    assert.ok(!autoMap("account", account, records[0]).includes("domain"));
  }
  // A CSV that starts with its header goes up as it is: narrower than its rows, named like a zip, or one column.
  for (const text of ["Name;Domain\nAcme;acme.com\n", "Name,Domain,,,\nAcme,acme.com,a,b,c\nBeta,beta.com,a,b,c\n", "PK,Name\n1,Acme\n", "Name,,\nAcme,acme.com,x\nBeta,beta.com,y\n", "Note\none; two\nthree; four\nfive; six\n"]) {
    const plain = asFile(text, "a.csv");
    assert.equal(tableOf(await openSpreadsheet(plain), { tab: 0 }).file, plain, text);
  }
  const semicolons = tableOf(await openSpreadsheet(asFile("Export\n\nName;Domain;City\nAcme;acme.com;Oslo\n", "b.csv")), { tab: 0 });
  assert.deepEqual((await rowsOf(semicolons.file))[0], ["Name", "Domain", "City"]);
});

/** A zip of one deflated part, whose directory says it unpacks to `size`. */
function deflated(name: string, text: string, size?: number): Uint8Array {
  const raw = utf8.encode(text), data = new Uint8Array(deflateRawSync(raw));
  const out = zipStore([{ name, data }]);
  const v = new DataView(out.buffer);
  const central = v.getUint32(out.length - 6, true);
  v.setUint16(8, 8, true); v.setUint16(central + 10, 8, true);
  v.setUint32(central + 16, crc32(raw), true); v.setUint32(central + 24, size ?? raw.length, true);
  return out;
}

test("a file that is too much, locked, damaged or no workbook is refused before it is read", async () => {
  const kind = (bytes: Uint8Array, limits = {}) => readXlsx(bytes, { ...XLSX_LIMITS, ...limits }).then(() => "read", (e) => (e instanceof XlsxError ? e.kind : String(e)));
  const good = zip(parts([{ name: "A", xml: PEOPLE }], STRINGS));
  assert.equal(await kind(good), "read");
  assert.equal(await kind(good, { cells: 10 }), "large");
  assert.equal(await kind(good, { unpacked: 500 }), "large");
  const root = `<Relationships>${rel("a", "officeDocument", "xl/workbook.xml")}</Relationships>`;
  assert.equal(await kind(deflated("_rels/.rels", root)), "not-xlsx");
  // A part that unpacks to more than it says, and one that says it is enormous.
  assert.equal(await kind(deflated("_rels/.rels", " ".repeat(5_000_000), 100)), "damaged");
  assert.equal(await kind(deflated("_rels/.rels", root, 0xfffffff0)), "large");
  assert.equal(await kind(good.subarray(0, good.length - 40)), "damaged");
  assert.equal(await kind(zip({ ...parts([{ name: "A", xml: PEOPLE }]), "xl/workbook.xml": '<!DOCTYPE x [<!ENTITY a "aaaa">]><workbook/>' })), "damaged");
  assert.equal(await kind(zip(parts([{ name: "A", xml: '<worksheet><sheetData><row r="1"><c r="XFD1"><v>1</v></c></row></sheetData></worksheet>' }]))), "large");
  // Cut short, a row past Excel's last, and small files that name one long text or format from many cells.
  const sheet = (rows: string) => `<worksheet><sheetData>${rows}</sheetData></worksheet>`;
  assert.equal(await kind(zip(parts([{ name: "A", xml: PEOPLE.slice(0, PEOPLE.indexOf("</sheetData>")) }], STRINGS))), "damaged");
  assert.equal(await kind(zip(parts([{ name: "A", xml: sheet('<row r="999999999"><c><v>1</v></c></row>') }]))), "damaged");
  const many = Array.from({ length: 100 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="s"><v>0</v></c></row>`).join("");
  assert.equal(await kind(zip(parts([{ name: "A", xml: sheet(many) }], [`<t>${"x".repeat(1000)}</t>`])), { text: 50_000 }), "large");
  // A text cell with no text is blank, not the workbook's first text.
  assert.deepEqual((await readXlsx(zip(parts([{ name: "A", xml: sheet('<row r="1"><c r="A1" t="s"/><c r="B1" t="s"><v>0</v></c></row>') }], ["<t>Company</t>"]))))[0].rows[0].cells, ["", "Company"]);
  assert.equal(await kind(zip(parts([{ name: "A", xml: sheet('<row r="1"><c r="A1" t="s"><v>5</v></c></row>') }], ["<t>Company</t>"]))), "damaged");
  const old = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0]);
  await assert.rejects(openSpreadsheet(asFile(old, "old.xlsx")), /old \.xls format/);
  await assert.rejects(openSpreadsheet(asFile(new Uint8Array([...old, ...[..."EncryptedPackage"].flatMap((c) => [c.charCodeAt(0), 0])]), "locked.xlsx")), /locked with a password/);
  await assert.rejects(openSpreadsheet(asFile("Name,Domain\nAcme,acme.com", "renamed.xlsx")), /damaged or isn't an Excel workbook/);
});

test("an address book from a phone, Google or Outlook is read without matching a column, and only who is picked is in the file made of it", async () => {
  const cards = `BEGIN:VCARD\nVERSION:3.0\nN:Ruiz;Ana;;;\nFN:Ana Ruiz\nORG:Kestrel Roofing;Sales\nTEL;type=WORK:+1 555 010 0100\nTEL;type=CELL:+1 555 010 0101\nTEL;type=WORK,FAX:+1 555 010 0109\nitem1.EMAIL:ana.ruiz.test@gmail.com\nEMAIL;type=WORK:ana@kestrel.test\nBDAY:1990-01-01\nADR;type=HOME:;;1 Elm St;Reno;NV;;\nPHOTO;ENCODING=b:AAAA\n BBBB\nEND:VCARD
BEGIN:VCARD\nVERSION:3.0\nFN:Bo\nTEL:555-010-0200\nEND:VCARD\nBEGIN:VCARD\nVERSION:3.0\nFN:Bo\nTEL;CELL:(555) 010-0200\nNOTE:Met at the fair\nEND:VCARD\nBEGIN:VCARD\nVERSION:3.0\nTEL:555-010-0300\nEND:VCARD`;
  const google = `First Name,Middle Name,Last Name,Organization Name,Organization Title,Birthday,Notes,Labels,E-mail 1 - Label,E-mail 1 - Value,Phone 1 - Label,Phone 1 - Value,Phone 2 - Label,Phone 2 - Value,Address 1 - Street,Website 1 - Value
Ana,,Ruiz,Kestrel Roofing,,1990-01-01,,* myContacts,Work,ana@kestrel.test ::: ana.ruiz.test@gmail.com,Work,+1 555 010 0100,Mobile,+1 555 010 0101,1 Elm St,
Bo,,,,,,Met at the fair,,,,Mobile,555-010-0200,,,,`;
  const outlook = `Title,First Name,Last Name,Company,Job Title,Home Street,Business Fax,Business Phone,Home Phone,Mobile Phone,Birthday,E-mail Address,E-mail 2 Address,Notes,Web Page
Ms,Ana,Ruiz,Kestrel Roofing,,1 Elm St,+1 555 010 0109,+1 555 010 0100,,+1 555 010 0101,1/1/1990,ana@kestrel.test,ana.ruiz.test@gmail.com,,
,Bo,,,,,,,,555-010-0200,0/0/00,,,Met at the fair,`;
  for (const [name, text, left] of [["All.vcf", cards, 1], ["contacts.csv", google, 0], ["Outlook.csv", outlook, 0]] as const) {
    const book = (await readContacts(asFile(text, name)))!;
    assert.deepEqual([book.contacts.map((c) => c.name), book.atWork, book.left], [["Ana Ruiz", "Bo"], 1, left], name);
    const [ana, bo] = book.contacts;
    assert.deepEqual([ana.company, ana.title, ana.emails, ana.phones], ["Kestrel Roofing", "", ["ana@kestrel.test", "ana.ruiz.test@gmail.com"], ["+1 555 010 0101", "+1 555 010 0100"]], name);
    assert.equal(bo.note, "Met at the fair", name);
    const [header, ...rows] = parseCsv(contactsCsv([ana], [{ id: "con_1", fullName: "Ana Ruiz", emails: ["ana.ruiz.test@gmail.com"] }]).csv);
    assert.deepEqual(Object.fromEntries(header.map((h, i) => [h, rows[0][i].replace(/^'/, "")])), { "Full name": "Ana Ruiz", Company: "Kestrel Roofing", Email: "ana.ruiz.test@gmail.com", "Additional emails": "ana@kestrel.test", Phone: "+1 555 010 0101", "Additional phones": "+1 555 010 0100" }, name);
    assert.equal(rows.length, 1);
  }
  // Canon has the address under a name that can't be told to be theirs: neither renamed nor added again.
  const [bob] = (await readContacts(asFile("BEGIN:VCARD\nVERSION:3.0\nFN:Bob Jones\nEMAIL:jones@kestrel.test\nTEL:555-010-0400\nEND:VCARD", "Bob.vcf")))!.contacts;
  assert.deepEqual(contactsCsv([bob], [{ id: "con_2", fullName: "Robert Jones", emails: ["jones@kestrel.test"] }]), { csv: contactsCsv([]).csv, people: 0, unsure: [{ name: "Bob Jones", as: "Robert Jones" }] });
  // Nor when the card of the person Canon knows takes the address first.
  assert.deepEqual(contactsCsv([{ ...bob, name: "Robert Jones", phones: [] }, bob], [{ id: "con_2", fullName: "Robert Jones", emails: ["jones@kestrel.test"] }]).unsure.map((p) => p.name), ["Bob Jones"]);
  // Another tool's list of people has columns only the matching step can take.
  assert.equal(await readContacts(asFile("First Name,Last Name,Company,Title,Email Address,Mobile Phone,Lead Status\nAna,Ruiz,Kestrel,CEO,ana@kestrel.test,1,New", "leads.csv")), null);
  assert.equal(await readContacts(asFile("Name,Email,Phone\nAna,ana@kestrel.test,1", "list.csv")), null);
});
