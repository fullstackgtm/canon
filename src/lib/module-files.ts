import type { FunctionArgs } from "convex/server";
import { api } from "../../convex/_generated/api.js";
import type { ViewerOutcome, ViewerSession } from "./viewer-session.ts";

type UploadedFile = { id: string; name: string; bytes: number };

export function uploadModuleFile(
  session: ViewerSession, module: string, post: (url: string, signal: AbortSignal) => Promise<Response>,
  publish: (file: UploadedFile) => undefined, onError: (cause: unknown) => undefined,
) {
  return session.run(async (client) => {
    const { url } = await client.mutation(api.modules.uploadUrl, { module });
    const response = await client.step((signal) => post(url, signal));
    const body: unknown = await client.step(() => response.json().catch(() => null));
    if (body && typeof body === "object" && "error" in body && typeof body.error === "string") throw new Error(body.error);
    if (!response.ok || !body || typeof body !== "object"
      || !("id" in body) || typeof body.id !== "string" || !body.id
      || !("name" in body) || typeof body.name !== "string"
      || !("bytes" in body) || typeof body.bytes !== "number" || !Number.isSafeInteger(body.bytes) || body.bytes < 0) {
      throw new Error(`The upload failed (${response.status}).`);
    }
    return { id: body.id, name: body.name, bytes: body.bytes };
  }, publish, onError);
}

type DocumentRequest = { file: FunctionArgs<typeof api.modules.fileUrl> } | { pdf: FunctionArgs<typeof api.modules.pagePdf> };
type Destination = { kind: "file"; url: string } | { kind: "pdf"; blob: Blob; filename: string };

export async function openModuleDocument<Tab extends Pick<Window, "close" | "closed">>(
  session: ViewerSession, request: DocumentRequest, open: () => Tab | null,
  show: (tab: Tab | null, url: string, filename?: string) => undefined, onError: (cause: unknown) => undefined,
): Promise<ViewerOutcome> {
  if (!session.isActive()) return "cancelled";
  const tab = open();
  let delivered = false;
  try {
    return await session.run(async (client): Promise<Destination> => {
      if ("file" in request) {
        const file = await client.query(api.modules.fileUrl, request.file);
        if (!file || !/^https?:\/\//i.test(file.url)) throw new Error("You can't download that file.");
        return { kind: "file", url: file.url };
      }
      const { filename, contentType, base64 } = await client.action(api.modules.pagePdf, request.pdf);
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      return { kind: "pdf", blob: new Blob([bytes], { type: contentType }), filename };
    }, (destination) => {
      const url = destination.kind === "pdf" ? URL.createObjectURL(destination.blob) : destination.url;
      try {
        show(tab?.closed ? null : tab, url, destination.kind === "pdf" ? destination.filename : undefined);
        delivered = true;
      } finally {
        if (destination.kind === "pdf") {
          if (delivered) setTimeout(() => URL.revokeObjectURL(url), 60_000);
          else URL.revokeObjectURL(url);
        }
      }
    }, onError);
  } finally {
    if (!delivered && !tab?.closed) tab?.close();
  }
}
