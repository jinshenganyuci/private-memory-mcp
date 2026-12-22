#!/usr/bin/env bash
set -euo pipefail
if [[ ! -f package.json ]]; then cd "$(dirname "$0")/.."; fi
npm_config_cache="${npm_config_cache:-$HOME/.cache/private-memory-mcp/npm}"
mkdir -p "$npm_config_cache"
jobname="private-memory-ci-$$"
docker run --platform linux/amd64 --rm --name "$jobname" -v "$PWD:/work" -v "$npm_config_cache:/root/.npm" -w /work node:24-bookworm-slim bash -euc '
if [[ ! -f package-lock.json ]]; then npm install --package-lock-only --prefer-offline --no-audit --no-fund --fetch-retries 1; fi
if [[ ! -x node_modules/.bin/tsc ]]; then npm ci --no-audit --no-fund --prefer-offline --fetch-retries 1; fi
npm run check
npm test
npm run build'
