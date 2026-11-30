/**
 * The JSON payload of each `data:` line in a server-sent-events stream, in order. Blank payloads, the `[DONE]`
 * sentinel and lines that are not JSON are skipped; `event:`, `id:` and comment lines are ignored. Each `data:` line is
 * one event (OpenAI-style streams never split one across lines). Pure and free of Node imports.
 */
export async function* readSseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split("\n");
      buffer = done ? "" : (lines.pop() ?? "");
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        let event: unknown;
        try { event = JSON.parse(data); } catch { continue; }
        yield event;
      }
      if (done) return;
    }
  } finally {
    reader.releaseLock();
  }
}
