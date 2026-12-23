#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
code=${CODE_BIN:-/usr/share/code/bin/code}
version=$(node -p "require('./local/package.json').version")
args=(--user-data-dir "$dir/data" --extensions-dir "$dir/ext")
"$code" "${args[@]}" --install-extension "$PWD/dist/codex-remote-bridge-$version.vsix"
"$code" "${args[@]}" --list-extensions --show-versions | grep -Fx "local-dev.codex-remote-bridge@$version"

# Load the installed VSIX in a separate, headless VS Code instance. Only the
# test harness is loaded from a development path.
export HOME="$dir" BRIDGE_TEST_ROOT="$dir" BRIDGE_TEST_VERSION="$version"
mkdir -p "$dir/other" "$dir/project" "$dir/harness" "$dir/data/User"
echo '{"name":"bridge-test","publisher":"local-dev","version":"0.0.1","engines":{"vscode":"^1.95.0"}}' > "$dir/harness/package.json"
echo '{"chat.disableAIFeatures":true,"extensions.autoUpdate":false,"extensions.autoCheckUpdates":false,"telemetry.telemetryLevel":"off"}' > "$dir/data/User/settings.json"
cp test-host.js "$dir/harness/run.js"
echo '{"folders":[{"path":"other"},{"path":"project"}]}' > "$dir/test.code-workspace"
# Simulate a previously opened single-folder window before starting the multi-root window.
python3 - <<'PYTHON'
import json, os, sqlite3
from pathlib import Path
root = Path(os.environ['BRIDGE_TEST_ROOT'])
workspace = (root/'project').as_uri()
legacy = root/'data/User/workspaceStorage/0123456789abcdef0123456789abcdef'
legacy.mkdir(parents=True)
(legacy/'workspace.json').write_text(json.dumps({'folder': workspace}))
with sqlite3.connect(legacy/'state.vscdb') as db:
    db.execute('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)')
    data = {'codexRemote.threads.v1':[dict(id='old', workspace=workspace, title='previous', time=1)],
            'approvalMode.v1.'+workspace:'full', 'checkpoint.v1.'+workspace+':old':{'points':[]}}
    db.execute('INSERT INTO ItemTable VALUES (?,?)', ('local-dev.codex-remote-bridge',json.dumps(data)))
PYTHON
app=${CODE_APP:-$(dirname "$(realpath "$code")")/../code}
if ! timeout 60 "$app" "${args[@]}" "$dir/test.code-workspace" --disable-workspace-trust --ozone-platform=headless --disable-gpu --disable-telemetry \
    --disable-updates --skip-welcome --skip-release-notes --extensionDevelopmentPath="$dir/harness" \
    --extensionTestsPath="$dir/harness/run.js" >"$dir/output" 2>&1 ||
    ! grep -Fxq "$version" "$dir/activation-ok"; then
    tail -40 "$dir/output"
    exit 1
fi
echo "VS Code activated installed bridge $version, opened chat and registered commands and settings"
