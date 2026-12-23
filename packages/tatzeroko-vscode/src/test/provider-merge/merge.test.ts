import * as assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { attempt, poll } from "../support";

// A measurement, run only by name (`provider-merge`), without Salesforce's
// extensions: how VS Code combines two providers of one feature for one
// document, for document symbols, workspace symbols, implementation, type
// hierarchy and call hierarchy. The providers are registered here, in the
// extension host, and mark every answer with their own name, so each answer
// can be traced to the provider that gave it.
//
// Each case registers two providers, in order, each with a selector and a
// behaviour, and prints one `M0 {json}` line: which providers VS Code called,
// and whose answers its command returned. A `language: "plaintext"` selector
// scores 10 for the probe file, the `*` selector 5.
//
// The last test measures whether a call or type hierarchy provider
// registered for scripts hides the answers of VS Code's built-in TypeScript.
//
// These are VS Code's `vscode.execute*`, `vscode.prepare*` and
// `vscode.provide*` commands. The Outline view and the hierarchy views call
// the same registries, but this suite does not observe those views.

const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";
const PROBE_DIR = path.join(workspaceRoot, "merge-probe");
const PLAIN = path.join(PROBE_DIR, "probe.txt");
const SCRIPT_TS = path.join(PROBE_DIR, "shapes.ts");
const SCRIPT_JS = path.join(PROBE_DIR, "shapes.js");
const MARK = "TzMerge";
/** How long VS Code's TypeScript may take to answer first. */
const TYPESCRIPT_MS = 120_000;

const TS_SOURCE = [
	"export interface Shape {",
	"\tarea(): number;",
	"}",
	"export class Square implements Shape {",
	"\tarea(): number {",
	"\t\treturn 4;",
	"\t}",
	"}",
	"export function measure(shape: Shape): number {",
	"\treturn helper(shape.area());",
	"}",
	"function helper(value: number): number {",
	"\treturn value + 1;",
	"}",
	"export function start(): number {",
	"\treturn measure(new Square());",
	"}",
	"",
].join("\n");

const JS_SOURCE = [
	"export class Base {",
	"\tsides() {",
	"\t\treturn 0;",
	"\t}",
	"}",
	"export class Square extends Base {",
	"\tsides() {",
	"\t\treturn 4;",
	"\t}",
	"}",
	"export function measure(shape) {",
	"\treturn helper(shape.sides());",
	"}",
	"function helper(value) {",
	"\treturn value + 1;",
	"}",
	"export function start() {",
	"\treturn measure(new Square());",
	"}",
	"",
].join("\n");

type Behaviour = "answer" | "null" | "empty" | "throw";
type Rank = "high" | "low";
type Spec = { readonly id: string; readonly rank: Rank; behaviour: Behaviour };

const SELECTORS: Record<Rank, vscode.DocumentSelector> = {
	high: { language: "plaintext" },
	low: "*",
};

/** Calls each provider received, by method. */
type Calls = Record<string, Record<string, number>>;

const zero = new vscode.Range(0, 0, 0, 5);

/** The answer a behaviour gives: `answer()` builds the provider's own. */
function respond<T>(behaviour: Behaviour, answer: () => T[]): T[] | null {
	switch (behaviour) {
		case "null":
			return null;
		case "empty":
			return [];
		case "throw":
			throw new Error(`${MARK} provider failed on purpose`);
		default:
			return answer();
	}
}

const typeItem = (name: string, uri: vscode.Uri) =>
	new vscode.TypeHierarchyItem(
		vscode.SymbolKind.Class,
		name,
		"",
		uri,
		zero,
		zero,
	);

const callItem = (name: string, uri: vscode.Uri) =>
	new vscode.CallHierarchyItem(
		vscode.SymbolKind.Method,
		name,
		"",
		uri,
		zero,
		zero,
	);

type Feature = {
	readonly name: string;
	register(
		spec: Spec,
		selector: vscode.DocumentSelector,
		calls: Calls,
	): vscode.Disposable;
	/** Runs the feature's commands and names whose answers came back. */
	ask(document: vscode.TextDocument): Promise<Record<string, unknown>>;
};

