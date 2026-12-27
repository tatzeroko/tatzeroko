// The merge rules of docs/native-typescript.md, by their identifiers, without
// TypeScript 7: its report and the server's typed one are given.
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import type { LanguageClient } from "vscode-languageclient/node";
import { correctDiagnostics } from "../../native-typescript/diagnostics";
import type { HelperRequests } from "../../native-typescript/helper-requests";
import { decorateNativeTypeScript } from "../../native-typescript/index";
import type { ProjectTypings, TypingsState } from "../../typings";

const MODULE = "@salesforce/apex/A.b";
const TEXT = [
	`import b from "${MODULE}";`,
	'import c from "@salesforce/apex/Gone.x";',
	"b();",
].join("\n");

const at = (line: number, start: number, end: number) => ({
	start: { line, character: start },
	end: { line, character: end },
});
/** The quoted module name on the first line, and on the second. */
const DECLARED = at(0, 14, 14 + MODULE.length + 2);
const UNDECLARED = at(1, 14, 39);
const CALL = at(2, 0, 3);

type Item = {
	readonly code: number;
	readonly range: ReturnType<typeof at>;
	readonly message: string;
};

const item = (code: number, range = CALL, message = "from TypeScript 7") => ({
	code,
	range,
	message,
	severity: 1,
	source: "ts",
});
/** As the server answers: a severity by name and no source. */
const typed = (code: number, range = CALL, severity = "error") => ({
	code,
	range,
	message: "typed",
	severity,
});

