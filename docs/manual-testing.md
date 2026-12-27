# Manual testing of a release candidate

Every step runs VS Code with its own user-data and extensions folders under one
temporary folder, so your normal VS Code profile, settings and extensions are
never touched. Delete the folder when done. Nothing here connects to a
Salesforce org.

## 1. Get the VSIX

Use the VSIX from CI or a release workflow dry run, or build a local test
package from a clean checkout. The example uses CI's placeholder version.
For a downloaded artifact, use its actual filename and version below.

```sh
pnpm install --frozen-lockfile
pnpm -C packages/native build:rust
pnpm package:vsix --version 0.0.0 --out vsix/tatzeroko-vscode.vsix
(cd vsix && shasum -a 256 -c tatzeroko-vscode.vsix.sha256)   # Linux: sha256sum -c
```

`build:rust` needs the [Rust prerequisites](architecture.md#rust-builds). The regular CI
package is this universal one, which runs the WebAssembly engine. To test a platform package
instead, use the matching release dry-run artifact or add its target, for example
`--target darwin-arm64` on Apple Silicon.

`vsix/tatzeroko-vscode.vsix.json` records the revision and whether the tree
had uncommitted changes (`"dirty"`).

## 2. An isolated VS Code with a test workspace

```sh
VSIX="$PWD/vsix/tatzeroko-vscode.vsix"
T="$(mktemp -d)"
cp -R packages/tatzeroko-vscode/test-fixtures/apex-workspace "$T/ws"
code --user-data-dir "$T/user" --extensions-dir "$T/ext" --install-extension "$VSIX"
code --user-data-dir "$T/user" --extensions-dir "$T/ext" --list-extensions --show-versions
code --user-data-dir "$T/user" --extensions-dir "$T/ext" --new-window "$T/ws"
```

`--list-extensions` should show only `tatzeroko.tatzeroko-vscode@0.0.0`. Pass
the same two folder options to every later `code` call. On Windows use
PowerShell with `$T = New-Item -ItemType Directory (Join-Path $env:TEMP "tz-rc")`
and the same options.

## 3. Checks without Salesforce's extensions

| # | where | do | expect |
|---|---|---|---|
| 1 | Command palette | **Tatzeroko: Show Status** | `Server: ready`, `Projects: 4` (the root, `multi/base`, `multi/user`, `multi/other`), Apex file counts, "TypeScript with the Tatzeroko plugin" |
| 2 | `force-app/main/default/lwc/typedProbe/typedProbe.js` | wait a few seconds after opening | Only the control error on the last line (`doesNotExist`); no "Cannot find module" and no unused `@ts-expect-error` |
| 3 | same file | hover `rows` in the import | A function taking `{ size: number }` and returning a `Promise` of rows |
| 4 | same file | go to definition (F12) on `rows` in the import | `classes/TypedController.cls`, on `rows(` |
| 5 | `lwc/lateProbe/lateProbe.js`, opened first thing after a window reload | wait, do not edit | Errors on the imports clear by themselves once the status bar settles |
| 6 | `classes/ContactController.cls` | find all references (Shift+F12) on `search` | `contactViewer.js`, `nativeProbe.js`, `packages/feature-a/.../packageContactViewer.js` and `ContactCaller.cls` |
| 7 | `multi/user/src/classes/MpUse.cls` | F12 on `MpUtil` | `multi/base/.../MpUtil.cls` (a declared dependency, followed by default) |
| 8 | same file | F12 on `MpUserHelper` | `multi/user/.../MpUserHelper.cls` |
| 9 | `multi/other/src/classes/MpGuess.cls` | F12 on `MpUtil` | No answer: `multi/other` does not declare `mp-base` (setting `tatzeroko.experimental.crossProjectApex` and reloading makes it answer) |
| 10 | `multi/base/src/classes/MpUtil.cls` | find all references (Shift+F12) on `MpUtil` | `multi/user/.../MpUse.cls` only: `multi/user` declares `mp-base`, `multi/other` does not |
| 14 | `classes/CoverageProbe.cls` | cursor after `CoverageProbe.twice(counter, `; Ctrl+Shift+Space | Two overloads; `Integer twice(Integer value, Integer times)` shown, `Integer times` highlighted |
| 15 | same file | type `text.toUpperCase(` on a new line | No signature help: platform methods are not described |
| 16 | Settings | `tatzeroko.apex.signatureHelp` to `off`, then check 14 again; set it back | No signature help while off; back without a reload |
| 18 | `classes/CoverageProbe.cls` | in the query, Ctrl+Space after `FROM ` | `Probe__c` among the objects |
| 19 | same query | Ctrl+Space after `WHERE ` | `Score__c` (`Number`) |
| 20 | same file | on a new line type `Probe__c p = new Probe__c(` then Ctrl+Space | `Score__c`; after `Score__c = ` nothing from Tatzeroko |
| 21 | same query | after `> ` type `:` then Ctrl+Space | Variables in scope (`counter`, `text`) |
| 22 | `classes/CoverageProbe.cls`, Salesforce's Apex extension absent or `tatzeroko.apex.completion` = `always` | type `CoverageProbe.` | `run`, `twice` (one item, "+1 overload"); after `text.` nothing from Tatzeroko |
| 23 | `multi/user/src/classes/MpProbe.cls` (nested project), with Salesforce's extension | type `MpUserHelper.` | `go`, once |
| 24 | `classes/NavigationProbe.cls` | Explorer's **Outline**, and the breadcrumbs | `NavigationProbe` with `Shape`, `Base`, `Square` and the methods nested; `measure (Shape)`, `helper (Integer)`; sticky scroll shows the class and method lines |
| 25 | same file | on a new line before `public static Integer start()` type `void typed(Integer a, String` | `typed (Integer…` in the outline; `start ()` and the other members stay. Delete it again |
| 26 | Settings | `tatzeroko.apex.documentSymbols` to `off`, then `auto` | No outline while off; back without a reload |
| 31 | Any file | **Go to Symbol in Workspace** (Ctrl+T, Cmd+T on macOS), type `sides` | `sides` twice, in `NavigationProbe.Base` and `NavigationProbe.Square`; choosing one selects the name in `NavigationProbe.cls` |
| 32 | same | type `Mp` | `MpUtil`, `MpGuess`, `MpUse`, `MpUserHelper` and `MpProbe`: every project, also `multi/other`, which declares no dependency |
| 33 | `classes/NavigationProbe.cls` | add `public class TypedProbe {}` at the end, unsaved; then **Go to Symbol in Workspace** with `TypedProbe`, and choose it. Undo the edit | Listed, and choosing it selects the name in the edited text |
| 35 | `classes/NavigationProbe.cls` | right-click `Square` in `class Square extends`, **Show Type Hierarchy**; switch between supertypes and subtypes in the view | `Square` with detail `NavigationProbe`; supertypes `Base` and `Shape`; no subtypes. Choosing a row selects its name |
| 36 | same file | **Show Type Hierarchy** on `Shape` in `measure(Shape shape)`, subtypes | `Square`; expanding it lists nothing below |
| 37 | same file | **Go to Implementations** (Ctrl+F12, Cmd+F12 on macOS) on `Shape` in `interface Shape` | `Square`, its name selected |
| 39 | same file | **Go to Implementations** on `area` in `interface Shape`, then on `sides` in `class Base`; then on `start` | `area`: `Square`'s `area`, its name selected; `sides`: `Base`'s own `sides` and `Square`'s override; `start` (static): nothing |
| 41 | `classes/NavigationProbe.cls` | right-click `measure` in `public static Integer measure(Shape shape)`, **Show Call Hierarchy**, then **Show Outgoing Calls** in the view | `measure` with detail `NavigationProbe · (Shape)`. Outgoing: `helper`, `area` of `Shape`, and `area` of `Square` with detail `possible: via NavigationProbe.Shape.area · NavigationProbe.Square`. Choosing a row selects the callee's name. |
| 43 | same file | in the view of check 41, **Show Incoming Calls**; then the same on `area` in `public Integer area()` of `Square` | `measure`: `start` with detail `NavigationProbe`, its call on line 28. `area`: `measure` with detail `possible: via NavigationProbe.Shape.area · NavigationProbe`, its call on line 22 |
| 45 | new `classes/BrokenCaller.cls` | save `public class BrokenCaller { public static Integer go() { return NavigationProbe.start(); } public void bad() { if (x { } } }`, then **Show Incoming Calls** on `start` in `NavigationProbe.cls`; delete the file after | One entry, `Callers may be missing`, with detail `1 call in types with syntax errors`; it has nothing to expand |
| 40 | The workspace folder in a terminal | `git status` or `ls -a` before and after | No new files (`.sfdx`, `node_modules`, `*.d.ts`) |

## 4. Beside Salesforce's extensions (optional)

Installs Salesforce's extensions from the Marketplace into the same isolated
folder. Their Apex server needs Java 11 or later. No org is needed or used.

```sh
code --user-data-dir "$T/user" --extensions-dir "$T/ext" \
  --install-extension salesforce.salesforcedx-vscode-core \
  --install-extension salesforce.salesforcedx-vscode-apex \
  --install-extension salesforce.salesforcedx-vscode-lwc
```

Reload the window, wait for the Apex server to finish indexing, then repeat
checks 4, 7 and 8 and:

| # | where | do | expect |
|---|---|---|---|
| 11 | `force-app/.../classes/ContactCaller.cls` | F12 on `search` (once Salesforce's server answers, which can take minutes) | One location, not two (Salesforce's server answers; Tatzeroko stays out) |
| 12 | `multi/user/.../MpUse.cls` | F12 on `MpUserHelper` | Exactly one location: `MpUserHelper.cls` (Salesforce's server does not read nested projects; Tatzeroko answers) |
| 13 | same file | Ctrl+Space after `MpUtil.`; hover on `MpUtil` | No Apex completion and no type hover: known limitation in nested projects |
| 17 | `classes/CoverageProbe.cls` | check 14 again | The same two overloads, each once: Salesforce's server gives no signature help |
| 27 | `classes/NavigationProbe.cls` | check 24 (Salesforce's `salesforcedx-vscode-apex.advanced.capabilities.documentSymbols` is `disabled` by default) | One outline, Tatzeroko's; **Tatzeroko: Show Status** shows `Apex document symbols: auto; Salesforce's outline setting disabled` |
| 28 | Settings | set Salesforce's `advanced.capabilities.documentSymbols` to `enabled`; choose **Restart Only** in Salesforce's prompt ("Clean Apex DB and Restart? Or Restart Only?") | No outline until Salesforce's server has restarted, then one outline, Salesforce's (methods named `measure(NavigationProbe.Shape) : Integer`) |
| 29 | Settings | set `tatzeroko.apex.documentSymbols` to `always`, then back to `auto` | Two outlines, one labelled Tatzeroko, while `always`; one after |
| 30 | Settings | set Salesforce's setting back to `disabled`, and dismiss its restart prompt | Two outlines (Salesforce's stays until its server restarts); **SFDX: Restart Apex Language Server** leaves one, Tatzeroko's |
| 46 | Extensions | install Salesforce's `apex-language-server-extension` too (the Extension Pack does), then check 27 | One outline, Salesforce's (`start() : Integer`); **Tatzeroko: Show Status** shows `language server present` |
| 34 | Any file | check 31 again | The same two symbols, each once: Salesforce's server gives no workspace symbols |
| 38 | `classes/NavigationProbe.cls` | checks 35, 37 and 39 again | The same answers, once each: Salesforce's server gives no type hierarchy and no implementations |
| 42 | `classes/NavigationProbe.cls` | check 41 again | The same three calls, each once: Salesforce's server gives no call hierarchy |
| 44 | `classes/NavigationProbe.cls` | check 43 again | The same callers, each once: Salesforce's server gives no call hierarchy |

## 5. TypeScript 7 native preview (optional, experimental)

```sh
code --user-data-dir "$T/user" --extensions-dir "$T/ext" --install-extension TypeScriptTeam.native-preview
```

Set `"js/ts.experimental.useTsgo": true` in the workspace settings
(`$T/ws/.vscode/settings.json`), reload, and open
`lwc/contactViewer/nativeProbe.js`:

- "Cannot find module" only on the deliberate `ContactController.doesNotExist`
  import;
- hover on `search` shows the Apex signature, on `greeting` the label's text;
- F12 on `search` leads to `ContactController.cls`, once;
- typing `import x from "@salesforce/apex/Con` offers module names;
- with `lwc/diskProbe/diskProbe.js` open and `diskHelper.js` closed, change the
  helper from a terminal, outside VS Code (first save a copy of it):
  `echo 'export const load = async (o) => [];' > diskHelper.js` makes
  "Property 'gone' does not exist" go; deleting it makes "Cannot find module
  './diskHelper'" appear; restoring the copy brings the first error back.

Remove the extension or the setting and reload: everything still works through
the plugin.

## 6. Your own projects

Open a copy of a public project (for example
[NPSP](https://github.com/SalesforceFoundation/NPSP) or
[lwc-recipes](https://github.com/trailheadapps/lwc-recipes)) in the same
isolated VS Code. Use only public or synthetic code in reports.

## Clean up

```sh
rm -rf "$T"
```

## Reporting

For each failure: the check number, OS, VS Code version (`code --version`),
the VSIX's SHA-256, and the **Tatzeroko** output channel (View → Output).
