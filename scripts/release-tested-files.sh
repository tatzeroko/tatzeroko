#!/usr/bin/env bash
# Checks the files release.extensions.yml is about to publish, in vsix/:
# SHA256SUMS lists nine VSIXs that match it, and each build record matches the
# release's version and revision. Exits 1 with a reason otherwise.
#
# Reads VERSION, REVISION, TESTED_SHA256 and BY_HAND from the environment. Run
# from the repository's root. Tested by scripts/test/release-recovery.test.mjs.
set -e

fail() {
  echo "::error::$1"
  exit 1
}
SUMS_SHA256=$(sha256sum vsix/SHA256SUMS | cut -d' ' -f1)
echo "SHA256SUMS: $SUMS_SHA256"
[ -z "$TESTED_SHA256" ] || [ "$SUMS_SHA256" = "$TESTED_SHA256" ] || fail "tested-sha256 differs from the run's SHA256SUMS"
if [ -n "$BY_HAND" ]; then
  # Each VSIX tested by hand is the one this run publishes.
  IFS=, read -r -a tested <<<"$BY_HAND"
  for entry in "${tested[@]}"; do
    read -r TARGET SHA256 <<<"$entry"
    grep -qxF "$SHA256  tatzeroko-vscode-$TARGET.vsix" vsix/SHA256SUMS ||
      fail "the $TARGET VSIX in SHA256SUMS is not the one tested by hand"
  done
fi
# Eight platforms and the universal VSIX, every one as listed.
[ "$(wc -l <vsix/SHA256SUMS)" -eq 9 ] || fail "SHA256SUMS does not list nine VSIXs"
node scripts/check-sha256.mjs vsix/SHA256SUMS
# Each was built from this revision and version, from a clean tree.
for record in vsix/*.vsix.json; do
  VSIX="vsix/$(jq -r .vsix "$record")"
  jq -e --arg v "$VERSION" --arg r "$REVISION" --arg s "$(sha256sum "$VSIX" | cut -d' ' -f1)" \
    '.version == $v and .revision == $r and .dirty == false and .sha256 == $s' "$record" >/dev/null ||
    fail "$record does not match the release"
done
