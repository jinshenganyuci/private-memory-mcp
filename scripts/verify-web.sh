#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
export PM_TASK_ROOT="${PM_TASK_ROOT:?Set PM_TASK_ROOT to a dedicated disposable test directory}"
task_root=$PM_TASK_ROOT
export PM_BROWSER_TEST=yes
export PM_URL=${PM_URL:?Set PM_URL to the isolated HTTPS test origin}
export PM_ACCESS=${PM_ACCESS:-$task_root/tmp/check-access}
export SHOTS=${SHOTS:-$task_root/build/shots}
cd "$root"
node tests/browser.mjs
PM_URL="$PM_URL/mcp" PM_QUERY='demoNormalize927' PM_EXPECT_MATCH=1 bash tests/hermes-probe.sh
