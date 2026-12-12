import * as assert from "node:assert";
import * as path from "node:path";
import * as vscode from "vscode";
import { hoverText, poll } from "../support";
import { assertTypedProbe } from "../typed-probe";

// Tatzeroko beside Salesforce's extensions and the TypeScript 7 preview, as
// users run it. Each test names who owns the answer it checks:
// - Salesforce's LWC server: template expressions and handlers, which lead
//   into the component's own script. Tatzeroko gives none of these.
// - Tatzeroko: component tags in templates, beside Salesforce's own answers,
//   and in scripts, through TypeScript 7's middleware, Apex imports, their
//   types and diagnostics.
// - Both: an attribute that sets an `@api` member, which both answer with the
//   member's declaration, so VS Code shows one place.
//
// Nothing is activated by the tests: VS Code activates each extension on its
// own events, as for a user, and readiness is waited for, within bounds.

const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";
const lwc = (file: string) =>
	path.join(root, "force-app/main/default/lwc", file);

const TATZEROKO = "tatzeroko.tatzeroko-vscode";
const SALESFORCE_LWC = "salesforce.salesforcedx-vscode-lwc";
const NATIVE_PREVIEW = "TypeScriptTeam.native-preview";
/** How long an extension or a language server may take to start. */
const STARTUP_MS = 90_000;

type Answer = vscode.Location | vscode.LocationLink;

/**
 * File and 1-based line of each place VS Code shows. `ReferencesModel` in
 * `src/vs/editor/contrib/gotoSymbol/browser/referencesModel.ts` groups and
 * merges by URI and `LocationLink.range`, the target range; a `Location` is
 * such a link with the same range and selection. The selection range only
 * decides what is selected after the jump, so it must not be the merge key.
 */
const places = (answers: ReadonlyArray<Answer>) => {
	const shown = new Map<string, string>();
	for (const answer of answers) {
		const [uri, range, selection] =
			"targetUri" in answer
				? [
						answer.targetUri,
						answer.targetRange,
						answer.targetSelectionRange ?? answer.targetRange,
					]
				: [answer.uri, answer.range, answer.range];
		shown.set(
			`${uri.toString()}#${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}`,
			`${path.basename(uri.fsPath)}:${selection.start.line + 1}`,
		);
	}
	return [...shown.values()];
};

const definitionsAt = async (document: vscode.TextDocument, marker: string) => {
	const offset = document.getText().indexOf(marker);
	assert.ok(offset >= 0, `${marker} is not in ${document.fileName}`);
	return places(
		(await vscode.commands.executeCommand<Answer[]>(
			"vscode.executeDefinitionProvider",
			document.uri,
			document.positionAt(offset + 1),
		)) ?? [],
	);
};

const isActive = (id: string) =>
	vscode.extensions.getExtension(id)?.isActive === true;

