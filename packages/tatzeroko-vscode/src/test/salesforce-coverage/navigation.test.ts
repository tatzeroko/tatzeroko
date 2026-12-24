import * as assert from "node:assert";
import * as path from "node:path";
import * as vscode from "vscode";
import { attempt, poll } from "../support";
import {
	classFile,
	type RawClient,
	SALESFORCE_APEX,
	STARTUP_MS,
	salesforceClient,
	waitForSalesforce,
} from "./salesforce";

// A measurement, run with the completion probes: what answers document
// symbols, workspace symbols, implementation, type hierarchy and call
// hierarchy in Apex beside Salesforce's pinned Apex extension. Tatzeroko's
// server declares none of the last four (packages/language-server/src/lifecycle.ts),
// so whatever VS Code returns for an Apex position is Salesforce's, or comes
// from another provider VS Code itself holds. Workspace symbols take no
// document, and any provider for any language may answer them, TypeScript
// once a script is open, so each answer names its files.
//
// Tatzeroko gives document symbols. The `salesforce-coverage` fixture turns
// them off, so that its outline record is Salesforce's alone. The
// `salesforce-coverage-symbols` fixture leaves them `auto`, which yields to
// Salesforce's enabled outline: its record must hold one outline per file,
// not two. "records the outline under each mode" then sets each mode of
// `tatzeroko.apex.documentSymbols` in turn and counts the outlines.
//
// Each probe prints two lines. `C0 nav {json}` is what VS Code's command
// returns, as the editor would. `C0 nav-jorje {json}` is what Jorje answers
// to the same LSP request sent through Salesforce's own language client,
// past its middleware: that client is reached through the extension's
// exports (`languageClientManager`), which are not a documented API and are
// used only here, to tell Jorje's answer from the client's.
//
// `C0 environment {json}` records Salesforce's document symbol setting as
// VS Code reads it, the extension's state and version, and the capabilities
// Jorje advertised at initialization. The suite `salesforce-coverage-symbols`
// runs these tests with that setting `enabled` in its user settings.

const NAVIGATION = classFile("NavigationProbe");
const CONTROLLER = classFile("ContactController");
const DOCUMENT_SYMBOLS = "advanced.capabilities.documentSymbols";
/** How long a probe waits for a first non-empty answer before recording an empty one. */
const SETTLE_MS = 30_000;
/** How long Jorje may take to answer one raw request. */
const REQUEST_MS = 20_000;
/** Slack per test for opening files and VS Code's own work. */
const MARGIN_MS = 60_000;
/** Entries recorded per answer. */
const SAMPLE = 30;

/** At `text`, one character into `word`: the cursor a user puts on a name. */
type Place = { readonly file: string; readonly text: string; word: string };

const placeOf = async ({ file, text, word }: Place) => {
	const document = await vscode.workspace.openTextDocument(file);
	await vscode.window.showTextDocument(document);
	const offset = document.getText().indexOf(text);
	assert.ok(offset >= 0, `${text} is not in ${file}`);
	const inner = text.indexOf(word);
	assert.ok(inner >= 0, `${word} is not in ${text}`);
	return { document, position: document.positionAt(offset + inner + 1) };
};

const where = (uri: vscode.Uri, range: vscode.Range) =>
	`${path.basename(uri.fsPath)}:${range.start.line + 1}`;

const kindName = (kind: vscode.SymbolKind) => vscode.SymbolKind[kind];

// What VS Code's commands return.

type MergedSymbol = vscode.DocumentSymbol &
	Partial<vscode.SymbolInformation> & {
		readonly children?: ReadonlyArray<MergedSymbol>;
	};

const outline = (symbols: ReadonlyArray<MergedSymbol>, depth = 0): string[] =>
	symbols.flatMap((symbol) => [
		`${depth}:${kindName(symbol.kind)} ${symbol.name}${symbol.range ? ` @${symbol.range.start.line + 1}` : ""}`,
		...outline(symbol.children ?? [], depth + 1),
	]);

