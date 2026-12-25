#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
if [ "${1:-}" = "--pi-runtime" ]; then
  ./node_modules/.bin/tsgo --noEmit -p services/pi-runtime/tsconfig.json
  exit
fi
./node_modules/.bin/next typegen
# Boat preserves node_modules across syncs. tsgo can miss errors in unchanged
# consumers of edited ambient types, so reuse app state only for identical inputs.
cache=node_modules/.cache/canoncrm-typecheck
mkdir -p "$cache"
app=(./node_modules/.bin/tsgo --noEmit --checkers 2 -p tsconfig.json)
# Keep the two-checker limit for both passes so they fit the 8 GB sandbox.
if key="$("${app[@]}" --listFilesOnly | node -e '
  const { readFileSync } = require("node:fs");
  const hash = require("node:crypto").createHash("sha256");
  const files = readFileSync(0, "utf8").trimEnd().split(/\r?\n/);
  for (const path of ["tsconfig.json", ...files]) {
    const data = readFileSync(path);
    hash.update(JSON.stringify([path, data.length])).update(data);
  }
  console.log(hash.digest("hex"));
')"; then
  info="$cache/app-$key.tsbuildinfo"
  for old in "$cache"/app-*.tsbuildinfo; do
    if [ "$old" != "$info" ] && [ -f "$old" ]; then rm -f "$old"; fi
  done
  "${app[@]}" --tsBuildInfoFile "$info"
else
  # Let the compiler report configuration or resolution errors itself.
  "${app[@]}" --incremental false
fi
./node_modules/.bin/tsgo --noEmit -p convex/tsconfig.json --incremental --tsBuildInfoFile "$cache/convex.tsbuildinfo"
