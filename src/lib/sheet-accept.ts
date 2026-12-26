/** For a file input: the older and other formats can be picked, to be told what to do with them. */
export const SHEET_ACCEPT = ".xlsx,.xlsm,.csv,.xls,.xlsb,.ods,.numbers,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
/** The same where people come in too: a phone, iCloud and a Mac save contacts as cards. */
export const PEOPLE_ACCEPT = `${SHEET_ACCEPT},.vcf,.vcard,text/vcard,text/x-vcard`;
/** Whether a file holds contact cards, by its name or type. */
export const isCards = (file: Pick<File, "name" | "type">) => /\.vc(?:f|ard)$/i.test(file.name) || /^text\/(?:x-)?vcard$/i.test(file.type);