const locations = (
	answers: ReadonlyArray<vscode.Location | vscode.LocationLink>,
) =>
	answers.map((answer) =>
		"targetUri" in answer
			? where(answer.targetUri, answer.targetRange)
			: where(answer.uri, answer.range),
	);

const hierarchyItem = (item: vscode.TypeHierarchyItem) =>
	`${kindName(item.kind)} ${item.name} @${where(item.uri, item.selectionRange)}`;

/** Polls a command for up to SETTLE_MS until it returns a non-empty list. */
const settle = async <T>(command: string, ...args: unknown[]) =>
	poll(
		() => attempt<T[]>(command, ...args),
		(answer) => (answer.value?.length ?? 0) > 0,
		SETTLE_MS,
	);

// Jorje's own answers, through Salesforce's language client.

/** A compact, bounded record of an LSP answer of any shape. */
const summarize = (value: unknown): unknown => {
	if (value === null || value === undefined) {
		return value ?? null;
	}
	if (!Array.isArray(value)) {
		return JSON.stringify(value).slice(0, 300);
	}
	const flat: string[] = [];
	const visit = (items: unknown[], depth: number) => {
		for (const item of items) {
			const entry = item as {
				name?: string;
				kind?: number;
				range?: { start: { line: number } };
				location?: { uri: string; range: { start: { line: number } } };
				uri?: string;
				targetUri?: string;
				children?: unknown[];
				from?: { name: string };
				to?: { name: string };
			};
			const line = entry.range?.start.line ?? entry.location?.range.start.line;
			const uri = entry.uri ?? entry.targetUri ?? entry.location?.uri;
			const name = entry.name ?? entry.from?.name ?? entry.to?.name ?? "?";
			flat.push(
				`${depth}:${entry.kind ?? "-"} ${name}${uri ? ` ${path.basename(uri)}` : ""}${line === undefined ? "" : ` @${line + 1}`}`,
			);
			if (Array.isArray(entry.children)) {
				visit(entry.children, depth + 1);
			}
		}
	};
	visit(value, 0);
	return { count: value.length, entries: flat.slice(0, SAMPLE) };
};

/** One raw request to Jorje: its answer, or the error it gave. */
const ask = async (
	client: RawClient | undefined,
	method: string,
	params: unknown,
) => {
	if (!client) {
		return { answered: false, error: "no Salesforce language client" };
	}
	let timer: NodeJS.Timeout | undefined;
	try {
		const value = await Promise.race([
			client.sendRequest(method, params),
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error("timed out")), REQUEST_MS);
			}),
		]);
		return { answered: true, value };
	} catch (error) {
		const { code, message } = error as { code?: number; message?: string };
		return {
			answered: false,
			error: { code, message: String(message ?? error).slice(0, 200) },
		};
	} finally {
		clearTimeout(timer);
	}
};

const report = (line: string, record: Record<string, unknown>) =>
	console.log(`C0 ${line} ${JSON.stringify(record)}`);

const jorje = async (
	feature: string,
	probe: string,
	method: string,
	params: unknown,
) => {
	const answer = await ask(salesforceClient(), method, params);
	report("nav-jorje", {
		feature,
		probe,
		method,
		answered: answer.answered,
		...("value" in answer
			? { result: summarize(answer.value) }
			: { error: answer.error }),
	});
	return answer;
};

const textDocument = (document: vscode.TextDocument) => ({
	uri:
		salesforceClient()?.code2ProtocolConverter?.asUri(document.uri) ??
		document.uri.toString(),
});

const positionParams = (
	document: vscode.TextDocument,
	position: vscode.Position,
) => ({
	textDocument: textDocument(document),
	position: { line: position.line, character: position.character },
});

const IMPLEMENTATION: ReadonlyArray<Place & { name: string }> = [
	{
		name: "interface",
		file: NAVIGATION,
		text: "interface Shape",
		word: "Shape",
	},
	{
		name: "interface method",
		file: NAVIGATION,
		text: "Integer area();",
		word: "area",
	},
	{
		name: "virtual method",
		file: NAVIGATION,
		text: "virtual Integer sides",
		word: "sides",
	},
	{
		name: "call through an interface",
		file: NAVIGATION,
		text: "shape.area()",
		word: "area",
	},
];

