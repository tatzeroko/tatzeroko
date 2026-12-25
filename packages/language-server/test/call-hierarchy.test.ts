import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	type ApexCallsFrom,
	type ApexItem,
	type ApexItemsAt,
	normalizePath,
} from "@tatzeroko/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type CallHierarchyItem,
	type CallHierarchyOutgoingCall,
	LSPErrorCodes,
	ResponseError,
	SymbolKind,
} from "vscode-languageserver/node";
import {
	type CallHierarchySource,
	outgoingCalls,
	prepareCallHierarchy,
} from "../src/call-hierarchy";
import { type ProtocolSession, startProtocolSession } from "./protocol";

/** Longest wait for the server to index the workspace. */
const INDEX_MS = 10000;

const GREETER = "public interface Greeter {\n\tString greet();\n}\n";
const ENGLISH =
	"public class English implements Greeter {\n\tpublic String greet() {\n\t\treturn 'hello';\n\t}\n}\n";
const FRENCH =
	"public class French implements Greeter {\n\tpublic String greet() {\n\t\treturn 'bonjour';\n\t}\n}\n";
const SHOUT =
	"public class Shout {\n\tpublic static String loud(String text) {\n\t\treturn text;\n\t}\n\tpublic static String twice(String text) {\n\t\treturn loud(loud(text));\n\t}\n}\n";
const CALLER = `public class Caller {
	public static void run(Greeter greeter, English english) {
		String a = greeter.greet();
		String b = Shout.loud(a);
		String c = english.greet();
		Missing missing;
		missing.go();
		System.debug(a.trim());
	}
	public void blank() {}
	public Caller() {
		blank();
	}
}
`;
const TRIGGER =
	"trigger AccountTrigger on Account (before insert) {\n\tShout.loud('x');\n}\n";
const UTIL = "global virtual class Util {\n\tpublic void work() {}\n}\n";

/** The position of the start of `needle` in `text`, in UTF-16 code units. */
const positionOf = (text: string, needle: string, from = 0) => {
	const offset = text.indexOf(needle, from);
	expect(offset, needle).toBeGreaterThanOrEqual(0);
	const before = text.slice(0, offset).split("\n");
	return { line: before.length - 1, character: before.at(-1)?.length ?? 0 };
};

/** The range of `needle` in `text`, from the `nth` occurrence. */
const rangeOf = (text: string, needle: string, nth = 0) => {
	let from = 0;
	for (let skipped = 0; skipped < nth; skipped++) {
		from = text.indexOf(needle, from) + 1;
	}
	const start = positionOf(text, needle, from);
	return {
		start,
		end: { ...start, character: start.character + needle.length },
	};
};

