set -eu
dir=$(mktemp -d)
code=${CODE_BIN:-/usr/share/code/bin/code}
"$code" --user-data-dir "$dir/data" --extensions-dir "$dir/ext" --install-extension "$PWD"/dist/codex-remote-bridge-0.4.15.vsix
"$code" --user-data-dir "$dir/data" --extensions-dir "$dir/ext" --list-extensions --show-versions