suite("TypeScript 7 diagnostic correction rules", () => {
	let folder: string;
	let document: vscode.TextDocument;
	let projects: ProjectTypings[];

	suiteSetup(async () => {
		folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz-dx-")));
		const file = path.join(folder, "probe.js");
		fs.writeFileSync(file, TEXT);
		document = await vscode.workspace.openTextDocument(file);
		projects = [
			{ root: folder.replace(/\\/g, "/"), modules: { [MODULE]: "d.ts" } },
		];
	});

	suiteTeardown(() => {
		fs.rmSync(folder, { recursive: true, force: true });
	});

	/** Corrects `items` where the server answers `answer`, after `during`. */
	const correct = async (
		items: unknown[],
		answer: unknown[] | null,
		options: {
			during?: () => Thenable<unknown>;
			uri?: string;
			requests?: string[];
		} = {},
	) => {
		const helpers: HelperRequests = {
			send: async <T>(method: string) => {
				options.requests?.push(method);
				await options.during?.();
				return answer as T | null;
			},
		};
		const result = { kind: "full", items: items as Item[] };
		const corrected = (await correctDiagnostics(helpers, projects, result, {
			textDocument: { uri: options.uri ?? document.uri.toString() },
		})) as typeof result;
		return { result, corrected };
	};

	test("B1, T1: a report without items or a URI passes through, unasked", async () => {
		const requests: string[] = [];
		const helpers: HelperRequests = {
			send: async <T>(method: string) => {
				requests.push(method);
				return [] as T;
			},
		};
		const unchanged = { kind: "unchanged", resultId: "1" };
		const uri = document.uri.toString();
		assert.strictEqual(
			await correctDiagnostics(helpers, projects, unchanged, {
				textDocument: { uri },
			}),
			unchanged,
		);
		const full = { kind: "full", items: [item(2307, DECLARED)] };
		assert.strictEqual(
			await correctDiagnostics(helpers, projects, full, {}),
			full,
		);
		assert.deepStrictEqual(requests, []);
	});

	test("B2, X1, I1: other errors are kept, the report being the same object", async () => {
		const { result, corrected } = await correct([item(2339)], []);
		assert.strictEqual(corrected, result);
	});

	test("B3, P1, P3: an empty report gains the typed diagnostics, rebuilt", async () => {
		const requests: string[] = [];
		const { corrected } = await correct(
			[],
			[
				{ ...typed(2339, CALL, "warning"), tags: [1] },
				typed(1, CALL, "information"),
				typed(2, CALL, "hint"),
				typed(3, CALL, "something else"),
			],
			{ requests },
		);
		assert.deepStrictEqual(requests, ["tatzeroko/diagnostics"]);
		assert.deepStrictEqual(corrected.items, [
			{ code: 2339, message: "typed", range: CALL, severity: 2, source: "ts" },
			{ code: 1, message: "typed", range: CALL, severity: 3, source: "ts" },
			{ code: 2, message: "typed", range: CALL, severity: 4, source: "ts" },
			{ code: 3, message: "typed", range: CALL, severity: 1, source: "ts" },
		]);
	});

	test("M1, M2: only unresolved-module codes at a declared module go", async () => {
		const kept = [
			item(2307, UNDECLARED),
			item(2792, UNDECLARED),
			item(2305, DECLARED),
		];
		const { corrected } = await correct(
			[
				item(2307, DECLARED),
				item(2792, DECLARED),
				item(7016, DECLARED),
				...kept,
			],
			[],
		);
		assert.deepStrictEqual(corrected.items, kept);
	});

	test("M2, X9: the range is the module name, quoted or not, and nothing else", async () => {
		const inner = at(
			0,
			DECLARED.start.character + 1,
			DECLARED.end.character - 1,
		);
		const wider = at(0, DECLARED.start.character - 1, DECLARED.end.character);
		const { corrected } = await correct(
			[item(2307, inner), item(2307, wider)],
			[],
		);
		assert.deepStrictEqual(corrected.items, [item(2307, wider)]);
	});

	test("M3, M4: without a project or an open document nothing is removed", async () => {
		const unopened = path.join(folder, "closed.js");
		fs.writeFileSync(unopened, TEXT);
		const closed = await correct([item(2307, DECLARED)], [], {
			uri: vscode.Uri.file(unopened).toString(),
		});
		assert.strictEqual(closed.corrected, closed.result);

		const all = projects;
		projects = [{ root: `${folder}/elsewhere`, modules: all[0].modules }];
		try {
			const outside = await correct([item(2307, DECLARED)], []);
			assert.strictEqual(outside.corrected, outside.result);
		} finally {
			projects = all;
		}
	});

	test("M3: the deepest project decides", async () => {
		const all = projects;
		const root = folder.replace(/\\/g, "/");
		projects = [
			{ root: path.dirname(root), modules: all[0].modules },
			{ root, modules: {} },
		];
		try {
			const { result, corrected } = await correct([item(2307, DECLARED)], []);
			assert.strictEqual(corrected, result);
		} finally {
			projects = all;
		}
	});

	test("M5, T2, V4, X5: without a typed report only module errors go", async () => {
		const { corrected } = await correct(
			[item(2307, DECLARED), item(2578)],
			null,
		);
		assert.deepStrictEqual(corrected.items, [item(2578)]);
	});

	test("M6, P2: a removed item does not block its typed counterpart", async () => {
		const { corrected } = await correct(
			[item(2307, DECLARED)],
			[typed(2307, DECLARED)],
		);
		assert.deepStrictEqual(
			corrected.items.map(({ code, message }) => [code, message]),
			[[2307, "typed"]],
		);
	});

	test("U1, U2, U3, U4: the typed report judges an unused directive by code and range", async () => {
		const unused = item(2578);
		const confirmed = await correct([unused], [typed(2578)]);
		assert.strictEqual(confirmed.corrected, confirmed.result);
		const elsewhere = await correct([unused], [typed(2578, at(0, 0, 1))]);
		assert.deepStrictEqual(
			elsewhere.corrected.items.map(({ range }) => range),
			[at(0, 0, 1)],
		);
		assert.deepStrictEqual((await correct([unused], [])).corrected.items, []);
		const unanswered = await correct([unused], null);
		assert.strictEqual(unanswered.corrected, unanswered.result);
	});

	test("A1, A2, A3: an implicit any goes only for a typed parameter beside a declared import", async () => {
		const implicit = [
			item(7006, at(2, 0, 1)),
			item(7031, at(2, 2, 3)),
			item(7019, at(2, 0, 3)),
		];
		const items = [item(2307, DECLARED), ...implicit];
		const corrected = async (
			reported: unknown[],
			isTyped: boolean[] | null,
			asked: unknown[] = [],
			during?: () => Thenable<unknown>,
		) => {
			const helpers: HelperRequests = {
				send: async <T>(method: string, params: unknown) => {
					if (method !== "tatzeroko/typedParameters") {
						return [] as T;
					}
					asked.push((params as { positions: unknown }).positions);
					await during?.();
					return isTyped as T;
				},
			};
			const report = (await correctDiagnostics(
				helpers,
				projects,
				{ items: reported },
				{ textDocument: { uri: document.uri.toString() } },
			)) as { items: unknown[] };
			return report.items;
		};

		const asked: unknown[] = [];
		assert.deepStrictEqual(await corrected(items, [true, false, true], asked), [
			implicit[1],
		]);
		// A rest parameter is asked about inside its name, past the `...`.
		assert.deepStrictEqual(asked, [
			[implicit[0].range.start, implicit[1].range.start, at(2, 2, 3).start],
		]);
		// Unknown, or no declared module's error: kept, the latter unasked.
		assert.deepStrictEqual(await corrected(items, null), implicit);
		asked.length = 0;
		assert.deepStrictEqual(
			await corrected(implicit, [true, true, true], asked),
			implicit,
		);
		assert.deepStrictEqual(asked, []);
		// Edited while the server looked: kept.
		const edit = () => {
			const change = new vscode.WorkspaceEdit();
			change.insert(document.uri, new vscode.Position(2, 4), " ");
			return vscode.workspace.applyEdit(change);
		};
		assert.deepStrictEqual(
			await corrected(items, [true, true, true], [], edit),
			implicit,
		);
		await vscode.commands.executeCommand("workbench.action.files.revert");
	});

	test("P2, X12: an item TypeScript 7 reported is not added again, whatever its message", async () => {
		const { result, corrected } = await correct([item(2339)], [typed(2339)]);
		assert.strictEqual(corrected, result);
	});

	test("P4, P5: TypeScript 7's items first, then the typed ones, duplicates and all", async () => {
		const { corrected } = await correct(
			[item(1), item(2)],
			[typed(4), typed(3), typed(3)],
		);
		assert.deepStrictEqual(
			corrected.items.map(({ code }) => code),
			[1, 2, 4, 3, 3],
		);
	});

	test("V1, V2, V3, X4: a document edited meanwhile gains nothing and keeps its directive verdict", async () => {
		const edit = () => {
			const change = new vscode.WorkspaceEdit();
			change.insert(document.uri, new vscode.Position(2, 4), " ");
			return vscode.workspace.applyEdit(change);
		};
		const { corrected } = await correct(
			[item(2307, DECLARED), item(2578)],
			[typed(2339)],
			{ during: edit },
		);
		assert.deepStrictEqual(corrected.items, [item(2578)]);
		await vscode.commands.executeCommand("workbench.action.files.revert");
	});

	test("N3, N4: a method the preview refuses is skipped, the others only answer requests", () => {
		const registered: string[] = [];
		const subscriptions: vscode.Disposable[] = [];
		decorateNativeTypeScript(
			{
				registerLspMiddleware: (method) => {
					if (method === "textDocument/hover") {
						throw new Error("no such method");
					}
					registered.push(method);
					return new vscode.Disposable(() => {});
				},
			},
			// N4: registering sends the server nothing; a correction starts only
			// when TypeScript 7 asks.
			{
				sendRequest: () => assert.fail("sent without a request"),
				sendNotification: () => assert.fail("sent without a request"),
			} as unknown as LanguageClient,
			{ projects: [] } as unknown as TypingsState,
			{ appendLine: () => {} } as unknown as vscode.OutputChannel,
			subscriptions,
		);
		assert.deepStrictEqual(registered, [
			"textDocument/definition",
			"textDocument/completion",
			"textDocument/diagnostic",
		]);
		assert.strictEqual(subscriptions.length, 3);
	});
});
