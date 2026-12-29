#!/usr/bin/env bash
# Checks that an earlier run is one release.extensions.yml may publish from:
# this workflow's run of a release tag, every build and test passed (but the
# install jobs tested by hand that never got a runner), and the tag still naming
# a revision on main. Writes tag, version and revision to GITHUB_OUTPUT; exits 1
# with a reason otherwise. Publishes nothing and only reads the API.
#
# Reads GITHUB_REF, GITHUB_REPOSITORY, GITHUB_OUTPUT, GH_TOKEN, TESTED_RUN,
# TESTED_SHA256 and BY_HAND from the environment. Tested by
# scripts/test/release-recovery.test.mjs.
set -e

# A failed page of a paginated job list must fail the step.
set -o pipefail
fail() {
  echo "::error::$1"
  exit 1
}
[ "$GITHUB_REF" = refs/heads/main ] || fail "publish a tested run only from a dispatch on main"
[[ "$TESTED_SHA256" =~ ^[0-9a-f]{64}$ ]] || fail "tested-sha256 must be a full SHA-256"
# The install jobs tested by hand: one target, or both macOS targets.
EXCUSED=()
if [ -n "$BY_HAND" ]; then
  one='^([a-z0-9-]+) [0-9a-f]{64}$'
  macos='^(darwin-arm64) [0-9a-f]{64},(darwin-x64) [0-9a-f]{64}$'
  [[ "$BY_HAND" =~ $one || "$BY_HAND" =~ $macos ]] ||
    fail "install-tested-by-hand must be '<target> <full sha256>', or 'darwin-arm64 <sha256>,darwin-x64 <sha256>'"
  for target in "${BASH_REMATCH[@]:1}"; do
    EXCUSED+=("Targets / Install $target")
  done
fi
RUN=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$TESTED_RUN")
# This workflow, in this repository, run by the push of a release tag.
jq -e --arg repo "$GITHUB_REPOSITORY" '.path == ".github/workflows/release.extensions.yml"
  and .event == "push" and .head_repository.full_name == $repo
  and (.head_branch | test("^extension-[0-9]+\\.[0-9]+\\.[0-9]+$"))' <<<"$RUN" >/dev/null ||
  fail "run $TESTED_RUN is not a release tag run of this workflow"
# Every build and test job passed: the version, all builds, and every
# install and Alpine test (8 addons, WebAssembly, packaging, 7
# installs, 2 Alpine runs, and the version: 20). The jobs that check and
# publish the built files run again from this dispatch, so their result
# in the tag run does not matter. "Publish VSIX" is the single publishing
# job of the runs up to extension 0.4.0.
JOBS=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$TESTED_RUN/jobs?per_page=100" \
  --jq '[.jobs[] | select(.name | IN("Publish VSIX", "Verify release VSIXs", "Publish Marketplace",
    "Publish Open VSX", "Open VSX readiness", "Attach GitHub release assets") | not)]')
[ "$(jq length <<<"$JOBS")" -ge 20 ] || fail "the run has fewer jobs than a release builds and tests"
for name in ${EXCUSED[@]+"${EXCUSED[@]}"}; do
  # The excused job exists once, was cancelled, and never ran a step.
  jq -e --arg name "$name" '[.[] | select(.name == $name)] | length == 1 and
    all(.conclusion == "cancelled" and (.runner_id // 0) == 0 and (.runner_name // "") == "" and ((.steps // []) | length) == 0)' \
    <<<"$JOBS" >/dev/null || fail "$name is not a single job that was cancelled before it got a runner"
  # In every attempt: a test that ran and failed before a rerun is never excused.
  gh api --paginate "repos/$GITHUB_REPOSITORY/actions/runs/$TESTED_RUN/jobs?per_page=100&filter=all" \
    --jq '.jobs[]' | jq -s -e --arg name "$name" '[.[] | select(.name == $name)] | length >= 1 and
    all(.conclusion == "cancelled" and (.runner_id // 0) == 0 and (.runner_name // "") == "" and ((.steps // []) | length) == 0)' \
    >/dev/null || fail "$name ran or did not end cancelled in an earlier attempt"
  echo "::notice::$name never got a runner; tested by hand: $BY_HAND"
done
NAMES=$(printf '%s\n' ${EXCUSED[@]+"${EXCUSED[@]}"} | jq -R . | jq -s .)
jq -e --argjson names "$NAMES" 'all(.conclusion == "success" or (.name as $name | $names | index($name) != null))' <<<"$JOBS" >/dev/null ||
  fail "not every build and test of the run passed"
# The tag still names the revision that run built, and it is on main.
TAG=$(jq -r .head_branch <<<"$RUN")
REVISION=$(jq -r .head_sha <<<"$RUN")
[ "$(gh api "repos/$GITHUB_REPOSITORY/commits/refs/tags/$TAG" --jq .sha)" = "$REVISION" ] ||
  fail "$TAG no longer names $REVISION"
STATUS=$(gh api "repos/$GITHUB_REPOSITORY/compare/$REVISION...main" --jq .status)
[ "$STATUS" = ahead ] || [ "$STATUS" = identical ] || fail "$REVISION is not on main"
{
  echo "tag=$TAG"
  echo "version=${TAG#extension-}"
  echo "revision=$REVISION"
} >>"$GITHUB_OUTPUT"
