import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type DocumentSymbol,
	LSPErrorCodes,
	type Range,
	ResponseError,
	type SymbolInformation,
	SymbolKind,
} from "vscode-languageserver/node";
import { decorateLanguageHandlers } from "../src/handlers";
import { shouldAnswerApexDocumentSymbols } from "../src/routing";
import { type ProtocolSession, startProtocolSession } from "./protocol";

/** Longest wait for the server to index the workspace. */
const INDEX_MS = 10000;

const OUTER = `/** Not part of the declaration. */
@IsTest
public class Outer {
	private Integer first, second = 2;
	public String label { get; set; }
	public Outer() {}
	@IsTest
	static void check(Integer count, List<String> names) {}
	public class Inner {
		void ping() {}
	}
	public interface Port {
		void open();
	}
	public enum Mode { ON, OFF }
}
`;
const TRIGGER = "trigger AccountTrigger on Account (before insert) {\n}\n";
const NESTED = {
	textDocument: { documentSymbol: { hierarchicalDocumentSymbolSupport: true } },
};

/** The position of the start of `needle` in `text`, in UTF-16 code units. */
const positionOf = (text: string, needle: string, from = 0) => {
	const offset = text.indexOf(needle, from);
	expect(offset, needle).toBeGreaterThanOrEqual(0);
	const before = text.slice(0, offset).split("\n");
	return { line: before.length - 1, character: before.at(-1)?.length ?? 0 };
};

const contains = (outer: Range, inner: Range) => {
	const isBefore = (left: Range["start"], right: Range["start"]): boolean =>
		left.line < right.line ||
		(left.line === right.line && left.character <= right.character);
	return isBefore(outer.start, inner.start) && isBefore(inner.end, outer.end);
};

/** SymbolKind's names by value, for readable failures. */
const KIND_NAMES = Object.fromEntries(
	Object.entries(SymbolKind).map(([name, value]) => [value, name]),
);

const lines = (symbols: ReadonlyArray<DocumentSymbol>, depth = 0): string[] =>
	symbols.flatMap((symbol) => [
		`${"  ".repeat(depth)}${KIND_NAMES[symbol.kind]} ${symbol.name}${symbol.detail ? ` ${symbol.detail}` : ""}`,
		...lines(symbol.children ?? [], depth + 1),
	]);

const everySymbol = (
	symbols: ReadonlyArray<DocumentSymbol>,
): DocumentSymbol[] =>
	symbols.flatMap((symbol) => [symbol, ...everySymbol(symbol.children ?? [])]);

describe("whether Tatzeroko answers Apex document symbols", () => {
	it("answers without Salesforce's Apex extension, whatever its setting says", () => {
		for (const salesforceApex of ["absent", undefined] as const) {
			for (const salesforceDocumentSymbols of [
				"enabled",
				"disabled",
				undefined,
			] as const) {
				expect(
					shouldAnswerApexDocumentSymbols({
						salesforceApex,
						salesforceDocumentSymbols,
					}),
				).toBe(true);
			}
		}
	});

	it("leaves the outline to Salesforce's extension only when its setting is enabled", () => {
		expect(
			shouldAnswerApexDocumentSymbols({
				salesforceApex: "present",
				salesforceDocumentSymbols: "disabled",
			}),
		).toBe(true);
		expect(shouldAnswerApexDocumentSymbols({ salesforceApex: "present" })).toBe(
			true,
		);
		expect(
			shouldAnswerApexDocumentSymbols({
				salesforceApex: "present",
				salesforceDocumentSymbols: "enabled",
			}),
		).toBe(false);
		expect(
			shouldAnswerApexDocumentSymbols({
				apexDocumentSymbols: "auto",
				salesforceApex: "present",
				salesforceDocumentSymbols: "enabled",
			}),
		).toBe(false);
	});

	// Its server registers an outline whatever any setting says (the
	// `salesforce-language-server` suite).
	it("leaves the outline to Salesforce's Apex language server when it is there", () => {
		for (const salesforceApex of ["present", "absent", undefined] as const) {
			expect(
				shouldAnswerApexDocumentSymbols({
					salesforceApex,
					salesforceDocumentSymbols: "disabled",
					salesforceApexLanguageServer: "present",
				}),
			).toBe(false);
		}
		expect(
			shouldAnswerApexDocumentSymbols({
				apexDocumentSymbols: "always",
				salesforceApexLanguageServer: "present",
			}),
		).toBe(true);
		expect(
			shouldAnswerApexDocumentSymbols({
				salesforceApexLanguageServer: "absent",
			}),
		).toBe(true);
	});

	it("follows always and off whatever Salesforce's state", () => {
		for (const salesforceApex of ["present", "absent", undefined] as const) {
			for (const salesforceDocumentSymbols of [
				"enabled",
				"disabled",
				undefined,
			] as const) {
				const state = { salesforceApex, salesforceDocumentSymbols };
				expect(
					shouldAnswerApexDocumentSymbols({
						...state,
						apexDocumentSymbols: "always",
					}),
				).toBe(true);
				expect(
					shouldAnswerApexDocumentSymbols({
						...state,
						apexDocumentSymbols: "off",
					}),
				).toBe(false);
			}
		}
	});
});

