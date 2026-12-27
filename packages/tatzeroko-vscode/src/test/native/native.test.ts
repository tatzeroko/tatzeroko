import * as assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { hoverText, poll } from "../support";
import { assertTypedProbe, typedProbePath } from "../typed-probe";

const file = path.join(
	vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "",
	"force-app/main/default/lwc/contactViewer/nativeProbe.js",
);

/** Longest wait for VS Code to report a change on disk. */
const REPORT_MS = 5000;
/** Times a change is made before VS Code is taken to never report it. */
const CHANGE_ATTEMPTS = 3;
/** Longest wait for diagnostics to follow a change; each took at most 3.5 s. */
const STEP_MS = 20000;
/** A type that fell back to `any`. */
const ANY_PATTERN = /\bany\b/;

suite("TypeScript 7", () => {
	let document: vscode.TextDocument;

	suiteSetup(async () => {
		const native = vscode.extensions.getExtension(
			"TypeScriptTeam.native-preview",
		);
		assert.ok(native, "TypeScript 7 extension is not installed");
		// None with TZ_EXTENSIONS=latest: that run takes what is current.
		const pins: string[] = JSON.parse(process.env.TZ_EXTENSION_PINS ?? "[]");
		for (const pin of pins) {
			assert.strictEqual(
				`${native.id}@${native.packageJSON.version}`.toLowerCase(),
				pin.toLowerCase(),
			);
		}
		document = await vscode.workspace.openTextDocument(file);
		await vscode.window.showTextDocument(document);
		await vscode.extensions
			.getExtension("tatzeroko.tatzeroko-vscode")
			?.activate();
		const api = (await native.activate()) as Record<string, unknown>;
		console.log(
			`native ${native.packageJSON.version} api: ${Object.keys(api ?? {})}`,
		);
	});

	test("hides only the import errors of modules that exist", async () => {
		const unresolved = () =>
			vscode.languages
				.getDiagnostics(document.uri)
				.filter((d) => /Cannot find module/.test(d.message))
				.map((d) => document.getText(d.range));
		// The missing one is the control: it proves diagnostics are running.
		const found = await poll(
			() => unresolved(),
			(list) => list.length === 1 && list[0].includes("doesNotExist"),
		);
		assert.deepStrictEqual(found, [
			'"@salesforce/apex/ContactController.doesNotExist"',
		]);
	});

	test("shows the Apex signature on hover", async () => {
		const position = document.positionAt(
			document.getText().indexOf("search({"),
		);
		const text = await poll(
			async () =>
				hoverText(
					await vscode.commands.executeCommand<vscode.Hover[]>(
						"vscode.executeHoverProvider",
						document.uri,
						position,
					),
				),
			(value) => value.includes("query?: string"),
		);
		assert.match(text, /search\(params: \{ query\?: string \| null \}\)/);
	});

	test("shows a label's type and text on hover", async () => {
		const position = document.positionAt(
			document.getText().indexOf("greeting.toUpperCase"),
		);
		const text = await poll(
			async () =>
				hoverText(
					await vscode.commands.executeCommand<vscode.Hover[]>(
						"vscode.executeHoverProvider",
						document.uri,
						position,
					),
				),
			(value) => value.includes("Hello from the fixture"),
		);
		assert.match(text, /const greeting: string/);
		assert.match(text, /Hello from the fixture/);
	});

	test("goes to the Apex method, with one answer", async () => {
		const position = document.positionAt(
			document.getText().indexOf("search({"),
		);
		const targets = await poll(
			async () =>
				(
					await vscode.commands.executeCommand<
						Array<vscode.Location | vscode.LocationLink>
					>("vscode.executeDefinitionProvider", document.uri, position)
				).map((l) =>
					path.basename("targetUri" in l ? l.targetUri.fsPath : l.uri.fsPath),
				),
			(list) => list.includes("ContactController.cls"),
		);
		assert.deepStrictEqual(targets, ["ContactController.cls"]);
	});

	test("has exact types, none of them silently any", async () => {
		await assertTypedProbe();
	});

	// TypeScript 7 alone also calls `list`, `name` and `all`, typed only by
	// Apex, implicitly any.
	test("keeps only the implicit any errors that the types leave", async () => {
		const probe = await vscode.workspace.openTextDocument(
			path.join(path.dirname(typedProbePath()), "implicitAny.js"),
		);
		await vscode.window.showTextDocument(probe);
		const expected = [
			"Binding element 'unbound' implicitly has an 'any' type.",
			"Parameter 'nothing' implicitly has an 'any[]' type.",
			"Parameter 'value' implicitly has an 'any' type.",
			"Rest parameter 'others' implicitly has an 'any[]' type.",
		];
		const found = await poll(
			() =>
				vscode.languages
					.getDiagnostics(probe.uri)
					.map((d) => d.message)
					.sort(),
			(list) => JSON.stringify(list) === JSON.stringify(expected),
			STEP_MS,
		);
		assert.deepStrictEqual(found, expected);
	});

	test("knows the type and declaration of a member", async () => {
		const probe = await vscode.workspace.openTextDocument(typedProbePath());
		const at = probe.positionAt(probe.getText().indexOf("].name;") + 3);
		const hover = await poll(
			async () =>
				hoverText(
					await vscode.commands.executeCommand<vscode.Hover[]>(
						"vscode.executeHoverProvider",
						probe.uri,
						at,
					),
				),
			(value) => value.includes("string"),
		);
		assert.match(hover, /name: string/);
		const targets = (
			await vscode.commands.executeCommand<
				Array<vscode.Location | vscode.LocationLink>
			>("vscode.executeDefinitionProvider", probe.uri, at)
		).map((l) => {
			const [uri, range] =
				"targetUri" in l ? [l.targetUri, l.targetRange] : [l.uri, l.range];
			return `${path.basename(uri.fsPath)}:${range.start.line + 1}`;
		});
		assert.deepStrictEqual(targets, ["TypedController.cls:4"]);
	});

	// Another tool, such as git or an agent, changes, deletes and creates the
	// probe's helper while it is closed. Only Tatzeroko's types make `gone` an
	// error, so the editor shows it only while the overlay sees the helper as
	// it is on disk.
	//
	// TypeScript 7 asks for diagnostics when it sees a reason to. Extension
	// 1.0.2 on Linux sometimes did not ask after the helper was deleted or
	// created again (#123), and users may still have it, so re-creation is
	// checked by asking: a definition only Tatzeroko gives, and a hover showing
	// contents only the re-created helper has. A deleted helper leaves nothing
	// to ask that only Tatzeroko answers, so the change and deletion steps
	// check diagnostics.
	test("follows a module changed, deleted and created outside the editor", async () => {
		const probe = await vscode.workspace.openTextDocument(
			path.join(path.dirname(path.dirname(file)), "diskProbe/diskProbe.js"),
		);
		await vscode.window.showTextDocument(probe);
		const helper = path.join(path.dirname(probe.fileName), "diskHelper.js");
		const typedHelper = fs.readFileSync(helper, "utf8");
		const untypedHelper =
			'export const load = async (/** @type {unknown} */ _options) => [{ name: "", gone: 1 }];\n';
		// Typed as before, with a parameter no earlier version had.
		const recreatedHelper = `${typedHelper.replace(
			"export const load = rows;",
			"export const load = (/** @type {{ size: number }} */ options, /** @type {string | undefined} */ recreatedOnDisk) =>\n\trows(options);",
		)}`;
		assert.notStrictEqual(recreatedHelper, typedHelper);
		const nameAt = probe.positionAt(probe.getText().indexOf("].name;") + 3);
		const loadAt = probe.positionAt(probe.getText().indexOf("await load(") + 7);
		const definitionsAt = async (position: vscode.Position) =>
			(
				await vscode.commands.executeCommand<
					Array<vscode.Location | vscode.LocationLink>
				>("vscode.executeDefinitionProvider", probe.uri, position)
			).map((l) => {
				const [uri, range] =
					"targetUri" in l ? [l.targetUri, l.targetRange] : [l.uri, l.range];
				return `${path.basename(uri.fsPath)}:${range.start.line + 1}`;
			});

		let reportedEvents = 0;
		const watcher = vscode.workspace.createFileSystemWatcher(
			"**/diskProbe/diskHelper.js",
		);
		const count = () => {
			reportedEvents++;
		};
		watcher.onDidCreate(count);
		watcher.onDidChange(count);
		watcher.onDidDelete(count);

		/**
		 * Makes a change on disk until VS Code reports it. On macOS its watcher
		 * sometimes reports nothing at all, to any extension: here about one
		 * change in ten. A change it never reports cannot show anything of
		 * Tatzeroko's, so it is made again, as by a tool writing again.
		 */
		const changeOnDisk = async (step: string, change: () => void) => {
			for (let attempt = 1; attempt <= CHANGE_ATTEMPTS; attempt++) {
				const eventsBefore = reportedEvents;
				change();
				if (
					await poll(() => reportedEvents > eventsBefore, Boolean, REPORT_MS)
				) {
					return;
				}
				console.log(`${step}: VS Code reported nothing, attempt ${attempt}`);
			}
			assert.fail(
				`${step}: VS Code reported nothing in ${CHANGE_ATTEMPTS} attempts`,
			);
		};
		const messages = () =>
			vscode.languages
				.getDiagnostics(probe.uri)
				.map((d) => d.message.replace(/ on type .*/s, ""));
		const settle = async (expected: string[], step: string) => {
			const started = Date.now();
			const found = await poll(
				messages,
				(list) => JSON.stringify(list) === JSON.stringify(expected),
				STEP_MS,
			);
			console.log(`${step}: ${Date.now() - started} ms`);
			assert.deepStrictEqual(found, expected, step);
		};
		const typed = ["Property 'gone' does not exist"];
		const missing = [
			"Cannot find module './diskHelper' or its corresponding type declarations.",
		];

		try {
			await settle(typed, "typed helper");

			await changeOnDisk("change", () =>
				fs.writeFileSync(helper, untypedHelper),
			);
			await settle([], "helper changed");

			await changeOnDisk("deletion", () => {
				if (!fs.existsSync(helper)) {
					fs.writeFileSync(helper, untypedHelper);
				}
				fs.rmSync(helper);
			});
			await settle(missing, "helper deleted");

			await changeOnDisk("creation", () =>
				fs.writeFileSync(helper, recreatedHelper),
			);
			// Each poll asks afresh; it waits only for the reported change to
			// reach the server, and anything else at the end fails.
			const answers = async () => ({
				definitions: await definitionsAt(nameAt),
				hover: hoverText(
					await vscode.commands.executeCommand<vscode.Hover[]>(
						"vscode.executeHoverProvider",
						probe.uri,
						loadAt,
					),
				),
			});
			const started = Date.now();
			const created = await poll(
				answers,
				({ definitions, hover }) =>
					definitions.join() === "TypedController.cls:4" &&
					hover.includes("recreatedOnDisk") &&
					!ANY_PATTERN.test(hover),
				STEP_MS,
			);
			console.log(`helper created: ${Date.now() - started} ms`);
			assert.deepStrictEqual(created.definitions, ["TypedController.cls:4"]);
			console.log(
				`helper created hover: ${created.hover.replace(/\s+/g, " ")}`,
			);
			assert.match(created.hover, /recreatedOnDisk/);
			// TypeScript 7's own hover types the Apex import as any: one without
			// any came from Tatzeroko's session.
			assert.doesNotMatch(created.hover, ANY_PATTERN);
		} finally {
			watcher.dispose();
			fs.writeFileSync(helper, typedHelper);
			await vscode.commands.executeCommand(
				"workbench.action.closeActiveEditor",
			);
		}
	});

	// Last: it edits the probe, and reverts it.
	test("completes module names in imports", async () => {
		const editor = await vscode.window.showTextDocument(document);
		const line = document.lineCount;
		await editor.edit((edit) =>
			edit.insert(
				new vscode.Position(line, 0),
				'\nimport x from "@salesforce/apex/ContactController.se";\n',
			),
		);
		const typed = "ContactController.se";
		const at = document.positionAt(
			document.getText().lastIndexOf(typed) + typed.length,
		);
		try {
			const labels = await poll(
				async () =>
					(
						await vscode.commands.executeCommand<vscode.CompletionList>(
							"vscode.executeCompletionItemProvider",
							document.uri,
							at,
						)
					).items.map((item) =>
						typeof item.label === "string" ? item.label : item.label.label,
					),
				(list) => list.includes("@salesforce/apex/ContactController.search"),
			);
			assert.ok(labels.includes("@salesforce/apex/ContactController.search"));
		} finally {
			await vscode.commands.executeCommand("workbench.action.files.revert");
		}
	});

	// Last: switching TypeScript 7 restarts it. The reload prompt cannot be
	// read from here; Show Status follows the same reading of the setting.
	test("reports the mode in use after a switch, by either setting name", async function () {
		this.timeout(3 * STEP_MS);
		const current = vscode.workspace.getConfiguration("js/ts");
		const deprecated = vscode.workspace.getConfiguration("typescript");
		const global = vscode.ConfigurationTarget.Global;
		const mode = async () =>
			await vscode.commands.executeCommand<string>("tatzeroko.showStatus");
		try {
			// Without the current name, the deprecated one decides: still on.
			await current.update("experimental.useTsgo", undefined, global);
			const byDeprecatedName = await mode();
			assert.doesNotMatch(byDeprecatedName, /switched/);

			await deprecated.update("experimental.useTsgo", false, global);
			const afterSwitch = await poll(mode, (text) => /switched off/.test(text));
			assert.match(
				afterSwitch,
				/TypeScript 7, with types and answers corrected by Tatzeroko \(TypeScript 7 was switched off since: reload the window to follow it\)/,
			);
		} finally {
			await deprecated.update("experimental.useTsgo", true, global);
			await current.update("experimental.useTsgo", true, global);
		}
		const afterReturn = await poll(mode, (text) => !/switched/.test(text));
		assert.doesNotMatch(afterReturn, /switched/);
		assert.match(afterReturn, /TypeScript 7, with types and answers corrected/);
	});
});