suite("with Salesforce's extensions and TypeScript 7", () => {
	let template: vscode.TextDocument;
	let status = "";

	suiteSetup(async function () {
		this.timeout(4 * STARTUP_MS);
		// A template first, as a user opens one: no script activates
		// TypeScript 7 before Tatzeroko does.
		template = await vscode.workspace.openTextDocument(
			lwc("contactList/contactList.html"),
		);
		await vscode.window.showTextDocument(template);

		for (const id of [TATZEROKO, SALESFORCE_LWC, NATIVE_PREVIEW]) {
			const started = Date.now();
			const active = await poll(() => isActive(id), Boolean, STARTUP_MS);
			console.log(`${id}: active=${active} after ${Date.now() - started} ms`);
			assert.ok(active, `${id} did not activate in ${STARTUP_MS} ms`);
		}

		status = await poll(
			async () =>
				await vscode.commands.executeCommand<string>("tatzeroko.showStatus"),
			(text) => /Server: ready/.test(text),
			STARTUP_MS,
		);
		console.log(status);
		assert.match(status, /Server: ready/, `not ready in ${STARTUP_MS} ms`);
	});

	test("runs the pinned versions of the other extensions", () => {
		const pins: string[] = JSON.parse(process.env.TZ_EXTENSION_PINS ?? "[]");
		const installed = vscode.extensions.all
			.filter(({ id }) => /^(salesforce|typescriptteam)\./i.test(id))
			.map(({ id, packageJSON }) => `${id}@${packageJSON.version}`);
		console.log(`installed: ${installed.join(", ")}`);
		for (const pin of pins) {
			assert.ok(
				installed.some((entry) => entry.toLowerCase() === pin.toLowerCase()),
				`${pin} is not what was installed: ${installed.join(", ")}`,
			);
		}
	});

	test("Tatzeroko: runs in TypeScript 7 mode with its API", () => {
		assert.match(status, /Server: ready/);
		assert.match(
			status,
			/TypeScript 7, with types and answers corrected by Tatzeroko/,
		);
	});

	test("Salesforce: template expressions and handlers lead into the component's script", async function () {
		this.timeout(2 * STARTUP_MS);
		// Salesforce's LWC server gives no readiness signal: its first answer is.
		const title = await poll(
			() => definitionsAt(template, "title}"),
			(list) => list.length > 0,
			STARTUP_MS,
		);
		assert.ok(
			title.length > 0,
			`Salesforce's LWC server gave no definition in ${STARTUP_MS} ms`,
		);
		console.log(`{title}: ${title}`);
		for (const marker of [
			"title}",
			"hasSelection}",
			"selectedId}",
			"handleSelect}",
		]) {
			const found = await definitionsAt(template, marker);
			assert.ok(
				found.length > 0 &&
					found.every((place) => place.startsWith("contactList.js:")),
				`${marker}: ${found}`,
			);
		}
	});

	test("Tatzeroko: a component tag leads to the component, beside Salesforce's answer", async () => {
		const found = await poll(
			() => definitionsAt(template, "c-contact-card "),
			(list) =>
				list.includes("contactCard.js:1") &&
				list.includes("contactCard.html:1"),
		);
		console.log(`<c-contact-card>: ${found}`);
		// Tatzeroko's answer is the module, at its start; Salesforce's are the
		// template and the class. Neither hides the other.
		assert.ok(found.includes("contactCard.js:1"), `${found}`);
		assert.ok(found.includes("contactCard.html:1"), `${found}`);
	});

	test("Both: an attribute leads to the @api member it sets, shown once", async () => {
		// Both answer with the member's declaration as the target range, so VS
		// Code shows the place once; Tatzeroko's selection is still the name.
		const found = await poll(
			() => definitionsAt(template, "contact-id="),
			(list) => list.length === 1 && list[0] === "contactCard.js:4",
		);
		console.log(`contact-id: ${found}`);
		assert.deepStrictEqual(found, ["contactCard.js:4"]);
	});

	suite("in a script", () => {
		let script: vscode.TextDocument;

		suiteSetup(async () => {
			script = await vscode.workspace.openTextDocument(
				lwc("contactViewer/nativeProbe.js"),
			);
			await vscode.window.showTextDocument(script);
		});

		test("Tatzeroko: hides only the import errors of modules that exist", async () => {
			const unresolved = () =>
				vscode.languages
					.getDiagnostics(script.uri)
					.filter(({ message }) => /Cannot find module/.test(message))
					.map(({ range }) => script.getText(range));
			const found = await poll(
				unresolved,
				(list) => list.length === 1 && list[0].includes("doesNotExist"),
				STARTUP_MS,
			);
			assert.deepStrictEqual(found, [
				'"@salesforce/apex/ContactController.doesNotExist"',
			]);
		});

		test("Tatzeroko: an Apex import leads to its method, once", async () => {
			const found = await poll(
				() => definitionsAt(script, "search({"),
				(list) =>
					list.some((place) => place.startsWith("ContactController.cls")),
			);
			assert.deepStrictEqual(found, ["ContactController.cls:8"]);
		});

		test("Tatzeroko: an Apex import shows its signature on hover", async () => {
			const position = script.positionAt(script.getText().indexOf("search({"));
			const text = await poll(
				async () =>
					hoverText(
						await vscode.commands.executeCommand<vscode.Hover[]>(
							"vscode.executeHoverProvider",
							script.uri,
							position,
						),
					),
				(value) => value.includes("query?: string"),
			);
			assert.match(text, /search\(params: \{ query\?: string \| null \}\)/);
		});

		test("Tatzeroko: generated types are exact, none of them silently any", async () => {
			await assertTypedProbe();
		});
	});
});
