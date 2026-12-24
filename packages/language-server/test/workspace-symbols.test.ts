import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	type ApexWorkspaceSymbol,
	type ApexWorkspaceSymbols,
	normalizePath,
} from "@tatzeroko/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type SymbolInformation,
	SymbolKind,
	type WorkspaceSymbol,
} from "vscode-languageserver/node";
import { WORKSPACE_SYMBOL_LIMIT } from "../src/workspace/symbol-keys";
import {
	readSymbolData,
	resolveWorkspaceSymbol,
	toLocatedSymbols,
	type WorkspaceSymbolSource,
} from "../src/workspace-symbols";
import { type ProtocolSession, startProtocolSession } from "./protocol";

/** Longest wait for the server to index the workspace. */
const INDEX_MS = 10000;

const RESOLVING = {
	workspace: {
		symbol: { resolveSupport: { properties: ["location.range"] } },
	},
};

const SHAPES =
	"public class Shapes {\n\tpublic void draw(Integer times) {}\n}\n";
const UTIL_ALPHA = "public class Util {\n\tpublic void go() {}\n}\n";
const UTIL_BETA = "global class Util {\n\tglobal void go() {}\n}\n";

/** The position of the start of `needle` in `text`, in UTF-16 code units. */
const positionOf = (text: string, needle: string) => {
	const offset = text.indexOf(needle);
	expect(offset, needle).toBeGreaterThanOrEqual(0);
	const before = text.slice(0, offset).split("\n");
	return { line: before.length - 1, character: before.at(-1)?.length ?? 0 };
};

/** The range of the first `name` in `text`. */
const rangeOf = (text: string, name: string) => {
	const start = positionOf(text, name);
	return { start, end: { ...start, character: start.character + name.length } };
};

