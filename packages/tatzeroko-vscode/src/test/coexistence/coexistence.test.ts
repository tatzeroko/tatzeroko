import * as assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
	apexSymbolLines,
	completionLabels,
	MEASURE_CALLS,
	memberLabels,
	OVERLOADS,
	openNestedProbe,
	probeCallHierarchy,
	probeImplementations,
	probeOverloads,
	probeSoql,
	probeTypeHierarchy,
	SHAPE_IMPLEMENTATIONS,
	SQUARE_HIERARCHY,
	workspaceSymbols,
} from "../apex-features";
import { hoverText, poll } from "../support";

const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";
const open = async (file: string) => {
	const document = await vscode.workspace.openTextDocument(
		path.join(root, "force-app/main/default", file),
	);
	await vscode.window.showTextDocument(document);
	return document;
};

type Answer = vscode.Location | vscode.LocationLink;
const names = (answers: ReadonlyArray<Answer>) =>
	answers.map((l) => {
		const [uri, range] =
			"targetUri" in l ? [l.targetUri, l.targetRange] : [l.uri, l.range];
		return `${path.basename(uri.fsPath)}:${range.start.line + 1}`;
	});
/**
 * The places VS Code shows: it merges answers of several extensions that lead
 * to the same file and range, so each place must be listed once after that.
 */
const shown = (answers: ReadonlyArray<Answer>) => {
	const exact = new Map<string, Answer>();
	for (const l of answers) {
		const [uri, range] =
			"targetUri" in l ? [l.targetUri, l.targetRange] : [l.uri, l.range];
		exact.set(
			`${uri.toString()}#${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}`,
			l,
		);
	}
	return names([...exact.values()]);
};