const TYPES: ReadonlyArray<Place & { name: string }> = [
	{ name: "class", file: NAVIGATION, text: "class Square", word: "Square" },
	{
		name: "virtual class",
		file: NAVIGATION,
		text: "virtual class Base",
		word: "Base",
	},
	{
		name: "interface",
		file: NAVIGATION,
		text: "interface Shape",
		word: "Shape",
	},
];

const CALLS: ReadonlyArray<Place & { name: string }> = [
	{
		name: "method in one file",
		file: NAVIGATION,
		text: "Integer measure(",
		word: "measure",
	},
	{
		name: "method called from other files",
		file: CONTROLLER,
		text: "List<Contact> search(",
		word: "search",
	},
];

const QUERIES = ["NavigationProbe", "Square", "search", "area"];

suite("Salesforce's Apex navigation (measurement)", () => {
	suiteSetup(async function () {
		this.timeout(STARTUP_MS + 60_000);
		const document = await vscode.workspace.openTextDocument(
			classFile("CoverageProbe"),
		);
		await vscode.window.showTextDocument(document);
		report("nav-ready", await waitForSalesforce(document));
	});

	test("records the environment", () => {
		const extension = vscode.extensions.getExtension(SALESFORCE_APEX);
		const settings = vscode.workspace.getConfiguration(
			"salesforcedx-vscode-apex",
		);
		const inspected = settings.inspect<string>(DOCUMENT_SYMBOLS);
		const contributed = (
			extension?.packageJSON as {
				contributes?: {
					configuration?: unknown;
				};
			}
		)?.contributes?.configuration;
		const sections = Array.isArray(contributed) ? contributed : [contributed];
		const declared = sections
			.map(
				(section) =>
					(
						section as {
							properties?: Record<string, { default?: unknown }>;
						}
					)?.properties?.[`salesforcedx-vscode-apex.${DOCUMENT_SYMBOLS}`],
			)
			.find((property) => property !== undefined);
		const capabilities = salesforceClient()?.initializeResult?.capabilities;
		const value = settings.get<string>(DOCUMENT_SYMBOLS);
		report("environment", {
			suite: process.env.TZ_SUITE,
			documentSymbolsSetting: {
				value,
				defaultValue: inspected?.defaultValue,
				globalValue: inspected?.globalValue,
				workspaceValue: inspected?.workspaceValue,
				contributedDefault: declared?.default,
			},
			salesforceApex: {
				installed: extension !== undefined,
				active: extension?.isActive ?? false,
				version: (extension?.packageJSON as { version?: string })?.version,
			},
			tatzerokoApex: vscode.workspace
				.getConfiguration("tatzeroko.apex")
				.get("completion"),
			jorjeClient: salesforceClient() !== undefined,
			jorjeAdvertises: capabilities
				? Object.fromEntries(
						[
							"documentSymbolProvider",
							"workspaceSymbolProvider",
							"implementationProvider",
							"typeHierarchyProvider",
							"callHierarchyProvider",
						].map((name) => [name, capabilities[name] ?? null]),
					)
				: null,
			jorjeCapabilityNames: capabilities ? Object.keys(capabilities) : null,
		});
		// The two suites differ only in this setting: a fixture that failed to
		// set it would measure the wrong configuration.
		const expected =
			process.env.TZ_SUITE === "salesforce-coverage-symbols"
				? "enabled"
				: declared?.default;
		assert.ok(extension?.isActive, "Salesforce's Apex extension is not active");
		// Without these, a renamed setting or export would be recorded as
		// "disabled" or "no client" and the run would pass for the wrong reason.
		assert.notStrictEqual(
			inspected?.defaultValue,
			undefined,
			`Salesforce's Apex extension declares no ${DOCUMENT_SYMBOLS} setting`,
		);
		assert.ok(
			salesforceClient() !== undefined,
			"Salesforce's language client is not reachable through its exports",
		);
		assert.strictEqual(value, expected);
	});

	test("records document symbols", async function () {
		this.timeout(4 * (SETTLE_MS + REQUEST_MS) + MARGIN_MS);
		for (const file of [NAVIGATION, CONTROLLER]) {
			const document = await vscode.workspace.openTextDocument(file);
			await vscode.window.showTextDocument(document);
			const probe = path.basename(file);
			const answer = await settle<MergedSymbol>(
				"vscode.executeDocumentSymbolProvider",
				document.uri,
			);
			report("nav", {
				feature: "documentSymbol",
				probe,
				...(answer.error
					? { error: answer.error }
					: {
							count: answer.value?.length ?? 0,
							outline: outline(answer.value ?? []).slice(0, SAMPLE),
						}),
			});
			await jorje("documentSymbol", probe, "textDocument/documentSymbol", {
				textDocument: textDocument(document),
			});
			// Each probe declares one top-level class: one outline has one root.
			if (process.env.TZ_SUITE === "salesforce-coverage-symbols") {
				assert.strictEqual(
					answer.value?.length,
					1,
					`${probe}: Salesforce's outline is enabled, and auto must not add Tatzeroko's`,
				);
			}
		}
	});

	test("records the outline under each mode", async function () {
		this.timeout(3 * SETTLE_MS + MARGIN_MS);
		const isSalesforceEnabled =
			process.env.TZ_SUITE === "salesforce-coverage-symbols";
		// Top-level symbols of NavigationProbe, which declares one class, by
		// mode: Salesforce's root when its outline is enabled, Tatzeroko's
		// root where Tatzeroko answers.
		const expected = isSalesforceEnabled
			? { auto: 1, always: 2, off: 1 }
			: { auto: 1, always: 1, off: 0 };
		const document = await vscode.workspace.openTextDocument(NAVIGATION);
		await vscode.window.showTextDocument(document);
		const settings = vscode.workspace.getConfiguration("tatzeroko.apex");
		const fixtureValue =
			settings.inspect<string>("documentSymbols")?.globalValue;
		const roots: Record<string, number | string> = {};
		try {
			for (const mode of ["auto", "always", "off"] as const) {
				await settings.update(
					"documentSymbols",
					mode,
					vscode.ConfigurationTarget.Global,
				);
				const answer = await poll(
					() =>
						attempt<MergedSymbol[]>(
							"vscode.executeDocumentSymbolProvider",
							document.uri,
						),
					({ value }) => (value?.length ?? 0) === expected[mode],
					SETTLE_MS,
				);
				roots[mode] = answer.error ?? answer.value?.length ?? 0;
			}
		} finally {
			await settings.update(
				"documentSymbols",
				fixtureValue,
				vscode.ConfigurationTarget.Global,
			);
		}
		report("nav-outline-modes", { probe: "NavigationProbe.cls", roots });
		assert.deepStrictEqual(roots, expected);
	});

	test("records workspace symbols", async function () {
		this.timeout(QUERIES.length * (SETTLE_MS + REQUEST_MS) + MARGIN_MS);
		for (const query of QUERIES) {
			const answer = await settle<vscode.SymbolInformation>(
				"vscode.executeWorkspaceSymbolProvider",
				query,
			);
			report("nav", {
				feature: "workspaceSymbol",
				probe: query,
				...(answer.error
					? { error: answer.error }
					: {
							count: answer.value?.length ?? 0,
							symbols: (answer.value ?? [])
								.slice(0, SAMPLE)
								.map(
									(symbol) =>
										`${kindName(symbol.kind)} ${symbol.containerName ? `${symbol.containerName}.` : ""}${symbol.name} @${where(symbol.location.uri, symbol.location.range)}`,
								),
						}),
			});
			await jorje("workspaceSymbol", query, "workspace/symbol", { query });
		}
	});

	test("records implementations", async function () {
		this.timeout(IMPLEMENTATION.length * (SETTLE_MS + REQUEST_MS) + MARGIN_MS);
		for (const place of IMPLEMENTATION) {
			const { document, position } = await placeOf(place);
			const answer = await settle<vscode.Location | vscode.LocationLink>(
				"vscode.executeImplementationProvider",
				document.uri,
				position,
			);
			report("nav", {
				feature: "implementation",
				probe: place.name,
				...(answer.error
					? { error: answer.error }
					: { locations: locations(answer.value ?? []) }),
			});
			await jorje(
				"implementation",
				place.name,
				"textDocument/implementation",
				positionParams(document, position),
			);
		}
	});

	test("records type hierarchy", async function () {
		this.timeout(TYPES.length * (SETTLE_MS + 4 * REQUEST_MS) + MARGIN_MS);
		for (const place of TYPES) {
			const { document, position } = await placeOf(place);
			const prepared = await settle<vscode.TypeHierarchyItem>(
				"vscode.prepareTypeHierarchy",
				document.uri,
				position,
			);
			const first = prepared.value?.[0];
			const supertypes = first
				? await attempt<vscode.TypeHierarchyItem[]>(
						"vscode.provideSupertypes",
						first,
					)
				: undefined;
			const subtypes = first
				? await attempt<vscode.TypeHierarchyItem[]>(
						"vscode.provideSubtypes",
						first,
					)
				: undefined;
			report("nav", {
				feature: "typeHierarchy",
				probe: place.name,
				prepare: prepared.error ?? (prepared.value ?? []).map(hierarchyItem),
				supertypes:
					supertypes &&
					(supertypes.error ?? supertypes.value?.map(hierarchyItem)),
				subtypes:
					subtypes && (subtypes.error ?? subtypes.value?.map(hierarchyItem)),
			});
			const raw = await jorje(
				"typeHierarchy",
				place.name,
				"textDocument/prepareTypeHierarchy",
				positionParams(document, position),
			);
			const item = Array.isArray(raw.value) ? raw.value[0] : undefined;
			if (item) {
				await jorje("typeHierarchy", place.name, "typeHierarchy/supertypes", {
					item,
				});
				await jorje("typeHierarchy", place.name, "typeHierarchy/subtypes", {
					item,
				});
			}
		}
	});

	test("records call hierarchy", async function () {
		this.timeout(CALLS.length * (SETTLE_MS + 4 * REQUEST_MS) + MARGIN_MS);
		for (const place of CALLS) {
			const { document, position } = await placeOf(place);
			const prepared = await settle<vscode.CallHierarchyItem>(
				"vscode.prepareCallHierarchy",
				document.uri,
				position,
			);
			const first = prepared.value?.[0];
			const incoming = first
				? await attempt<vscode.CallHierarchyIncomingCall[]>(
						"vscode.provideIncomingCalls",
						first,
					)
				: undefined;
			const outgoing = first
				? await attempt<vscode.CallHierarchyOutgoingCall[]>(
						"vscode.provideOutgoingCalls",
						first,
					)
				: undefined;
			report("nav", {
				feature: "callHierarchy",
				probe: place.name,
				prepare: prepared.error ?? (prepared.value ?? []).map(hierarchyItem),
				incoming:
					incoming &&
					(incoming.error ??
						incoming.value?.map(({ from }) => hierarchyItem(from))),
				outgoing:
					outgoing &&
					(outgoing.error ??
						outgoing.value?.map(({ to }) => hierarchyItem(to))),
			});
			const raw = await jorje(
				"callHierarchy",
				place.name,
				"textDocument/prepareCallHierarchy",
				positionParams(document, position),
			);
			const item = Array.isArray(raw.value) ? raw.value[0] : undefined;
			if (item) {
				await jorje(
					"callHierarchy",
					place.name,
					"callHierarchy/incomingCalls",
					{
						item,
					},
				);
				await jorje(
					"callHierarchy",
					place.name,
					"callHierarchy/outgoingCalls",
					{
						item,
					},
				);
			}
		}
	});
});
