import { bundleCli } from "../../../lib/cliBundle.ts";

/**
 * The canon CLI as one file, so a machine with Node and nothing else can run it (docs/remote-mcp.md, "The CLI"):
 * `curl -fsSL <site>/cli/canon.mjs -o canon.mjs && node canon.mjs login --device --url <site>`. It is built with the
 * site and served as a static answer, so it is always the version this site was tested with.
 */
export const dynamic = "force-static";

export async function GET() {
  return new Response(await bundleCli(), {
    headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" },
  });
}
