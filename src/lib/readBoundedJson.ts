import { ByteLimitError, readBoundedBytes } from "../../convex/lib/byteLimit.ts";

export async function readBoundedJson(request: Request, maxBytes: number): Promise<Record<string, unknown> | Response> {
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readBoundedBytes(request, maxBytes)));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch (error) {
    if (error instanceof ByteLimitError) return Response.json({ error: "Request body too large" }, { status: 413 });
  }
  return Response.json({ error: "Request body must be a JSON object" }, { status: 400 });
}