const count = (calls: Calls, id: string, method: string) => {
	calls[id] ??= {};
	calls[id][method] = (calls[id][method] ?? 0) + 1;
};

const names = (answer: { value?: unknown; error?: string }) =>
	answer.error !== undefined
		? { error: answer.error }
		: ((answer.value as Array<{ name?: string }> | undefined) ?? []).map(
				(item) => item.name ?? "?",
			);

const hierarchyAsk =
	(prepare: string, up: string, down: string) =>
	async (document: vscode.TextDocument) => {
		const prepared = await attempt<Array<{ name: string }>>(
			prepare,
			document.uri,
			new vscode.Position(0, 1),
		);
		const followUps: Record<string, unknown> = {};
		for (const item of prepared.value ?? []) {
			const first = await attempt<Array<Record<string, { name: string }>>>(
				up,
				item,
			);
			const second = await attempt<Array<Record<string, { name: string }>>>(
				down,
				item,
			);
			const label = (answer: typeof first) =>
				answer.error ??
				(answer.value ?? []).map(
					(entry) => entry.name ?? entry.from?.name ?? entry.to?.name ?? "?",
				);
			followUps[item.name] = { [up]: label(first), [down]: label(second) };
		}
		return { prepare: names(prepared), followUps };
	};

const FEATURES: ReadonlyArray<Feature> = [
	{
		name: "documentSymbol",
		register: (spec, selector, calls) =>
			vscode.languages.registerDocumentSymbolProvider(
				selector,
				{
					provideDocumentSymbols: () => {
						count(calls, spec.id, "provideDocumentSymbols");
						return respond(spec.behaviour, () => [
							new vscode.DocumentSymbol(
								`${MARK}-${spec.id}`,
								"",
								vscode.SymbolKind.Class,
								zero,
								zero,
							),
						]);
					},
				},
				{ label: `${MARK}-${spec.id}` },
			),
		ask: async (document) => ({
			symbols: names(
				await attempt("vscode.executeDocumentSymbolProvider", document.uri),
			),
		}),
	},
	{
		name: "implementation",
		register: (spec, selector, calls) =>
			vscode.languages.registerImplementationProvider(selector, {
				provideImplementation: () => {
					count(calls, spec.id, "provideImplementation");
					return respond(spec.behaviour, () => [
						new vscode.Location(
							// A's file sorts after B's, so that sorting by file
							// and registration order cannot look alike.
							vscode.Uri.file(
								path.join(
									PROBE_DIR,
									`${spec.id === "A" ? "zz" : "aa"}-${MARK}-${spec.id}`,
								),
							),
							zero,
						),
					]);
				},
			}),
		ask: async (document) => {
			const answer = await attempt<
				Array<vscode.Location | vscode.LocationLink>
			>(
				"vscode.executeImplementationProvider",
				document.uri,
				new vscode.Position(0, 1),
			);
			return {
				locations:
					answer.error ??
					(answer.value ?? []).map((location) =>
						path.basename(
							("targetUri" in location ? location.targetUri : location.uri)
								.fsPath,
						),
					),
			};
		},
	},
	{
		name: "typeHierarchy",
		register: (spec, selector, calls) =>
			vscode.languages.registerTypeHierarchyProvider(selector, {
				prepareTypeHierarchy: (document) => {
					count(calls, spec.id, "prepareTypeHierarchy");
					return respond(spec.behaviour, () => [
						typeItem(`${MARK}-${spec.id}`, document.uri),
					]);
				},
				provideTypeHierarchySupertypes: (item) => {
					count(calls, spec.id, "provideTypeHierarchySupertypes");
					return [typeItem(`${MARK}-${spec.id}-super`, item.uri)];
				},
				provideTypeHierarchySubtypes: (item) => {
					count(calls, spec.id, "provideTypeHierarchySubtypes");
					return [typeItem(`${MARK}-${spec.id}-sub`, item.uri)];
				},
			}),
		ask: hierarchyAsk(
			"vscode.prepareTypeHierarchy",
			"vscode.provideSupertypes",
			"vscode.provideSubtypes",
		),
	},
	{
		name: "callHierarchy",
		register: (spec, selector, calls) =>
			vscode.languages.registerCallHierarchyProvider(selector, {
				prepareCallHierarchy: (document) => {
					count(calls, spec.id, "prepareCallHierarchy");
					return respond(spec.behaviour, () => [
						callItem(`${MARK}-${spec.id}`, document.uri),
					]);
				},
				provideCallHierarchyIncomingCalls: (item) => {
					count(calls, spec.id, "provideCallHierarchyIncomingCalls");
					return [
						new vscode.CallHierarchyIncomingCall(
							callItem(`${MARK}-${spec.id}-in`, item.uri),
							[zero],
						),
					];
				},
				provideCallHierarchyOutgoingCalls: (item) => {
					count(calls, spec.id, "provideCallHierarchyOutgoingCalls");
					return [
						new vscode.CallHierarchyOutgoingCall(
							callItem(`${MARK}-${spec.id}-out`, item.uri),
							[zero],
						),
					];
				},
			}),
		ask: hierarchyAsk(
			"vscode.prepareCallHierarchy",
			"vscode.provideIncomingCalls",
			"vscode.provideOutgoingCalls",
		),
	},
];