describe("document symbols over the protocol", () => {
	let base: string;
	let session: ProtocolSession;
	const outer = () => path.join(base, "src/classes/Outer.cls");
	const trigger = () => path.join(base, "src/triggers/AccountTrigger.trigger");
	const uriOf = (file: string) => pathToFileURL(file).href;

	const waitForIndex = async () => {
		const end = Date.now() + INDEX_MS;
		while (Date.now() < end) {
			const status = await session.client.sendRequest<{ projects?: number }>(
				"tatzeroko/status",
			);
			if (status.projects === 1) {
				return;
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	};
	const start = async (
		initializationOptions: Record<string, unknown> = {},
		capabilities: object = NESTED,
	) => {
		session = await startProtocolSession({
			workspaceFolders: [{ uri: pathToFileURL(base).href, name: "w" }],
			initializationOptions,
			capabilities,
		});
		await waitForIndex();
	};
	const open = (file: string, text: string, languageId = "apex") =>
		session.client.sendNotification("textDocument/didOpen", {
			textDocument: { uri: uriOf(file), languageId, version: 1, text },
		});
	const symbolsOf = (file: string) =>
		session.client.sendRequest<DocumentSymbol[] | SymbolInformation[] | null>(
			"textDocument/documentSymbol",
			{ textDocument: { uri: uriOf(file) } },
		);
	const nestedSymbolsOf = async (file: string) =>
		(await symbolsOf(file)) as DocumentSymbol[] | null;

	beforeEach(() => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz-ds-")));
		fs.mkdirSync(path.join(base, "src/classes"), { recursive: true });
		fs.mkdirSync(path.join(base, "src/triggers"), { recursive: true });
		fs.writeFileSync(
			path.join(base, "sfdx-project.json"),
			'{"packageDirectories":[{"path":"src"}]}',
		);
		fs.writeFileSync(outer(), OUTER);
		fs.writeFileSync(trigger(), TRIGGER);
	});

	afterEach(async () => {
		await session.stop();
		fs.rmSync(base, { recursive: true, force: true });
	});

	it("gives kinds, nesting and details from the syntax", async () => {
		await start();
		await open(outer(), OUTER);
		const symbols = await nestedSymbolsOf(outer());
		expect(lines(symbols ?? [])).toEqual([
			"Class Outer @IsTest",
			"  Field first",
			"  Field second",
			"  Property label",
			"  Constructor Outer ()",
			"  Method check (Integer, List<String>) @IsTest",
			"  Class Inner",
			"    Method ping ()",
			"  Interface Port",
			"    Method open ()",
			"  Enum Mode",
			"    EnumMember ON",
			"    EnumMember OFF",
		]);
	});

	it("ranges the declaration from its annotation, and selects the name", async () => {
		await start();
		await open(outer(), OUTER);
		const [outerClass] = (await nestedSymbolsOf(outer())) ?? [];
		expect(outerClass.range.start).toEqual(positionOf(OUTER, "@IsTest"));
		// To the class's closing brace, on the last line.
		expect(outerClass.range.end).toEqual({
			line: OUTER.split("\n").length - 2,
			character: 1,
		});
		expect(outerClass.selectionRange).toEqual({
			start: positionOf(OUTER, "Outer {"),
			end: { ...positionOf(OUTER, "Outer {"), character: 18 },
		});
		for (const symbol of everySymbol([outerClass])) {
			expect(contains(symbol.range, symbol.selectionRange), symbol.name).toBe(
				true,
			);
			for (const child of symbol.children ?? []) {
				expect(contains(symbol.range, child.range), child.name).toBe(true);
			}
		}
		const check = outerClass.children?.find(({ name }) => name === "check");
		expect(check?.range.start).toEqual(positionOf(OUTER, "@IsTest\n\tstatic"));
	});

	it("gives a trigger as an event on its object", async () => {
		await start();
		await open(trigger(), TRIGGER);
		const symbols = await nestedSymbolsOf(trigger());
		expect(lines(symbols ?? [])).toEqual(["Event AccountTrigger Account"]);
		expect(symbols?.[0].selectionRange.start).toEqual({
			line: 0,
			character: 8,
		});
	});

	it("counts positions in UTF-16 after a character outside the BMP", async () => {
		const text = "public class Wide {\n\tString s = '😀'; void after() {}\n}\n";
		await start();
		await open(outer(), text);
		const [wide] = (await nestedSymbolsOf(outer())) ?? [];
		const after = wide.children?.find(({ name }) => name === "after");
		// The emoji is two code units: `after` starts at 23, not 22.
		expect(after?.selectionRange).toEqual({
			start: { line: 1, character: 23 },
			end: { line: 1, character: 28 },
		});
		expect(after?.range.start).toEqual({ line: 1, character: 18 });
	});

	it("answers from the open document after edits, and marks an unfinished method", async () => {
		await start();
		await open(outer(), OUTER);
		const original = await nestedSymbolsOf(outer());
		// Typing a parameter list before another member, as an editor sends
		// it: the list stops where the member starts, which stays outlined.
		const at = positionOf(OUTER, "\tpublic enum Mode");
		const typed = "\tvoid typed(Integer a, String\n";
		await session.client.sendNotification("textDocument/didChange", {
			textDocument: { uri: uriOf(outer()), version: 2 },
			contentChanges: [{ range: { start: at, end: at }, text: typed }],
		});
		const edited = await nestedSymbolsOf(outer());
		const methods = lines(edited ?? []).filter((line) =>
			line.includes("typed"),
		);
		expect(methods).toEqual(["  Method typed (Integer…"]);
		expect(lines(edited ?? []).slice(-3)).toEqual([
			"  Enum Mode",
			"    EnumMember ON",
			"    EnumMember OFF",
		]);
		const typedMethod = edited?.[0].children?.find(
			({ name }) => name === "typed",
		);
		expect(typedMethod?.selectionRange.start).toEqual({
			line: at.line,
			character: 6,
		});

		// Removing it again gives the first outline, ranges and all.
		await session.client.sendNotification("textDocument/didChange", {
			textDocument: { uri: uriOf(outer()), version: 3 },
			contentChanges: [
				{
					range: { start: at, end: { line: at.line + 1, character: 0 } },
					text: "",
				},
			],
		});
		const restored = await nestedSymbolsOf(outer());
		expect(restored).toEqual(original);
	});

	it("gives an empty outline for a file that declares nothing, and none outside Apex", async () => {
		await start();
		await open(outer(), "// nothing here\n");
		expect(await symbolsOf(outer())).toEqual([]);
		const script = path.join(base, "src/lwc/c/c.js");
		await open(script, "export default class C {}\n", "javascript");
		expect(await symbolsOf(script)).toBeNull();
	});

	it("follows the setting and Salesforce's state", async () => {
		await start({ apexDocumentSymbols: "off" });
		await open(outer(), OUTER);
		expect(await symbolsOf(outer())).toBeNull();
		await session.client.sendNotification("tatzeroko/settings", {
			apexDocumentSymbols: "auto",
			salesforceApex: "present",
			salesforceDocumentSymbols: "enabled",
		});
		expect(await symbolsOf(outer())).toBeNull();
		await session.client.sendNotification("tatzeroko/settings", {
			apexDocumentSymbols: "auto",
			salesforceApex: "present",
			salesforceDocumentSymbols: "disabled",
		});
		expect(await symbolsOf(outer())).toHaveLength(1);
		await session.client.sendNotification("tatzeroko/settings", {
			apexDocumentSymbols: "always",
			salesforceApex: "present",
			salesforceDocumentSymbols: "enabled",
		});
		expect(await symbolsOf(outer())).toHaveLength(1);
	});

	it("gives flat symbol information to a client without nested symbols", async () => {
		await start({}, {});
		await open(trigger(), TRIGGER);
		await open(outer(), OUTER);
		expect(await symbolsOf(trigger())).toEqual([
			{
				name: "AccountTrigger",
				kind: SymbolKind.Event,
				location: {
					uri: uriOf(trigger()),
					range: {
						start: { line: 0, character: 0 },
						end: { line: 1, character: 1 },
					},
				},
			},
		]);
		const flat = (await symbolsOf(outer())) as SymbolInformation[];
		expect(
			flat.map(({ name, containerName }) => `${containerName ?? ""}/${name}`),
		).toEqual([
			"/Outer",
			"Outer/first",
			"Outer/second",
			"Outer/label",
			"Outer/Outer",
			"Outer/check",
			"Outer/Inner",
			"Inner/ping",
			"Outer/Port",
			"Port/open",
			"Outer/Mode",
			"Mode/ON",
			"Mode/OFF",
		]);
	});

	it("declares the capability statically without dynamic registration", async () => {
		await start();
		expect(session.capabilities).toMatchObject({
			documentSymbolProvider: { label: "Tatzeroko" },
		});
	});

	it("registers for Apex files after the first scan, while it answers them, when the client registers dynamically", async () => {
		const registrations: Array<{ id: string; method: string }> = [];
		const unregistrations: Array<{ id: string; method: string }> = [];
		session = await startProtocolSession({
			workspaceFolders: [{ uri: pathToFileURL(base).href, name: "w" }],
			capabilities: {
				textDocument: {
					documentSymbol: {
						dynamicRegistration: true,
						hierarchicalDocumentSymbolSupport: true,
					},
				},
			},
			prepare: (client) => {
				client.onRequest(
					"client/registerCapability",
					({
						registrations: added,
					}: {
						registrations: typeof registrations;
					}) => {
						registrations.push(...added);
					},
				);
				client.onRequest(
					"client/unregisterCapability",
					({
						unregisterations: removed,
					}: {
						unregisterations: typeof unregistrations;
					}) => {
						unregistrations.push(...removed);
					},
				);
			},
		});
		expect(session.capabilities).not.toHaveProperty("documentSymbolProvider");
		await waitForIndex();
		await open(outer(), OUTER);
		expect(await nestedSymbolsOf(outer())).toHaveLength(1);
		expect(registrations).toEqual([
			{
				id: expect.any(String),
				method: "textDocument/documentSymbol",
				registerOptions: {
					documentSelector: [{ scheme: "file", pattern: "**/*.{cls,trigger}" }],
					label: "Tatzeroko",
				},
			},
		]);

		// Left to Salesforce's outline: unregistered, so that VS Code drops the
		// outline it keeps; answering again: registered again.
		const settle = async (done: () => boolean) => {
			const end = Date.now() + INDEX_MS;
			while (!done() && Date.now() < end) {
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
		};
		await session.client.sendNotification("tatzeroko/settings", {
			salesforceApex: "present",
			salesforceDocumentSymbols: "enabled",
		});
		await settle(() => unregistrations.length > 0);
		expect(unregistrations).toEqual([
			{ id: registrations[0].id, method: "textDocument/documentSymbol" },
		]);
		await session.client.sendNotification("tatzeroko/settings", {
			apexDocumentSymbols: "always",
			salesforceApex: "present",
			salesforceDocumentSymbols: "enabled",
		});
		await settle(() => registrations.length > 1);
		expect(registrations).toHaveLength(2);
		expect(unregistrations).toHaveLength(1);
	});

	it("answers a cancelled request with a cancellation, before and after the engine", async () => {
		await start();
		await open(outer(), OUTER);
		// The handler itself, as the connection calls it: over the in-memory
		// streams a cancellation may arrive after the request is handled.
		let handler:
			| ((
					params: unknown,
					token: { isCancellationRequested: boolean },
			  ) => unknown)
			| undefined;
		decorateLanguageHandlers({
			...session.context,
			connection: new Proxy(session.context.connection, {
				get: (target, property, receiver) =>
					property === "onDocumentSymbol"
						? (registered: typeof handler) => {
								handler = registered;
							}
						: Reflect.get(target, property, receiver),
			}),
		});
		// A request over the stream is handled after `didOpen`: the document is open.
		expect(await symbolsOf(outer())).toHaveLength(1);
		const params = { textDocument: { uri: uriOf(outer()) } };
		expect(handler?.(params, { isCancellationRequested: false })).toHaveLength(
			1,
		);

		const isCancelled = (answer: unknown) =>
			answer instanceof ResponseError &&
			answer.code === LSPErrorCodes.RequestCancelled;
		expect(
			isCancelled(handler?.(params, { isCancellationRequested: true })),
		).toBe(true);
		// A token that turns cancelled between its reads before and after the
		// engine. The default strategy cannot do this within one turn; one that
		// cancels during the call could.
		let reads = 0;
		const cancelledDuring = {
			get isCancellationRequested() {
				reads++;
				return reads > 1;
			},
		};
		expect(isCancelled(handler?.(params, cancelledDuring))).toBe(true);
		expect(reads).toBe(2);
	});
});
