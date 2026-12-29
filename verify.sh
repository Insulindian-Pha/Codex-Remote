#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
export CODEX_HOME="$dir"
for file in local/*.js test*.js probe.js; do node --check "$file"; done
python3 test-conflicts.py
python3 test-recovery.py --large
for test in test-approval.js test-paste.js test-ui.js test-trace.js test-drop.js test-resume.js test-model.js test-parallel.js test-worktrees.js; do node "$test"; done
python3 test-browser.py
node test.js --codex --branches
python3 build.py
bash check.sh
(cd dist && sha256sum --check "codex-remote-bridge-$(node -p "require('../local/package.json').version").sha256")