/** Two providers, registered A then B. */
const CASES: ReadonlyArray<readonly [Spec, Spec]> = [
	[
		{ id: "A", rank: "high", behaviour: "answer" },
		{ id: "B", rank: "high", behaviour: "answer" },
	],
	[
		{ id: "A", rank: "low", behaviour: "answer" },
		{ id: "B", rank: "high", behaviour: "answer" },
	],
	[
		{ id: "A", rank: "high", behaviour: "answer" },
		{ id: "B", rank: "low", behaviour: "answer" },
	],
	...(["null", "empty", "throw"] as const).flatMap(
		(failure): Array<readonly [Spec, Spec]> => [
			[
				{ id: "A", rank: "high", behaviour: "answer" },
				{ id: "B", rank: "high", behaviour: failure },
			],
			[
				{ id: "A", rank: "high", behaviour: failure },
				{ id: "B", rank: "high", behaviour: "answer" },
			],
			[
				{ id: "A", rank: "low", behaviour: "answer" },
				{ id: "B", rank: "high", behaviour: failure },
			],
			[
				{ id: "A", rank: "high", behaviour: failure },
				{ id: "B", rank: "low", behaviour: "answer" },
			],
		],
	),
];

const describe = (specs: readonly Spec[]) =>
	specs
		.map(({ id, rank, behaviour }) => `${id}:${rank}:${behaviour}`)
		.join(" ");

const report = (line: string, record: Record<string, unknown>) =>
	console.log(`M0 ${line} ${JSON.stringify(record)}`);

const open = async (file: string) => {
	const document = await vscode.workspace.openTextDocument(file);
	await vscode.window.showTextDocument(document);
	return document;
};

