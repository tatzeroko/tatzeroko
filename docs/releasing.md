# Releasing

Nothing is published without a maintainer's explicit action: the npm packages wait for an approval of the `npm`
environment (step 3), and the extension for a tag (step 4).

## Workflows

| Workflow | Runs | Does |
|---|---|---|
| `ci.yml` | every pull request, every commit on `main` | lint, build, typecheck, unit tests, packed npm packages, also installed and run on the oldest and newest Node of the major version their `engines` allows; accuracy on pinned public projects (`scripts/accuracy.mjs`); the VSIX built by `scripts/package-vsix.mjs`, installed into a throwaway VS Code and tested (`default` suite, Linux), also on the oldest VS Code its `engines` allows (not a required check); beside Salesforce's extensions and TypeScript 7 at pinned versions (`salesforce-native`, Linux, not a required check) |
| `vsix-targets.yml` | by hand; `release.extensions.yml` calls it. It does not run on pull requests | builds each Node-API addon on its own platform (glibc ones in a manylinux_2_28 container, checked to need glibc 2.28 at most; musl ones in Alpine), packages every per-platform VSIX and the universal one, installs each desktop VSIX into a throwaway VS Code on a matching runner (`rust-native`), the universal one on Linux (`rust-fallback`: native falls back to its WebAssembly build; `rust-wasm`), and tests the binaries inside each VSIX under plain Node, Alpine's in Alpine. Publishes nothing |
| `verify.yml` | by hand | unit tests and packed npm packages on Linux x64 and arm64, macOS and Windows; the VSIX on macOS and Windows; beside Salesforce's extensions (`coexistence`); with TypeScript 7 (`native`) at its pinned version and at its current release; with both (`salesforce-native`) on Linux, macOS and Windows at pinned versions, and on Linux at their current releases |
| `release.yml` | every commit on `main`; after CI on every commit on `main`; by hand on `main` to retry | opens or updates the Changesets version pull request while changesets are pending. After CI has passed the jobs a release needs on the tip of `main` (`scripts/release-gate.mjs`), it packs the versions of `@tatzeroko/language-server` and `@tatzeroko/typescript-plugin` that npm does not have yet, tests those tarballs on Linux, macOS and Windows and on the oldest supported Node, and waits for approval of the `npm` environment. Once approved, it publishes the same files (checked by SHA-256) and creates each version's tag and GitHub release |
| `release.extensions.yml` | a tag `extension-X.Y.Z` on `main`; by hand for a dry run | builds a VSIX for each of eight platforms, with its Node-API addon, and a universal one, once (`vsix-targets.yml`); installs and tests each where it runs; publishes the same nine files, checked against the `SHA256SUMS` written when they were packaged, to the Marketplace (the platforms' first, then the universal one) and attaches them and their build records to the GitHub release |

## Steps

1. Run **Verify** on `main` (Actions → Verify → Run workflow). A failure in `coexistence`, or in the
   `native` or `salesforce-native` run with current releases (`latest` in the job's name), may come from a new release
   of Salesforce's extensions or of TypeScript 7; look before releasing. The pinned runs of `native` and
   `salesforce-native` install the same releases every time. When the current releases pass, consider moving the pins in
   `packages/tatzeroko-vscode/scripts/vscode-test.mjs` up to them.
2. Compare core's answers with the previous release (`pnpm baseline:compare --base
   @tatzeroko/language-server@<previous version>`, see
   [comparing builds](benchmarking.md)), and account for every difference in the changelog. Optionally, test a
   release candidate by hand: [manual testing](manual-testing.md).
3. Review and merge the Changesets pull request "chore(release): version packages". The release bot opens it, so its
   CI does not start by itself: approve its `pull_request` run in the pull request's checks (a `workflow_dispatch` run
   does not count). The ruleset needs that run's `checks` and `vscode` to pass before it can be merged. Merging
   publishes nothing. When CI has passed on the merged commit, **Release** tests the tarballs and then waits in its
   `publish` job: review the plan in its log and approve the `npm` deployment (Actions → the run → Review
   deployments). That publishes the npm packages, tags them (`@tatzeroko/language-server@X.Y.Z`, …) and creates their
   GitHub releases from the changelogs. To release later, reject it and run **Release** by hand on `main`; a commit
   that is no longer the tip of `main` is never released.
   If GitHub cannot provide a macOS runner, the maintainer may run `node scripts/smoke-packages.mjs --tarballs <dir>`
   on macOS, on the run's `npm-tarballs` after checking them against its `pack` log. They record the result with the
   release and run **Release** by hand with those SHA-256 lines as `macos-tested-sha256` and the tested run as
   `tarballs-from-run`. That run publishes the tested files instead of packing again, since packing does not
   give the same bytes twice. It does so only if the tested run's commit differs from the tip of `main` only in
   `.github` and `docs`, and its macOS entry passes only if the files match those lines.
4. Merge the extension's changelog entry for the version (see [the extension's changelog](#the-extensions-changelog)),
   then tag the extension release on `main`: `git tag extension-X.Y.Z && git push origin extension-X.Y.Z`. The
   extension carries the workspace's own server and plugin, so it does not wait for npm.

## The extension's changelog

Changesets writes the npm packages' changelogs, but not the extension's: `packages/tatzeroko-vscode/CHANGELOG.md` is
written by hand, and it is what the Marketplace shows on the extension's changelog tab. Every extension release needs
an entry, written before the tag, in the pull request that prepares the release:

- Its heading is `## X.Y.Z`, the version of the tag `extension-X.Y.Z` that will publish it, and it is the first
  version heading in the file. The VSIX is built from the tagged revision, so an entry merged after the tag is not in
  the published extension.
- It covers every change that reaches users since the previous extension release: the Changesets entries in the
  version pull request, and changes to the extension itself, which Changesets does not see. Read them from
  `git log extension-<previous>..main`, not from the language server's changelog alone.
- It sorts them as **Reliability** (crashes, hangs, leaks, errors that went unreported), **Fixed** (wrong or
  missing answers), **Performance** (the same answers, faster), **Changed** (behaviour users will notice that is not
  a fix), **Added**, and **Known limitations**, leaving out sections with nothing in them.
- A performance claim gives a measured figure and the public project it was measured on, and does not imply that
  every workspace gains as much.
- Known limitations name what users may meet in that version, with the issue that tracks each.

npm and the Marketplace are reached by trusted publishing (GitHub OIDC), with no stored tokens: each npm package
trusts `release.yml`, and the Marketplace publisher's trusted-publishing policy trusts `release.extensions.yml`.

The `npm` environment (Settings → Environments) requires a maintainer's approval and accepts deployments from `main`
only. `release.yml` refuses to release if the environment is missing or requires no reviewer, because a job that names
a missing environment creates it without protection. The extension's publishing is not behind an environment: its
timing is already the maintainer's, through the tag, and an environment would change the OIDC subject that the
Marketplace's trusted-publishing policy accepts.

If the extension's tests pass but publishing fails, do not move the tag: run **Release extensions** by hand with
`tested-run` (the failed run's id) and `tested-sha256` (the SHA-256 in its log). It publishes that run's tested VSIX,
checked by SHA-256, without building or testing again.

If GitHub never gives one install job a runner, do not move the tag either. Cancel the tag run once that job is the
only one left. Download the run's `vsix-targets` and check them against its `SHA256SUMS`. Run that job's steps from
`vsix-targets.yml` by hand on the platform, from a checkout of the tag, and record the result with the release. Then
run **Release extensions** by hand as above, adding `install-tested-by-hand` (`<target> <SHA-256 of that VSIX>`).
Only that job is excused, and only if it was cancelled without ever getting a runner. Every other job must have
passed, and the VSIX must be the one listed in `SHA256SUMS`.

The checks of such a run are `scripts/release-tested-run.sh` (the run itself: from `main`, a release tag run of this
workflow, every job passed but the excused one, the tag unmoved and on `main`) and `scripts/release-tested-files.sh`
(the nine files, their `SHA256SUMS` and build records); `scripts/release-publish-platforms.sh` refuses other than eight
platform VSIXs. `scripts/test/release-recovery.test.mjs` shows each one refusing its bad input, on synthetic answers and
files. Before dispatching, the first script can be run locally, since it only reads the API: set `GITHUB_REF` to
`refs/heads/main`, `GITHUB_REPOSITORY` to `tatzeroko/tatzeroko`, `GITHUB_OUTPUT` to an empty file and `TESTED_RUN`,
`TESTED_SHA256` and `BY_HAND` to the three inputs, and run `bash scripts/release-tested-run.sh` with `gh` signed in.
The second runs from the repository's root against a `vsix/` downloaded from the run.

### A partial publication

Each VSIX is a separate upload, so a version can reach the Marketplace with only some of its nine. After publishing,
`scripts/check-marketplace.mjs` reads the public gallery until it lists the version for every target and the universal
VSIX (a version without a target), or about ten minutes have passed. It is needed because `vsce publish
--skip-duplicate` treats any 409 answer as "already published" and succeeds, which would also hide a refused upload.
What a version's users get while it is partial is VS Code's choice of the newest compatible version; that has not been
tested.

When the check, or a publish step, fails:

1. Read the log for what was refused and why. Do not move or delete the tag, and do not run `vsce unpublish`: it removes
   the whole extension, every version, not one package.
2. If the cause was transient (a network or service error), run **Release extensions** with `tested-run` and
   `tested-sha256` as above. It uploads the same nine files; `--skip-duplicate` skips those already listed, and the
   check runs again.
3. If one package is wrong, it cannot be replaced under the same version: fix it and release the next patch version
   for every target.
4. If the Marketplace refuses the universal VSIX beside platform ones (see below), the eight platforms are released;
   only `linux-armhf` (and `web`, which the extension does not support) are without the version. Publish the next
   patch version without the universal VSIX, or with a WebAssembly-only VSIX targeted at `linux-armhf` instead, which
   `scripts/package-vsix.mjs` cannot yet build (`--target` requires that target's addon).

### Universal and platform VSIXs under one version

The Marketplace documentation (publishing-extension, platform-specific extensions) says that a package published
without a target is "used as a fallback for all platforms that have no platform-specific package", but not that one
version may carry both. The public gallery shows that it does for other publishers: on 2026-12-11,
`rust-lang.rust-analyzer` listed the same version for eight targets and without a target in 277 versions,
`redhat.java` in 643 and `sonarsource.sonarlint-vscode` in 98. In those versions the universal package was published
before, between and after the platform ones. This extension has not done it yet; the first release that does is the
real test, and the check above reports its outcome.

### The universal VSIX as the portable build: what is and is not verified

The universal VSIX carries no addon and the WebAssembly build. It is the preferred build for platforms without their
own; there is no dedicated `linux-armhf` VSIX (decision of 2026-12-16).

Verified:
- Installed into VS Code from the VSIX itself, on Linux in `vsix-targets.yml` and on macOS by hand: native requested
  falls back to WebAssembly and says why (`rust-fallback`), and WebAssembly chosen indexes, answers and keeps edited
  documents parsed (`rust-wasm`).
- WebAssembly gives the same answers as native on the pinned corpora (`core-baseline.mjs record`, with and without
  `TATZEROKO_BUILD=wasm`, then `compare`).

Not verified, so not claimed:
- Real `linux-armhf` hardware: 32-bit ARM Node and Electron, memory, WebAssembly speed there.
- Remote SSH, WSL and Dev Container extension hosts.
- The browser: the extension has no `browser` entry and does not run on the web.
- The Marketplace serving the universal VSIX beside platform ones under one version (above).

The extension package is `"private": true`, so npm refuses to publish it, and Changesets ignores it (`ignore` in
`.changeset/config.json`): its version comes from the tag.
`@tatzeroko/core` is private and bundled into the language server, so it is never versioned or published.