describe("call hierarchy over the protocol", () => {
	let base: string;
	let session: ProtocolSession;
	const alpha = (name: string, folder = "classes") =>
		path.join(base, "alpha/force-app", folder, name);
	const util = () => path.join(base, "beta/force-app/classes/Util.cls");
	const uriOf = (file: string) => pathToFileURL(file).href;
	/** The URI the server answers for a file: of its normalized path. */
	const answeredUri = (file: string) => pathToFileURL(normalizePath(file)).href;

	const start = async () => {
		session = await startProtocolSession({
			workspaceFolders: [{ uri: pathToFileURL(base).href, name: "w" }],
			capabilities: {},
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
	/** Opens a file in the editor with `text`, which may differ from disk. */
	const open = (file: string, text: string, version = 1) =>
		session.client.sendNotification("textDocument/didOpen", {
			textDocument: { uri: uriOf(file), languageId: "apex", version, text },
		});
	const prepare = async (
		file: string,
		text: string,
		needle: string,
		from = 0,
	) => {
		await open(file, text);
		return session.client.sendRequest<CallHierarchyItem[] | null>(
			"textDocument/prepareCallHierarchy",
			{
				textDocument: { uri: uriOf(file) },
				position: positionOf(text, needle, from),
			},
		);
	};
	const outgoing = (item: CallHierarchyItem) =>
		session.client.sendRequest<CallHierarchyOutgoingCall[] | null>(
			"callHierarchy/outgoingCalls",
			{ item },
		);
	/** One line per row: the name, its detail, and the text of each call. */
	const rows = (calls: CallHierarchyOutgoingCall[] | null, text: string) =>
		(calls ?? []).map(({ to, fromRanges }) => {
			const written = fromRanges.map(({ start, end }) =>
				text.split("\n")[start.line].slice(start.character, end.character),
			);
			return `${to.name}${to.detail ? ` (${to.detail})` : ""} <- ${written.join(",")}`;
		});
	beforeEach(() => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz-ch-")));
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
		fs.mkdirSync(path.join(base, "alpha/force-app/triggers"));
		const files: ReadonlyArray<[string, string]> = [
			[alpha("Greeter.cls"), GREETER],
			[alpha("English.cls"), ENGLISH],
			[alpha("French.cls"), FRENCH],
			[alpha("Shout.cls"), SHOUT],
			[alpha("Caller.cls"), CALLER],
			[alpha("AccountTrigger.trigger", "triggers"), TRIGGER],
			[util(), UTIL],
		];
		for (const [file, text] of files) {
			fs.writeFileSync(file, text);
		}
	});

	afterEach(async () => {
		await session.stop();
		fs.rmSync(base, { recursive: true, force: true });
	});

	it("declares the provider for Apex files only, statically", async () => {
		await start();
		expect(session.capabilities).toMatchObject({
			callHierarchyProvider: {
				documentSelector: [{ scheme: "file", pattern: "**/*.{cls,trigger}" }],
			},
		});
	});

	it("prepares a method at its declaration with its ranges, key and what its calls leave out", async () => {
		await start();
		const [run, ...rest] =
			(await prepare(alpha("Caller.cls"), CALLER, "run")) ?? [];
		expect(rest).toEqual([]);
		expect(run).toEqual({
			name: "run",
			kind: SymbolKind.Method,
			detail: "Caller · (Greeter, English) · 3 unresolved calls not listed",
			uri: answeredUri(alpha("Caller.cls")),
			range: {
				start: { line: 1, character: 1 },
				end: { line: 8, character: 2 },
			},
			selectionRange: rangeOf(CALLER, "run"),
			data: {
				v: 1,
				key: expect.objectContaining({
					file: normalizePath(alpha("Caller.cls")),
					path: ["caller"],
				}),
			},
		});
	});

	it("prepares at a call, the declaration being in another file", async () => {
		await start();
		const prepared = await prepare(alpha("Caller.cls"), CALLER, "loud");
		expect(prepared?.map(({ name }) => name)).toEqual(["loud"]);
		expect(prepared?.[0]?.uri).toBe(answeredUri(alpha("Shout.cls")));
		expect(
			rows(await outgoing(prepared?.[0] as CallHierarchyItem), SHOUT),
		).toEqual([]);
	});

	it("prepares a trigger and a constructor, and nothing at a type, a variable or an unresolved call", async () => {
		await start();
		const trigger = await prepare(
			alpha("AccountTrigger.trigger", "triggers"),
			TRIGGER,
			"AccountTrigger",
		);
		expect(trigger?.map(({ name, kind }) => [name, kind])).toEqual([
			["AccountTrigger", SymbolKind.Event],
		]);
		expect(rows(await outgoing((trigger ?? [])[0]), TRIGGER)).toEqual([
			"loud (Shout) <- loud",
		]);
		const declared = await prepare(alpha("Caller.cls"), CALLER, "Caller()");
		expect(declared?.[0]?.kind).toBe(SymbolKind.Constructor);
		expect(
			await prepare(alpha("English.cls"), ENGLISH, "English implements"),
		).toBe(null);
		expect(await prepare(alpha("Caller.cls"), CALLER, "a = ")).toBe(null);
		expect(await prepare(alpha("Caller.cls"), CALLER, "go")).toBe(null);
	});

	it("lists what a method calls: the static target as a plain row, what may run instead as a possible one", async () => {
		await start();
		const [run] = (await prepare(alpha("Caller.cls"), CALLER, "run")) ?? [];
		const calls = await outgoing(run);
		expect(rows(calls, CALLER)).toEqual([
			"greet (Greeter) <- greet",
			"greet (English · +1 possible via Greeter.greet) <- greet",
			"greet (possible: via Greeter.greet · French) <- greet",
			"loud (Shout) <- loud",
		]);
		// `english.greet()` is confirmed English.greet, and also reached
		// through the interface: one row, the confirmed call alone.
		const confirmed = (calls ?? []).find(
			({ to }) => to.uri === answeredUri(alpha("English.cls")),
		);
		expect(confirmed?.to.detail).toBe(
			"English · +1 possible via Greeter.greet",
		);
		const english =
			positionOf(CALLER, "english.greet").character + "english.".length;
		expect(confirmed?.fromRanges).toEqual([
			{
				start: { line: 4, character: english },
				end: { line: 4, character: english + "greet".length },
			},
		]);
		expect(confirmed?.to).toMatchObject({
			range: expect.anything(),
			selectionRange: rangeOf(ENGLISH, "greet"),
		});
	});
});

describe("call hierarchy routing", () => {
	const item = (
		file: string,
		name: string,
		kind: ApexItem["kind"] = "method",
	): ApexItem => ({
		key: {
			file,
			path: ["owner"],
			member: { kind, name, ordinal: 0 },
		} as ApexItem["key"],
		kind,
		name,
		container: "Owner",
		namespace: "",
		file,
		nameOffset: 13,
		start: 0,
		end: 16 + name.length,
	});
	const owner = item("/a/Owner.cls", "go");
	const inA = item("/a/InA.cls", "inA");
	const inB = item("/b/InB.cls", "inB");
	const inC = item("/c/InC.cls", "inC");
	const answer = (callees: ApexItem[]): ApexCallsFrom => ({
		items: callees.map((callee) => ({
			item: callee,
			class: "confirmed" as const,
			sites: [0],
		})),
		ambiguous: [],
		unresolved: [],
		outside: [],
		complete: true,
	});
	const projectOf = (file: string) => file.split("/")[1];
	const fakeSource = (
		calls: (key: ApexItem["key"], text: string) => ApexCallsFrom | undefined,
		at: ApexItemsAt = { items: [{ item: owner, class: "confirmed" }] },
	): CallHierarchySource => ({
		apexItemsAt: () => at,
		apexCallsFrom: calls,
		apexHoldsText: () => true,
		readText: async (file) => `public class ${path.basename(file, ".cls")} {}`,
		filesChanged: () => {},
		sameProject: (source, target) => projectOf(source) === projectOf(target),
		declaresDependency: (source, target) =>
			projectOf(source) === "b" && projectOf(target) === "a",
	});
	const prepared = (found: ApexItem): CallHierarchyItem => ({
		name: found.name,
		kind: SymbolKind.Method,
		uri: pathToFileURL(found.file).href,
		range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
		selectionRange: {
			start: { line: 0, character: 0 },
			end: { line: 0, character: 0 },
		},
		data: { v: 1, key: found.key },
	});
	const nameOf = (rowsOf: unknown) =>
		(rowsOf as CallHierarchyOutgoingCall[]).map(({ to }) => to.name);

	it("keeps a callee the caller's file may be shown, and others with crossProjectApex", async () => {
		const source = fakeSource(() => answer([inA, inB, inC]));
		expect(
			nameOf(await outgoingCalls(source, {}, prepared(owner), () => false)),
		).toEqual(["inA"]);
		expect(
			nameOf(
				await outgoingCalls(
					source,
					{ crossProjectApex: true },
					prepared(owner),
					() => false,
				),
			),
		).toEqual(["inA", "inB", "inC"]);
		const fromB = item("/b/Caller.cls", "go");
		expect(
			nameOf(await outgoingCalls(source, {}, prepared(fromB), () => false)),
		).toEqual(["inA", "inB"]);
	});

	it("never asks the engine with a malformed key", async () => {
		let asked = 0;
		const source = fakeSource(() => {
			asked++;
			return answer([]);
		});
		for (const data of [
			undefined,
			{ v: 2, key: owner.key },
			{ v: 1 },
			{ v: 1, key: { file: "\ud800", path: ["owner"] } },
			{ v: 1, key: { file: "/a/Owner.cls", path: [] } },
			{
				v: 1,
				key: {
					file: "/a/Owner.cls",
					path: ["owner"],
					member: { kind: "method", name: "go", ordinal: -1 },
				},
			},
		]) {
			expect(
				await outgoingCalls(
					source,
					{},
					{ ...prepared(owner), data },
					() => false,
				),
			).toBe(null);
		}
		expect(asked).toBe(0);
	});

	// Package `/b` depends on `/a`, so its override of what `/a` calls is
	// one the caller's package may be shown, though `/a` does not see `/b`.
	it("keeps a possible callee in a package that depends on the caller's, and drops one in a stranger's", async () => {
		const target = item("/a/Base.cls", "run");
		const overrides = (callee: ApexItem) => ({
			item: callee,
			class: "possible" as const,
			via: target,
			sites: [0],
		});
		const found: ApexCallsFrom = {
			...answer([target]),
			items: [
				...answer([target]).items,
				overrides(inB),
				overrides(inC),
				overrides(inA),
			],
		};
		const source = fakeSource(() => found);
		expect(
			nameOf(await outgoingCalls(source, {}, prepared(owner), () => false)),
		).toEqual(["run", "inB", "inA"]);
		// Nothing of a target the caller may not be shown, nor through it.
		const fromC = item("/c/Caller.cls", "go");
		expect(
			nameOf(await outgoingCalls(source, {}, prepared(fromC), () => false)),
		).toEqual([]);
	});

	it("counts the calls to unfinished methods, never lists them as rows, and notes what may be missing", async () => {
		const unfinished = {
			item: inB,
			class: "incomplete" as const,
			sites: [1, 2, 3],
		};
		const found: ApexCallsFrom = {
			items: [...answer([inA]).items, unfinished],
			ambiguous: [
				{ site: 4, candidates: [inA, inB] },
				{ site: 5, candidates: [inA, inB] },
			],
			unresolved: [{ site: 6, written: "gone" }],
			outside: [],
			complete: false,
		};
		const source = fakeSource(() => found);
		const [root] = (await prepareCallHierarchy(
			source,
			{},
			{ file: owner.file, text: "", offset: 0 },
			() => false,
		)) as CallHierarchyItem[];
		expect(root.detail).toBe(
			"Owner · calls may be missing · 1 unresolved call not listed · 2 ambiguous calls not listed · 3 calls to unfinished methods not listed",
		);
		const calls = await outgoingCalls(source, {}, prepared(owner), () => false);
		expect(nameOf(calls)).toEqual(["inA"]);
		const complete = fakeSource(() => answer([inA]));
		const [plain] = (await prepareCallHierarchy(
			complete,
			{},
			{ file: owner.file, text: "", offset: 0 },
			() => false,
		)) as CallHierarchyItem[];
		expect(plain.detail).toBe("Owner");
	});

	it("prepares nothing at an ambiguous name, an unfinished one, or where the files hold several", async () => {
		const asked = { file: owner.file, text: "", offset: 0 };
		for (const at of [
			{ items: [{ item: owner, class: "ambiguous" as const }] },
			{ items: [{ item: owner, class: "incomplete" as const }] },
			{
				items: [
					{ item: owner, class: "confirmed" as const },
					{ item: inA, class: "confirmed" as const },
				],
			},
			{ items: [] },
			{
				items: [
					{ item: item("/a/T.cls", "T", "class"), class: "confirmed" as const },
				],
			},
		] satisfies ApexItemsAt[]) {
			const source = fakeSource(() => answer([]), at);
			expect(await prepareCallHierarchy(source, {}, asked, () => false)).toBe(
				null,
			);
		}
	});

	it("indexes a caller file again when the engine does not hold its text", async () => {
		const changed: string[][] = [];
		const source: CallHierarchySource = {
			...fakeSource(() => answer([inA])),
			apexHoldsText: () => false,
			filesChanged: (files) => changed.push([...files]),
		};
		const result = await outgoingCalls(
			source,
			{},
			prepared(owner),
			() => false,
		);
		expect((result as ResponseError<void>).code).toBe(
			LSPErrorCodes.ContentModified,
		);
		expect(changed).toEqual([[owner.file]]);
	});

	it("answers ContentModified for a key no declaration has, and for text the engine does not hold", async () => {
		const gone = fakeSource(() => undefined);
		for (const source of [
			gone,
			{ ...fakeSource(() => answer([])), apexHoldsText: () => false },
		]) {
			const result = await outgoingCalls(
				source,
				{},
				prepared(owner),
				() => false,
			);
			expect(result).toBeInstanceOf(ResponseError);
			expect((result as ResponseError<void>).code).toBe(
				LSPErrorCodes.ContentModified,
			);
		}
	});

	it("answers RequestCancelled once cancelled, before and after the reads", async () => {
		let asked = 0;
		const source = fakeSource(() => {
			asked++;
			return answer([inA]);
		});
		const cancelled = await outgoingCalls(
			source,
			{},
			prepared(owner),
			() => true,
		);
		expect(cancelled).toBeInstanceOf(ResponseError);
		expect((cancelled as ResponseError<void>).code).toBe(
			LSPErrorCodes.RequestCancelled,
		);
		expect(asked).toBe(0);
		let checks = 0;
		const later = await outgoingCalls(
			source,
			{},
			prepared(owner),
			() => ++checks > 1,
		);
		expect((later as ResponseError<void>).code).toBe(
			LSPErrorCodes.RequestCancelled,
		);
	});

	it("prepares nothing the asking file may not be shown", async () => {
		const source = fakeSource(() => answer([]));
		expect(
			await prepareCallHierarchy(
				source,
				{},
				{ file: "/c/Asker.cls", text: "", offset: 0 },
				() => false,
			),
		).toBe(null);
	});
});