suite("How VS Code combines navigation providers (measurement)", () => {
	suiteSetup(() => {
		fs.mkdirSync(PROBE_DIR, { recursive: true });
		fs.writeFileSync(PLAIN, "alpha beta\n");
		fs.writeFileSync(SCRIPT_TS, TS_SOURCE);
		fs.writeFileSync(SCRIPT_JS, JS_SOURCE);
	});

	test("records each pair of document providers", async () => {
		const document = await open(PLAIN);
		assert.strictEqual(document.languageId, "plaintext");
		for (const feature of FEATURES) {
			const unregistered = await feature.ask(document);
			report("baseline", { feature: feature.name, ...unregistered });
			for (const specs of CASES) {
				const calls: Calls = {};
				const registrations = specs.map((spec) =>
					feature.register(spec, SELECTORS[spec.rank], calls),
				);
				try {
					const answer = await feature.ask(document);
					report("case", {
						feature: feature.name,
						providers: describe(specs),
						...answer,
						calls,
					});
				} finally {
					for (const registration of registrations) {
						registration.dispose();
					}
				}
			}
		}
	});

	test("records each pair of workspace symbol providers", async () => {
		const query = MARK;
		const ask = async () =>
			names(
				await attempt<vscode.SymbolInformation[]>(
					"vscode.executeWorkspaceSymbolProvider",
					query,
				),
			);
		report("baseline", { feature: "workspaceSymbol", symbols: await ask() });
		const behaviours: ReadonlyArray<readonly [Behaviour, Behaviour]> = [
			["answer", "answer"],
			["answer", "null"],
			["null", "answer"],
			["answer", "empty"],
			["empty", "answer"],
			["answer", "throw"],
			["throw", "answer"],
		];
		for (const [first, second] of behaviours) {
			const calls: Calls = {};
			const registrations = (
				[
					["A", first],
					["B", second],
				] as const
			).map(([id, behaviour]) =>
				vscode.languages.registerWorkspaceSymbolProvider({
					provideWorkspaceSymbols: () => {
						count(calls, id, "provideWorkspaceSymbols");
						return respond(behaviour, () => [
							// A's name sorts after B's, as in the implementation
							// cases, so that sorting cannot pass for registration order.
							new vscode.SymbolInformation(
								`${id === "A" ? "zz" : "aa"}-${MARK}-${id}`,
								vscode.SymbolKind.Class,
								"",
								new vscode.Location(vscode.Uri.file(PLAIN), zero),
							),
						]);
					},
				}),
			);
			try {
				report("case", {
					feature: "workspaceSymbol",
					providers: `A:${first} B:${second}`,
					symbols: await ask(),
					calls,
				});
			} finally {
				for (const registration of registrations) {
					registration.dispose();
				}
			}
		}
	});

	// Whether the workspace symbol command sorts by name, keeps each provider's
	// own order, or orders providers by registration: each gives two symbols
	// out of name order, and the names of the two interleave.
	test("records how workspace symbols from two providers are ordered", async () => {
		const given = { first: ["mm-1", "bb-2"], second: ["yy-1", "cc-2"] };
		const registrations = (["first", "second"] as const).map((id) =>
			vscode.languages.registerWorkspaceSymbolProvider({
				provideWorkspaceSymbols: () =>
					given[id].map(
						(name) =>
							new vscode.SymbolInformation(
								`${name}-${MARK}`,
								vscode.SymbolKind.Class,
								"",
								new vscode.Location(vscode.Uri.file(PLAIN), zero),
							),
					),
			}),
		);
		try {
			report("workspace-symbol-order", {
				given,
				returned: names(
					await attempt<vscode.SymbolInformation[]>(
						"vscode.executeWorkspaceSymbolProvider",
						MARK,
					),
				),
			});
		} finally {
			for (const registration of registrations) {
				registration.dispose();
			}
		}
	});

	// VS Code builds its implementation answer as a references model, which
	// may sort and de-duplicate: two providers each give one file of their
	// own, out of name order, and one location both give. `first` is
	// registered first.
	test("records how implementations from two providers are ordered and de-duplicated", async () => {
		const document = await open(PLAIN);
		const location = (name: string) =>
			new vscode.Location(vscode.Uri.file(path.join(PROBE_DIR, name)), zero);
		const given = {
			first: ["zz-only-A", "mm-shared"],
			second: ["aa-only-B", "mm-shared"],
		};
		const registrations = (["first", "second"] as const).map((id) =>
			vscode.languages.registerImplementationProvider(
				{ language: "plaintext" },
				{ provideImplementation: () => given[id].map(location) },
			),
		);
		try {
			const answer = await attempt<
				Array<vscode.Location | vscode.LocationLink>
			>("vscode.executeImplementationProvider", document.uri, zero.start);
			report("implementation-duplicates", {
				given,
				returned:
					answer.error ??
					(answer.value ?? []).map((item) =>
						path.basename(
							("targetUri" in item ? item.targetUri : item.uri).fsPath,
						),
					),
			});
		} finally {
			for (const registration of registrations) {
				registration.dispose();
			}
		}
	});

	// The risk: a provider declared for scripts, as a language client declares
	// one for its whole selector, answering null or nothing where it has no
	// answer, and so hiding VS Code's own TypeScript answers there.
	test("records whether a script provider hides VS Code's TypeScript", async function () {
		this.timeout(TYPESCRIPT_MS * 3);
		const places = [
			{ file: SCRIPT_TS, language: "typescript", at: "function measure" },
			{ file: SCRIPT_JS, language: "javascript", at: "function measure" },
		];
		let typescriptAnswered = false;
		for (const place of places) {
			const document = await open(place.file);
			assert.strictEqual(document.languageId, place.language);
			const offset = document.getText().indexOf(place.at);
			const position = document.positionAt(
				offset + place.at.indexOf("measure") + 1,
			);
			const shape = document.positionAt(
				document
					.getText()
					.indexOf(place.language === "typescript" ? "Shape" : "Base") + 1,
			);
			const ask = async () => {
				const calls = await attempt<vscode.CallHierarchyItem[]>(
					"vscode.prepareCallHierarchy",
					document.uri,
					position,
				);
				const first = calls.value?.find(({ name }) => !name.startsWith(MARK));
				const incoming = first
					? await attempt<vscode.CallHierarchyIncomingCall[]>(
							"vscode.provideIncomingCalls",
							first,
						)
					: undefined;
				const types = await attempt<vscode.TypeHierarchyItem[]>(
					"vscode.prepareTypeHierarchy",
					document.uri,
					shape,
				);
				const implementations = await attempt<
					Array<vscode.Location | vscode.LocationLink>
				>("vscode.executeImplementationProvider", document.uri, shape);
				const symbols = await attempt<vscode.DocumentSymbol[]>(
					"vscode.executeDocumentSymbolProvider",
					document.uri,
				);
				return {
					callHierarchy: names(calls),
					incomingCalls:
						incoming &&
						(incoming.error ?? incoming.value?.map(({ from }) => from.name)),
					typeHierarchy: names(types),
					implementations:
						implementations.error ?? implementations.value?.length ?? 0,
					documentSymbols: names(symbols),
				};
			};
			// VS Code's TypeScript first, until it answers call hierarchy.
			const baseline = await poll(
				ask,
				(answer) =>
					Array.isArray(answer.callHierarchy) &&
					answer.callHierarchy.length > 0,
				TYPESCRIPT_MS,
			);
			report("script-baseline", { language: place.language, ...baseline });
			typescriptAnswered ||=
				Array.isArray(baseline.callHierarchy) &&
				baseline.callHierarchy.length > 0;
			const selectors: Record<string, vscode.DocumentSelector> = {
				language: { language: place.language },
				"file and language": { scheme: "file", language: place.language },
				// As a provider declared for Apex files only would be.
				"Apex files only": { scheme: "file", pattern: "**/*.{cls,trigger}" },
				// Scores 5, below TypeScript's own selector.
				"any language": "*",
			};
			for (const [selectorName, selector] of Object.entries(selectors)) {
				for (const behaviour of ["null", "empty", "throw", "answer"] as const) {
					const calls: Calls = {};
					const spec: Spec = { id: "T", rank: "high", behaviour };
					const registrations = FEATURES.map((feature) =>
						feature.register(spec, selector, calls),
					);
					try {
						report("script-case", {
							language: place.language,
							selector: selectorName,
							behaviour,
							...(await ask()),
							calls,
						});
					} finally {
						for (const registration of registrations) {
							registration.dispose();
						}
					}
				}
			}
		}
		assert.ok(typescriptAnswered, "VS Code's TypeScript never answered");
	});

	// What survives VS Code's conversion of hierarchy items: `detail`, `data`
	// and other fields, duplicates and order. Only the commands are observed;
	// how the peek and the sidebar render rows, and what a screen reader
	// announces, needs a real UI and is not observable here.
	test("records what hierarchy items keep through VS Code's commands", async () => {
		const document = await open(PLAIN);
		const at = (line: number) => new vscode.Range(line, 0, line, 5);
		type Extra = { data?: unknown; extra?: unknown };
		const make = (name: string, detail: string, range: vscode.Range) =>
			Object.assign(
				new vscode.CallHierarchyItem(
					vscode.SymbolKind.Method,
					name,
					detail,
					document.uri,
					range,
					range,
				),
				{ data: { v: 1, key: name }, extra: "kept?" },
			);
		const rootItem = make(`${MARK}-root`, "root detail", at(0));
		const received: Record<string, unknown> = {};
		const look = (method: string, item: vscode.CallHierarchyItem & Extra) => {
			received[method] = {
				sameObject: item === rootItem,
				detail: item.detail,
				data: item.data ?? null,
				extra: item.extra ?? null,
			};
		};
		// Not in line order, and two siblings with one URI and range.
		const incoming = [
			make("c-line-3", "possible: c", at(2)),
			make("a-line-1", "a detail", at(0)),
			make("dup-1", "first of two", at(1)),
			make("dup-2", "second of two", at(1)),
		];
		const calls = vscode.languages.registerCallHierarchyProvider(
			{ language: "plaintext" },
			{
				prepareCallHierarchy: () => [rootItem],
				provideCallHierarchyIncomingCalls: (item) => {
					look("incoming", item);
					return incoming.map(
						(from) => new vscode.CallHierarchyIncomingCall(from, [from.range]),
					);
				},
				provideCallHierarchyOutgoingCalls: (item) => {
					look("outgoing", item);
					return [
						new vscode.CallHierarchyOutgoingCall(
							make("callee", "runs an override at run time", at(2)),
							[at(0)],
						),
					];
				},
			},
		);
		const typeRoot = Object.assign(
			new vscode.TypeHierarchyItem(
				vscode.SymbolKind.Class,
				`${MARK}-type`,
				"implements Database.Batchable<SObject> (not in the workspace)",
				document.uri,
				at(0),
				at(0),
			),
			{ data: { v: 1 }, extra: "kept?" },
		);
		const types = vscode.languages.registerTypeHierarchyProvider(
			{ language: "plaintext" },
			{
				prepareTypeHierarchy: () => [typeRoot],
				provideTypeHierarchySupertypes: (
					item: vscode.TypeHierarchyItem & Extra,
				) => {
					received.supertypes = {
						sameObject: item === typeRoot,
						detail: item.detail,
						data: item.data ?? null,
						extra: item.extra ?? null,
					};
					return [
						new vscode.TypeHierarchyItem(
							vscode.SymbolKind.Class,
							"Base",
							"super detail",
							document.uri,
							at(1),
							at(1),
						),
					];
				},
				provideTypeHierarchySubtypes: () => [],
			},
		);
		const shown = (
			item: vscode.CallHierarchyItem | vscode.TypeHierarchyItem,
		) => ({
			name: item.name,
			detail: item.detail,
			line: item.range.start.line,
			data: (item as Extra).data ?? null,
			extra: (item as Extra).extra ?? null,
		});
		try {
			const position = new vscode.Position(0, 1);
			const prepared = await vscode.commands.executeCommand<
				vscode.CallHierarchyItem[]
			>("vscode.prepareCallHierarchy", document.uri, position);
			const first = prepared[0];
			const fromCalls = await vscode.commands.executeCommand<
				vscode.CallHierarchyIncomingCall[]
			>("vscode.provideIncomingCalls", first);
			const toCalls = await vscode.commands.executeCommand<
				vscode.CallHierarchyOutgoingCall[]
			>("vscode.provideOutgoingCalls", first);
			const typePrepared = await vscode.commands.executeCommand<
				vscode.TypeHierarchyItem[]
			>("vscode.prepareTypeHierarchy", document.uri, position);
			const supertypes = await vscode.commands.executeCommand<
				vscode.TypeHierarchyItem[]
			>("vscode.provideSupertypes", typePrepared[0]);
			report("items", {
				callPrepare: prepared.map(shown),
				incoming: fromCalls.map(({ from, fromRanges }) => ({
					...shown(from),
					fromRanges: fromRanges.map((range) => range.start.line),
				})),
				incomingOrderGiven: incoming.map(({ name }) => name),
				outgoing: toCalls.map(({ to }) => shown(to)),
				typePrepare: typePrepared.map(shown),
				supertypes: supertypes.map(shown),
				providerReceived: received,
			});
		} finally {
			calls.dispose();
			types.dispose();
		}
	});
});
