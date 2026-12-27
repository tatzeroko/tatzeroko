#!/usr/bin/env bash
# Publishes the eight platforms' VSIXs in vsix/ with the vsce at $1, after
# checking that there are eight. Tested with a fake vsce by
# scripts/test/release-recovery.test.mjs.
set -e

# Each VSIX names its own target; vsce publishes them in turn.
# --skip-duplicate lets a later attempt finish what one began.
platforms=()
for vsix in vsix/tatzeroko-vscode-*.vsix; do
  [ "$vsix" = vsix/tatzeroko-vscode-universal.vsix ] || platforms+=("$vsix")
done
[ "${#platforms[@]}" = 8 ] || {
  echo "::error::expected eight platform VSIXs"
  exit 1
}
"$1" publish --oidc --skip-duplicate \
  --packagePath "${platforms[@]}"