describe("workspace symbols over the protocol", () => {
	let base: string;
	let session: ProtocolSession;
	const alpha = () => path.join(base, "alpha/force-app/classes/Util.cls");
	const beta = () => path.join(base, "beta/force-app/classes/Util.cls");
	const shapes = () => path.join(base, "alpha/force-app/classes/Shapes.cls");
	const uriOf = (file: string) => pathToFileURL(file).href;
	/**
	 * The URI the server answers for a file: of its normalized path, as the
	 * engine keeps it, so that a Windows drive letter is lower case.
	 */
	const answeredUri = (file: string) => pathToFileURL(normalizePath(file)).href;

	const start = async (capabilities: object = RESOLVING) => {
		session = await startProtocolSession({
			workspaceFolders: [{ uri: pathToFileURL(base).href, name: "w" }],
			capabilities,
		});
		const end = Date.now() + INDEX_MS;
		while (Date.now() < end) {
			const status = await session.client.sendRequest<{ projects?: number }>(
				"tatzeroko/status",
			);
			if (status.projects === 2) {
				return;
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	};
	const ask = (query: string) =>
		session.client.sendRequest<WorkspaceSymbol[] | SymbolInformation[]>(
			"workspace/symbol",
			{ query },
		);
	const resolve = (symbol: WorkspaceSymbol) =>
		session.client.sendRequest<WorkspaceSymbol>(
			"workspaceSymbol/resolve",
			symbol,
		);
	/** Asks until the server's queued refresh of a file has been indexed. */
	const eventually = async <T>(
		read: () => Promise<T>,
		isDone: (value: T) => boolean,
	): Promise<T> => {
		const end = Date.now() + INDEX_MS;
		let value = await read();
		while (!isDone(value) && Date.now() < end) {
			await new Promise((wait) => setTimeout(wait, 50));
			value = await read();
		}
		return value;
	};

	beforeEach(() => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz-ws-")));
		for (const [project, namespace] of [
			["alpha", ""],
			["beta", "beta"],
		]) {
			fs.mkdirSync(path.join(base, project, "force-app/classes"), {
				recursive: true,
			});
			fs.writeFileSync(
				path.join(base, project, "sfdx-project.json"),
				JSON.stringify({
					packageDirectories: [{ path: "force-app" }],
					namespace,
				}),
			);
		}
		fs.writeFileSync(alpha(), UTIL_ALPHA);
		fs.writeFileSync(beta(), UTIL_BETA);
		fs.writeFileSync(shapes(), SHAPES);
	});

	afterEach(async () => {
		await session.stop();
		fs.rmSync(base, { recursive: true, force: true });
	});

	it("declares the provider with resolve, statically", async () => {
		await start();
		expect(session.capabilities).toMatchObject({
			workspaceSymbolProvider: { resolveProvider: true },
		});
	});

	it("lists every project's declarations without ranges, then resolves the chosen one", async () => {
		await start();
		const symbols = (await ask("Util")) as WorkspaceSymbol[];
		expect(
			symbols.map(({ name, kind, containerName, location }) => ({
				name,
				kind,
				containerName,
				location,
			})),
		).toEqual([
			{
				name: "Util",
				kind: SymbolKind.Class,
				containerName: undefined,
				location: { uri: answeredUri(alpha()) },
			},
			{
				name: "Util",
				kind: SymbolKind.Class,
				containerName: "beta",
				location: { uri: answeredUri(beta()) },
			},
		]);
		const resolved = await resolve(symbols[1]);
		expect(resolved.location).toEqual({
			uri: answeredUri(beta()),
			range: rangeOf(UTIL_BETA, "Util"),
		});

		const [go] = (await ask("go")) as WorkspaceSymbol[];
		expect([go.name, go.kind, go.containerName]).toEqual([
			"go",
			SymbolKind.Method,
			"Util",
		]);
		expect((await resolve(go)).location).toEqual({
			uri: answeredUri(alpha()),
			range: rangeOf(UTIL_ALPHA, "go"),
		});
	});

	it("resolves to the name where it is now, after an edit in the editor", async () => {
		await start();
		const [draw] = (await ask("draw")) as WorkspaceSymbol[];
		const edited = `// moved\n${SHAPES}`;
		await session.client.sendNotification("textDocument/didOpen", {
			textDocument: {
				uri: uriOf(shapes()),
				languageId: "apex",
				version: 1,
				text: edited,
			},
		});
		const resolved = await eventually(
			() => resolve(draw),
			(symbol) =>
				"range" in symbol.location && symbol.location.range.start.line === 2,
		);
		expect(resolved.location).toEqual({
			uri: answeredUri(shapes()),
			range: rangeOf(edited, "draw"),
		});
	});

	it("gives a symbol of a file changed on disk back without a range, and indexes the file again", async () => {
		await start();
		const [draw] = (await ask("draw")) as WorkspaceSymbol[];
		const changed = `\n\n${SHAPES}`;
		// No watcher tells the server: the engine still holds the old text.
		fs.writeFileSync(shapes(), changed);
		const stale = await resolve(draw);
		expect(stale.location).toEqual({ uri: answeredUri(shapes()) });
		const resolved = await eventually(
			() => resolve(draw),
			(symbol) => "range" in symbol.location,
		);
		expect(resolved.location).toEqual({
			uri: answeredUri(shapes()),
			range: rangeOf(changed, "draw"),
		});
	});

	it("gives a removed declaration and foreign data back unchanged", async () => {
		await start();
		const [draw] = (await ask("draw")) as WorkspaceSymbol[];
		await session.client.sendNotification("textDocument/didOpen", {
			textDocument: {
				uri: uriOf(shapes()),
				languageId: "apex",
				version: 1,
				text: "public class Shapes {}\n",
			},
		});
		expect(
			await eventually(
				() => ask("draw"),
				(symbols) => symbols.length === 0,
			),
		).toEqual([]);
		expect(await resolve(draw)).toEqual(draw);
		for (const data of [undefined, { v: 2, key: {} }, { v: 1, key: "x" }]) {
			const foreign = { ...draw, data };
			expect(await resolve(foreign)).toEqual(foreign);
		}
		// The engine still answers: no malformed key reached it.
		expect(((await ask("Util")) as WorkspaceSymbol[]).length).toBe(2);
	});

	it("gives ranges at once to a client that cannot resolve them", async () => {
		await start({});
		const symbols = (await ask("Util")) as SymbolInformation[];
		expect(
			symbols.map(({ name, containerName, location }) => ({
				name,
				containerName,
				location,
			})),
		).toEqual([
			{
				name: "Util",
				containerName: undefined,
				location: {
					uri: answeredUri(alpha()),
					range: rangeOf(UTIL_ALPHA, "Util"),
				},
			},
			{
				name: "Util",
				containerName: "beta",
				location: {
					uri: answeredUri(beta()),
					range: rangeOf(UTIL_BETA, "Util"),
				},
			},
		]);
	});

	it("leaves out the symbols of a file changed on disk for a client that cannot resolve them", async () => {
		await start({});
		fs.writeFileSync(shapes(), `\n${SHAPES}`);
		const first = (await ask("Shapes")) as SymbolInformation[];
		expect(first).toEqual([]);
		const later = await eventually(
			async () => (await ask("Shapes")) as SymbolInformation[],
			(symbols) => symbols.length > 0,
		);
		expect(later[0].location.range).toEqual(rangeOf(`\n${SHAPES}`, "Shapes"));
	});

	it("refuses a limit the engine cannot take, and keeps answering", async () => {
		await start();
		const service = session.context.state.service;
		for (const limit of [
			-1,
			1.5,
			Number.NaN,
			WORKSPACE_SYMBOL_LIMIT + 1,
			2 ** 32,
		]) {
			expect(
				() => service?.apexWorkspaceSymbols("Util", limit),
				String(limit),
			).toThrow(RangeError);
		}
		expect(service?.apexWorkspaceSymbols("Util", 0)?.items).toEqual([]);
		expect(((await ask("Util")) as WorkspaceSymbol[]).length).toBe(2);
	});

	// The engine fails on a question it cannot read, and the service would
	// stop it as broken: later questions would go unanswered until a rescan.
	it("refuses a key the engine cannot read, and keeps answering", async () => {
		await start();
		const service = session.context.state.service;
		const member = {
			kind: "method",
			name: "go",
			ordinal: 0,
			parameters: [],
		} as const;
		for (const key of [
			{
				file: alpha(),
				path: ["util"],
				member: { ...member, ordinal: 2 ** 32 },
			},
			{ file: alpha(), path: ["util"], member: { ...member, name: 5 } },
			{ file: alpha(), path: ["util"], member: { ...member, name: "\ud800" } },
			{ file: `${alpha()}\udc00`, path: ["util"] },
		]) {
			expect(
				() => service?.apexWorkspaceSymbol(key as never),
				JSON.stringify(key),
			).toThrow(TypeError);
		}
		expect(
			service?.apexWorkspaceSymbol({ file: alpha(), path: ["util"], member })
				?.name,
		).toBe("go");
		expect(((await ask("Util")) as WorkspaceSymbol[]).length).toBe(2);
	});

	it("reads a lone surrogate in the query as U+FFFD, and keeps answering", async () => {
		await start();
		expect(await ask("Ut\ud800")).toEqual([]);
		expect(await ask("\udc00")).toEqual([]);
		expect(((await ask("Util")) as WorkspaceSymbol[]).length).toBe(2);
	});

	it("answers at most the limit", async () => {
		const classes = path.join(base, "alpha/force-app/classes");
		for (let index = 0; index < WORKSPACE_SYMBOL_LIMIT + 20; index++) {
			fs.writeFileSync(
				path.join(classes, `Many${index}.cls`),
				`public class Many${index} {}\n`,
			);
		}
		await start();
		expect(await ask("Many")).toHaveLength(WORKSPACE_SYMBOL_LIMIT);
	});
});

/** A source over fixed answers, recording what the server asks of it. */
const fakeSource = (
	items: ReadonlyArray<ApexWorkspaceSymbol>,
	texts: ReadonlyMap<string, string>,
	held: ReadonlySet<string>,
) => {
	const refreshed: string[] = [];
	const reads: string[] = [];
	const answer: ApexWorkspaceSymbols = { items, complete: true };
	const source: WorkspaceSymbolSource = {
		apexWorkspaceSymbols: () => answer,
		apexWorkspaceSymbol: (key) =>
			items.find((item) => JSON.stringify(item.key) === JSON.stringify(key)),
		apexHoldsText: (file, text) => held.has(file) && texts.get(file) === text,
		readText: async (file) => {
			reads.push(file);
			return texts.get(file);
		},
		filesChanged: (paths) => refreshed.push(...paths),
	};
	return { source, answer, refreshed, reads };
};

const symbol = (file: string, name: string): ApexWorkspaceSymbol => ({
	key: { file, path: [name.toLowerCase()] },
	kind: "class",
	name,
	namespace: "",
	file,
	nameOffset: 13,
});

describe("workspace symbols, located", () => {
	const texts = new Map([
		["/w/A.cls", "public class A {}"],
		["/w/B.cls", "public class B {}"],
	]);

	it("drops a stale file's symbols and indexes it again", async () => {
		const { source, answer, refreshed } = fakeSource(
			[symbol("/w/A.cls", "A"), symbol("/w/B.cls", "B")],
			texts,
			new Set(["/w/A.cls"]),
		);
		const located = await toLocatedSymbols(source, "", answer, () => false);
		expect(located?.map(({ name }) => name)).toEqual(["A"]);
		expect(refreshed).toEqual(["/w/B.cls"]);
	});

	// An edit indexed while the files are read moves names: the ranges must
	// be those of the answer asked after the reads, in one turn with the
	// check that the engine holds each text.
	it("takes the ranges from the answer asked after the reads", async () => {
		const { source } = fakeSource([], texts, new Set(["/w/A.cls"]));
		const before = { ...symbol("/w/A.cls", "A"), nameOffset: 0 };
		let edited = false;
		const asked: WorkspaceSymbolSource = {
			...source,
			apexWorkspaceSymbols: () => ({
				items: [edited ? symbol("/w/A.cls", "A") : before],
				complete: true,
			}),
			readText: async (file) => {
				edited = true;
				return source.readText(file);
			},
		};
		const first: ApexWorkspaceSymbols = { items: [before], complete: true };
		const located = await toLocatedSymbols(asked, "A", first, () => false);
		expect(located?.map(({ location }) => location.range)).toEqual([
			{
				start: { line: 0, character: 13 },
				end: { line: 0, character: 14 },
			},
		]);
	});

	it("starts no more reads once cancelled", async () => {
		const many = new Map(
			Array.from({ length: 40 }, (_, index) => [
				`/w/C${index}.cls`,
				"public class C {}",
			]),
		);
		const { source, answer, reads } = fakeSource(
			[...many.keys()].map((file) => symbol(file, "C")),
			many,
			new Set(many.keys()),
		);
		const located = await toLocatedSymbols(
			source,
			"",
			answer,
			() => reads.length >= 3,
		);
		expect(located).toBeUndefined();
		expect(reads).toHaveLength(3);
	});

	it("answers nothing once cancelled during the reads", async () => {
		const { source, answer } = fakeSource(
			[symbol("/w/A.cls", "A")],
			texts,
			new Set(["/w/A.cls"]),
		);
		expect(await toLocatedSymbols(source, "", answer, () => true)).toBe(
			undefined,
		);
	});

	it("resolves nothing for a stale file", async () => {
		const { source, refreshed } = fakeSource(
			[symbol("/w/B.cls", "B")],
			texts,
			new Set(),
		);
		const unresolved: WorkspaceSymbol = {
			name: "B",
			kind: SymbolKind.Class,
			location: { uri: "file:///w/B.cls" },
			data: { v: 1, key: { file: "/w/B.cls", path: ["b"] } },
		};
		expect(
			await resolveWorkspaceSymbol(source, unresolved, () => false),
		).toEqual(unresolved);
		expect(refreshed).toEqual(["/w/B.cls"]);
	});

	it("resolves nothing once cancelled during the read", async () => {
		const { source } = fakeSource(
			[symbol("/w/A.cls", "A")],
			texts,
			new Set(["/w/A.cls"]),
		);
		const unresolved: WorkspaceSymbol = {
			name: "A",
			kind: SymbolKind.Class,
			location: { uri: "file:///w/A.cls" },
			data: { v: 1, key: { file: "/w/A.cls", path: ["a"] } },
		};
		expect(
			(await resolveWorkspaceSymbol(source, unresolved, () => false))?.location,
		).toHaveProperty("range");
		expect(
			await resolveWorkspaceSymbol(source, unresolved, () => true),
		).toBeUndefined();
	});
});

describe("workspace symbol data", () => {
	it("reads the keys the server writes", () => {
		// The largest ordinal and a surrogate pair are readable.
		expect(
			readSymbolData({
				v: 1,
				key: {
					file: "/w/😀.cls",
					path: ["c"],
					member: { kind: "field", name: "f", ordinal: 2 ** 32 - 1 },
				},
			})?.member?.ordinal,
		).toBe(2 ** 32 - 1);
		const key = {
			file: "/w/C.cls",
			path: ["c"],
			member: {
				kind: "method",
				name: "m",
				ordinal: 0,
				parameters: ["Integer"],
			},
		};
		expect(readSymbolData({ v: 1, key })).toEqual(key);
		expect(
			readSymbolData({ v: 1, key: { file: "/w/C.cls", path: ["c"] } }),
		).toEqual({ file: "/w/C.cls", path: ["c"] });
	});

	it("refuses anything else", () => {
		const member = { kind: "method", name: "m", ordinal: 0 };
		for (const data of [
			null,
			"x",
			{ key: { file: "/w/C.cls", path: ["c"] } },
			{ v: 1, key: { file: 1, path: ["c"] } },
			{ v: 1, key: { file: "/w/C.cls", path: [] } },
			{ v: 1, key: { file: "/w/C.cls", path: [1] } },
			{ v: 1, key: { file: "/w/C.cls", path: ["c"], member: "m" } },
			{
				v: 1,
				key: {
					file: "/w/C.cls",
					path: ["c"],
					member: { ...member, kind: "x" },
				},
			},
			{
				v: 1,
				key: {
					file: "/w/C.cls",
					path: ["c"],
					member: { ...member, ordinal: -1 },
				},
			},
			{
				v: 1,
				key: {
					file: "/w/C.cls",
					path: ["c"],
					member: { ...member, ordinal: 0.5 },
				},
			},
			{
				v: 1,
				key: {
					file: "/w/C.cls",
					path: ["c"],
					member: { ...member, parameters: [1] },
				},
			},
			// The engine reads an ordinal as a u32, and fails on one past it.
			{
				v: 1,
				key: {
					file: "/w/C.cls",
					path: ["c"],
					member: { ...member, ordinal: 2 ** 32 },
				},
			},
			{
				v: 1,
				key: { file: "/w/C.cls", path: ["c"], member: { ...member, name: 5 } },
			},
			// The engine's JSON reader refuses a lone surrogate's escape.
			{ v: 1, key: { file: "/w/C\ud800.cls", path: ["c"] } },
			{ v: 1, key: { file: "/w/C.cls", path: ["\udc00"] } },
			{
				v: 1,
				key: {
					file: "/w/C.cls",
					path: ["c"],
					member: { ...member, name: "m\ud800" },
				},
			},
			{
				v: 1,
				key: {
					file: "/w/C.cls",
					path: ["c"],
					member: { ...member, parameters: ["\udc00"] },
				},
			},
		]) {
			expect(readSymbolData(data), JSON.stringify(data)).toBeUndefined();
		}
	});
});
