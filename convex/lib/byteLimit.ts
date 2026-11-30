export class ByteLimitError extends Error {}

export async function readBoundedBytes(message: Request | Response, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const declared = Number(message.headers.get("content-length"));
  if (declared > maxBytes) {
    void message.body?.cancel().catch(() => {});
    throw new ByteLimitError("Body too large");
  }
  if (!message.body) return new Uint8Array();
  const reader = message.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new ByteLimitError("Body too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
