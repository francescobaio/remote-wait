#!/bin/sh
# Builds cli/remote-wait.mjs, the remote-wait command as one plain JavaScript file that runs on Node 16 or later.
# Run it after changing cli/ or hooks/; CI checks that the committed file is up to date.
set -e
cd "$(dirname "$0")/.."
npx -y esbuild@0.25.12 cli/bin.ts --bundle --platform=node --format=esm --target=node16 \
  --banner:js='// Built by tools/build-cli.sh from cli/ and hooks/; do not edit.' \
  --log-level=warning --outfile=cli/remote-wait.mjs
