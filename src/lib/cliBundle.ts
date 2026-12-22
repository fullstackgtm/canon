import { join } from "node:path";

/** cli/canon.ts and what it imports as one ESM file. Not minified: people read what they are told to download and run. */
export async function bundleCli(root = process.cwd()): Promise<string> {
  // Only the build runs this, so the installed app need not carry esbuild.
  const { build } = await import("esbuild");
  const { outputFiles } = await build({
    absWorkingDir: root,
    entryPoints: [join(root, "cli/canon.ts")],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    target: "node22.15",
    legalComments: "inline",
    logLevel: "silent",
    // Some dependencies are CommonJS and call require for Node's own modules.
    banner: { js: 'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);' },
  });
  return outputFiles[0]!.text;
}