suite("with the official Salesforce extensions", () => {
	suiteSetup(async () => {
		const ids = vscode.extensions.all
			.filter(({ id }) => /^salesforce\./i.test(id))
			.map((e) => e);
		assert.ok(
			ids.some(({ id }) => /salesforcedx-vscode-apex$/i.test(id)),
			"Salesforce extensions are not installed",
		);
		await vscode.extensions
			.getExtension("tatzeroko.tatzeroko-vscode")
			?.activate();
		await open("classes/ContactController.cls");
		for (const extension of ids) {
			const started = Date.now();
			await Promise.race([
				extension.activate().then(
					() => undefined,
					(error) => console.log(`activate ${extension.id}: ${error}`),
				),
				new Promise((resolve) => setTimeout(resolve, 60000)),
			]);
			console.log(
				`${extension.id} ${extension.packageJSON.version} active=${extension.isActive} ${Date.now() - started}ms`,
			);
		}
	});

	test("keeps typed imports and one definition in components", async () => {
		const document = await open("lwc/contactViewer/contactViewer.js");
		const position = document.positionAt(
			document.getText().indexOf("search({"),
		);
		const hover = await poll(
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
		console.log(`hover: ${JSON.stringify(hover)}`);
		assert.match(hover, /query\?: string/);
		const definitions = names(
			await vscode.commands.executeCommand<Answer[]>(
				"vscode.executeDefinitionProvider",
				document.uri,
				position,
			),
		);
		console.log(`definitions: ${definitions}`);
		assert.deepStrictEqual(definitions, ["ContactController.cls:8"]);
	});

	// Salesforce's LWC server answers the same template names. Where the two
	// disagree on a range, VS Code would list two places for one name.
	test("leads each template name to one place beside Salesforce's LWC server", async function () {
		this.timeout(240000);
		const templates = {
			contactList: ["title", "hasSelection", "selectedId", "handleSelect"],
			contactCard: ["handleClick", "contactId"],
		};
		const failures: string[] = [];
		for (const [component, expressions] of Object.entries(templates)) {
			const document = await open(`lwc/${component}/${component}.html`);
			const at = (name: string) =>
				document.positionAt(document.getText().indexOf(`{${name}}`) + 1);
			const hovers = async (position: vscode.Position) =>
				(
					(await vscode.commands.executeCommand<vscode.Hover[]>(
						"vscode.executeHoverProvider",
						document.uri,
						position,
					)) ?? []
				)
					.map((hover) => hoverText([hover]).trim())
					.filter((value) => value !== "");
			// Only Salesforce's server answers these, so an answer means it is ready.
			await poll(
				async () =>
					(await vscode.commands.executeCommand<Answer[]>(
						"vscode.executeDefinitionProvider",
						document.uri,
						at(expressions[0]),
					)) ?? [],
				(list) => list.length > 0,
				60000,
			);
			for (const name of expressions) {
				const answers =
					(await vscode.commands.executeCommand<Answer[]>(
						"vscode.executeDefinitionProvider",
						document.uri,
						at(name),
					)) ?? [];
				const ranges = answers.map((l) => {
					const range = "targetUri" in l ? l.targetRange : l.range;
					return `${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}`;
				});
				const hovered = await hovers(at(name));
				console.log(
					`template ${component} {${name}}: answers ${names(answers)} at ${ranges}; hovers ${JSON.stringify(hovered)}`,
				);
				if (shown(answers).length !== 1) {
					failures.push(`${component} {${name}}: ${shown(answers)}`);
				}
				// Tatzeroko is not asked for template names here, so at most
				// Salesforce's server describes one.
				if (hovered.length > 1) {
					failures.push(`${component} {${name}}: ${hovered.length} hovers`);
				}
			}
			// Both servers may describe a tag or an attribute; neither's text
			// may show twice.
			for (const needle of ["<c-contact-card", "contact-id="]) {
				const offset = document.getText().indexOf(needle);
				if (offset < 0) {
					continue;
				}
				const hovered = await hovers(document.positionAt(offset + 1));
				console.log(
					`template ${component} ${needle}: hovers ${JSON.stringify(hovered)}`,
				);
				if (new Set(hovered).size !== hovered.length) {
					failures.push(`${component} ${needle}: the same hover twice`);
				}
			}
		}
		assert.deepStrictEqual(failures, []);
	});

	test("adds component uses without duplicating Apex references", async () => {
		const document = await open("classes/ContactController.cls");
		const position = document.positionAt(
			document.getText().indexOf("search(String") + 1,
		);
		const references = shown(
			await poll(
				async () =>
					(await vscode.commands.executeCommand<Answer[]>(
						"vscode.executeReferenceProvider",
						document.uri,
						position,
					)) ?? [],
				(list) =>
					names(list).some((name) => name.startsWith("contactViewer.js")),
			),
		);
		console.log(`references: ${references}`);
		assert.ok(references.some((name) => name.startsWith("contactViewer.js")));
		const apex = references.filter((name) => name.includes(".cls:"));
		assert.strictEqual(new Set(apex).size, apex.length);
	});

	test("answers Apex beside Salesforce, each place shown once", async function () {
		this.timeout(240000);
		const caller = await open("classes/ContactCaller.cls");
		const call = caller.positionAt(caller.getText().indexOf("search(") + 1);
		const started = Date.now();
		// Tatzeroko gives no hover on an Apex class, so a hover is Salesforce's
		// server answering, and from then on its definitions too.
		const hover = hoverText(
			await poll(
				async () =>
					(await vscode.commands.executeCommand<vscode.Hover[]>(
						"vscode.executeHoverProvider",
						caller.uri,
						caller.positionAt(caller.getText().indexOf("ContactController")),
					)) ?? [],
				(list) => hoverText(list).trim() !== "",
				180000,
			),
		);
		console.log(
			`apex server ready after ${Date.now() - started}ms: ${hover.replace(/\s+/g, " ").slice(0, 80)}`,
		);
		if (hover.trim() === "") {
			console.log("SKIPPED: the Salesforce Apex server never answered");
			this.skip();
		}
		const answers =
			(await vscode.commands.executeCommand<Answer[]>(
				"vscode.executeDefinitionProvider",
				caller.uri,
				call,
			)) ?? [];
		console.log(`apex definition: ${names(answers)}`);
		// Both lead to the same place, which VS Code shows once.
		assert.deepStrictEqual(shown(answers), ["ContactController.cls:8"]);

		const target = await open("classes/ContactController.cls");
		const references = shown(
			(await vscode.commands.executeCommand<Answer[]>(
				"vscode.executeReferenceProvider",
				target.uri,
				target.positionAt(target.getText().indexOf("search(String") + 1),
			)) ?? [],
		);
		console.log(`references with Apex server: ${references}`);
		assert.ok(references.some((name) => name.startsWith("contactViewer.js")));
		assert.strictEqual(new Set(references).size, references.length);
	});

	// After the test above Salesforce's Apex server has answered. It offers
	// no workspace symbols (the salesforce-coverage suite), so each Apex
	// declaration is listed once, by Tatzeroko.
	test("lists Apex workspace symbols once beside Salesforce's server", async function () {
		this.timeout(120000);
		const lines = await poll(
			async () => apexSymbolLines(await workspaceSymbols("ContactController")),
			(answer) => answer.length > 0,
			60000,
		);
		console.log(`workspace symbols with Apex server: ${lines}`);
		assert.ok(
			lines.includes("Class ContactController ContactController.cls"),
			lines.join("\n"),
		);
		assert.strictEqual(new Set(lines).size, lines.length);
	});

	// Salesforce's Apex server advertises neither type hierarchy nor
	// implementations (the salesforce-coverage suite): the hierarchy is
	// Tatzeroko's, and each implementation is listed once.
	test("answers Apex type hierarchy and implementations beside Salesforce's server, once", async function () {
		this.timeout(120000);
		assert.deepStrictEqual(
			await probeTypeHierarchy("Square extends"),
			SQUARE_HIERARCHY,
		);
		assert.deepStrictEqual(
			await probeImplementations("Shape {"),
			SHAPE_IMPLEMENTATIONS,
		);
	});

	// Salesforce's Apex server advertises no call hierarchy, and fails the
	// request (the salesforce-coverage suite): the outgoing and incoming
	// calls are Tatzeroko's, each once.
	test("answers Apex outgoing and incoming calls beside Salesforce's server, once", async function () {
		this.timeout(120000);
		assert.deepStrictEqual(await probeCallHierarchy("measure("), MEASURE_CALLS);
	});

	// Tatzeroko's hierarchy and implementation providers name Apex files
	// only. VS Code asks only the first call or type hierarchy provider of a
	// document, so one declared for scripts would hide TypeScript's there.
	test("leaves VS Code's TypeScript its call hierarchy and implementations in a script", async function () {
		this.timeout(240000);
		// In this run's copy of the workspace, and removed after.
		const script = path.join(root, "shapes-probe.ts");
		fs.writeFileSync(
			script,
			[
				"export interface Shape {",
				"\tarea(): number;",
				"}",
				"export class Square implements Shape {",
				"\tarea(): number {",
				"\t\treturn 4;",
				"\t}",
				"}",
				"export function measure(shape: Shape): number {",
				"\treturn shape.area();",
				"}",
				"export function start(): number {",
				"\treturn measure(new Square());",
				"}",
				"",
			].join("\n"),
		);
		try {
			const document = await vscode.workspace.openTextDocument(script);
			await vscode.window.showTextDocument(document);
			const at = (needle: string) =>
				document.positionAt(document.getText().indexOf(needle) + 1);
			const calls = await poll(
				async () =>
					(
						(await vscode.commands.executeCommand<vscode.CallHierarchyItem[]>(
							"vscode.prepareCallHierarchy",
							document.uri,
							at("measure"),
						)) ?? []
					).map(({ name }) => name),
				(names) => names.length > 0,
				180000,
			);
			assert.deepStrictEqual(calls, ["measure"]);
			const [measure] =
				(await vscode.commands.executeCommand<vscode.CallHierarchyItem[]>(
					"vscode.prepareCallHierarchy",
					document.uri,
					at("measure"),
				)) ?? [];
			const callers = (
				(await vscode.commands.executeCommand<
					vscode.CallHierarchyIncomingCall[]
				>("vscode.provideIncomingCalls", measure)) ?? []
			).map(({ from }) => from.name);
			assert.deepStrictEqual(callers, ["start"]);
			const implementations = names(
				(await vscode.commands.executeCommand<Answer[]>(
					"vscode.executeImplementationProvider",
					document.uri,
					at("Shape {"),
				)) ?? [],
			);
			assert.deepStrictEqual(implementations, ["shapes-probe.ts:4"]);
		} finally {
			await vscode.commands.executeCommand(
				"workbench.action.closeActiveEditor",
			);
			fs.rmSync(script, { force: true });
		}
	});

	// Salesforce's Apex extension active and its server answering: signature
	// help is still Tatzeroko's alone, each overload once.
	test("gives signature help beside Salesforce's answering Apex server", async function () {
		this.timeout(240000);
		const probe = await open("classes/CoverageProbe.cls");
		const hover = hoverText(
			await poll(
				async () =>
					(await vscode.commands.executeCommand<vscode.Hover[]>(
						"vscode.executeHoverProvider",
						probe.uri,
						probe.positionAt(probe.getText().indexOf("ContactController")),
					)) ?? [],
				(list) => hoverText(list).trim() !== "",
				180000,
			),
		);
		assert.ok(hover.trim() !== "", "Salesforce's Apex server never answered");
		assert.ok(
			vscode.extensions.getExtension("salesforce.salesforcedx-vscode-apex")
				?.isActive,
		);
		assert.deepStrictEqual(await probeOverloads(probe), OVERLOADS);
		// SOQL fields, which Salesforce's server does not complete, come from Tatzeroko.
		const { fields } = await probeSoql(probe);
		assert.ok(fields.includes("Score__c"), fields.join(", "));
		assert.strictEqual(
			fields.filter((label) => label === "Score__c").length,
			1,
		);
		// Apex members in the project Salesforce's server reads are its own,
		// labelled with parameters (`twice(value)`); under auto Tatzeroko adds
		// none of its own (`twice`), so nothing is listed twice.
		const members = await memberLabels(probe, "CoverageProbe.", "twice(value)");
		assert.ok(!members.includes("twice"), members.join(", "));
		// In a nested project, which that server does not read, Tatzeroko's, once.
		const nested = await openNestedProbe();
		const nestedMembers = await memberLabels(nested, "MpUserHelper.", "go");
		assert.strictEqual(
			nestedMembers.filter((label) => label === "go").length,
			1,
		);
		assert.ok((await completionLabels(nested, "MpUserHelper.")).includes("go"));
	});

	// Salesforce's Apex server reads the first folder's project only, so in a
	// nested project nobody else answers: leaving it to that server is silence.
	test("answers Apex within a nested project, once", async function () {
		this.timeout(120000);
		const document = await vscode.workspace.openTextDocument(
			path.join(root, "multi/user/src/classes/MpUse.cls"),
		);
		await vscode.window.showTextDocument(document);
		const call = document.positionAt(
			document.getText().indexOf("MpUserHelper.go"),
		);
		const definitions = names(
			await poll(
				async () =>
					(await vscode.commands.executeCommand<Answer[]>(
						"vscode.executeDefinitionProvider",
						document.uri,
						call,
					)) ?? [],
				(list) => list.length > 0,
				60000,
			),
		);
		console.log(`nested apex definition: ${definitions}`);
		assert.deepStrictEqual(definitions, ["MpUserHelper.cls:1"]);
	});
});
