/**
 * The file a person has of a call, as text: a transcript or captions (.txt, .vtt, .srt, .md), or a Word document
 * (.docx), which is how Teams and Google Docs save one. What the text says is read elsewhere
 * (convex/lib/calls/pastedCall.ts). Runs in the browser; the server only ever gets the text.
 */
import { decodeCsvWithEncoding } from "../../convex/lib/objects/csvImport.ts";

export const CALL_ACCEPT = ".txt,.vtt,.srt,.md,.docx,text/plain,text/vtt,application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const FILE_MAX = 25 * 1024 * 1024;
/** A document's text, unpacked. */
const DOCUMENT_MAX = 40 * 1024 * 1024;

const AS_TEXT = "Export the transcript as .txt, .vtt, .srt or .docx, or copy its text and paste it.";
/** Why a file can't be read, from its name alone, or null when it may be one that can. */
function refusedByName(file: Pick<File, "name" | "type">): string | null {
  const ext = /\.([a-z0-9]+)$/i.exec(file.name)?.[1].toLowerCase() ?? "";
  if (["txt", "vtt", "srt", "docx", "md", "text", "json"].includes(ext)) return null;
  if (/^(audio|video)\//.test(file.type) || /^(mp3|m4a|wav|ogg|aac|flac|mp4|mov|webm|avi|mkv)$/.test(ext)) return `${file.name} is a recording. Canon reads the words, not the sound: ${AS_TEXT}`;
  if (/^image\//.test(file.type)) return `${file.name} is a picture. ${AS_TEXT}`;
  if (ext === "pdf") return `Canon can't read PDF files. Open ${file.name}, copy its text, and paste that.`;
  if (["doc", "rtf", "odt", "pages"].includes(ext)) return `Canon can't read .${ext} files. Open it, save it as Word (.docx) or plain text, and choose that file.`;
  if (["csv", "xls", "xlsx", "ods", "numbers"].includes(ext)) return `${file.name} is a spreadsheet, not a transcript. To bring in a list of companies or people, use Import.`;
  return file.type.startsWith("text/") ? null : `Canon can't read ${file.name} as a transcript. ${AS_TEXT}`;
}

/** Read the file, or refuse it in words that say what to do. */
export async function readCallFile(file: File): Promise<string> {
  const refusal = refusedByName(file);
  if (refusal) throw new Error(refusal);
  if (!file.size) throw new Error(`${file.name} is empty.`);
  if (file.size > FILE_MAX) throw new Error(`${file.name} is larger than 25 MB. ${AS_TEXT}`);
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (!/\.docx$/i.test(file.name)) {
    const wide = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : null;
    return wide ? new TextDecoder(wide).decode(buffer) : decodeCsvWithEncoding(buffer).text;
  }
  const { directory, unpack, walk } = await import("./xlsx-read.ts");
  let xml: string | null = null;
  const lines: string[] = [];
  try {
    xml = await unpack(bytes, directory(bytes), "word/document.xml", { left: DOCUMENT_MAX });
    let line = "", inText = 0;
    walk(xml ?? "", {
      open: (name) => { if (name === "t") inText++; else if (name === "tab") line += "  "; else if (name === "br" || name === "cr") line += "\n"; },
      text: (text) => { if (inText) line += text; },
      close: (name) => { if (name === "t") inText--; else if (name === "p") { lines.push(line); line = ""; } },
    });
  } catch {
    xml = null;
  }
  if (xml === null) throw new Error(`${file.name} is damaged, locked, or not a Word document. ${AS_TEXT}`);
  return lines.join("\n");
}
