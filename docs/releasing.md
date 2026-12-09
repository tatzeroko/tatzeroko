# Releasing

Nothing is published by merging a pull request into `main`, except the npm packages when the Changesets version pull
request is merged (step 3).

## Workflows

| Workflow | Runs | Does |
|---|---|---|
| `ci.yml` | every pull request, every commit on `main` | lint, build, typecheck, unit tests, packed npm packages, also installed and run on the oldest and newest Node of the major version their `engines` allows; accuracy on pinned public projects (`scripts/accuracy.mjs`); the VSIX built by `scripts/package-vsix.mjs`, installed into a throwaway VS Code and tested (`default` suite, Linux), also on the oldest VS Code its `engines` allows (not a required check); beside Salesforce's extensions and TypeScript 7 at pinned versions (`salesforce-native`, Linux, not a required check) |
| `verify.yml` | by hand | unit tests and packed npm packages on Linux x64 and arm64, macOS and Windows; the VSIX on macOS and Windows; beside Salesforce's extensions (`coexistence`); with TypeScript 7 (`native`); with both (`salesforce-native`) on Linux, macOS and Windows at pinned versions, and on Linux at their current releases |
| `release.yml` | every commit on `main` | Changesets: opens or updates the version pull request while changesets are pending; once it is merged, publishes `@tatzeroko/language-server` and `@tatzeroko/typescript-plugin` to npm |
| `release.extensions.yml` | a tag `extension-X.Y.Z` on `main`; by hand for a dry run | builds the VSIX once, tests that file on Linux, macOS and Windows, publishes the same file (checked by SHA-256) to the Marketplace and attaches it to the GitHub release |

## Steps

1. Run **Verify** on `main` (Actions → Verify → Run workflow). A failure in `coexistence`, `native` or the
   `salesforce-native` run with current releases may come from a new release of Salesforce's extensions or of
   TypeScript 7; look before releasing. When the current releases pass, consider moving the pins in
   `packages/tatzeroko-vscode/scripts/vscode-test.mjs` up to them.
2. Compare core's answers with the previous release (`pnpm baseline:compare --base
   @tatzeroko/language-server@<previous version>`, see
   [comparing builds](benchmarking.md)), and account for every difference in the changelog. Optionally, test a
   release candidate by hand: [manual testing](manual-testing.md).
3. Review and merge the Changesets pull request "chore(release): version packages". This publishes the npm packages
   and tags them (`@tatzeroko/language-server@X.Y.Z`, …). The release bot opens it, so its CI does not start by
   itself: approve its `pull_request` run in the pull request's checks (a `workflow_dispatch` run does not count). The
   ruleset needs that run's `checks` and `vscode` to pass before it can be merged.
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

If the extension's tests pass but publishing fails, do not move the tag: run **Release extensions** by hand with
`tested-run` (the failed run's id) and `tested-sha256` (the SHA-256 in its log). It publishes that run's tested VSIX,
checked by SHA-256, without building or testing again.

The extension package is private to Changesets (`ignore` in `.changeset/config.json`): its version comes from the tag.
`@tatzeroko/core` is private and bundled into the language server, so it is never versioned or published.
