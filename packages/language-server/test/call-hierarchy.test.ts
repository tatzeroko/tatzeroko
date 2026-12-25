import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	type ApexCallsFrom,
	type ApexItem,
	type ApexItemsAt,
	type IncomingCallsReport,
	normalizePath,
} from "@tatzeroko/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type CallHierarchyIncomingCall,
	type CallHierarchyItem,
	type CallHierarchyOutgoingCall,
	CancellationTokenSource,
	LSPErrorCodes,
	ResponseError,
	SymbolKind,
} from "vscode-languageserver/node";
import {
	type CallHierarchySource,
	incomingCalls,
	outgoingCalls,
	prepareCallHierarchy,
} from "../src/call-hierarchy";
import type { WorkspaceService } from "../src/workspace";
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
	const incoming = (item: CallHierarchyItem) =>
		session.client.sendRequest<CallHierarchyIncomingCall[] | null>(
			"callHierarchy/incomingCalls",
			{ item },
		);
	/** One line per caller: its name, its detail, and the text of each call. */
	const callers = (calls: CallHierarchyIncomingCall[] | null) =>
		(calls ?? []).map(({ from, fromRanges }) => {
			const text = fs.readFileSync(new URL(from.uri), "utf8");
			const written = fromRanges.map(({ start, end }) =>
				text.split("\n")[start.line].slice(start.character, end.character),
			);
			return `${from.name}${from.detail ? ` (${from.detail})` : ""} <- ${written.join(",")}`;
		});
	/** One line per row: the name, its detail, and the text of each call. */
	const rows = (calls: CallHierarchyOutgoingCall[] | null, text: string) =>
		(calls ?? []).map(({ to, fromRanges }) => {
			const written = fromRanges.map(({ start, end }) =>
				text.split("\n")[start.line].slice(start.character, end.character),
			);
			return `${to.name}${to.detail ? ` (${to.detail})` : ""} <- ${written.join(",")}`;
		});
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

	it("lists who calls a method: callers whose calls resolve to it, and those that may dispatch to it", async () => {
		await start();
		const [english] =
			(await prepare(alpha("English.cls"), ENGLISH, "greet")) ?? [];
		// english.greet() is confirmed, greeter.greet() may reach it: one row.
		expect(callers(await incoming(english))).toEqual([
			"run (Caller · +1 possible via Greeter.greet) <- greet",
		]);
		const [french] =
			(await prepare(alpha("French.cls"), FRENCH, "greet")) ?? [];
		expect(callers(await incoming(french))).toEqual([
			"run (possible: via Greeter.greet · Caller) <- greet",
		]);
		const [loud] = (await prepare(alpha("Shout.cls"), SHOUT, "loud")) ?? [];
		expect(callers(await incoming(loud)).sort()).toEqual([
			"AccountTrigger <- loud",
			"run (Caller) <- loud",
			"twice (Shout) <- loud,loud",
		]);
		const [blank] =
			(await prepare(alpha("Caller.cls"), CALLER, "blank()")) ?? [];
		expect(callers(await incoming(blank))).toEqual([
			"Caller (Caller) <- blank",
		]);
	});

	it("aborts the search when the client cancels the request, and answers RequestCancelled", async () => {
		await start();
		const [loud] = (await prepare(alpha("Shout.cls"), SHOUT, "loud")) ?? [];
		const service = session.context.state.service;
		if (!service) {
			throw new Error("no service");
		}
		let sawAbort = false;
		// A search that ends only when its signal is aborted, or after 2 s.
		const search: WorkspaceService["apexIncomingCalls"] = (
			key,
			_read,
			signal,
		) =>
			new Promise((resolve) => {
				const answer = (cancelled: boolean) =>
					resolve({
						callee: {
							key,
							kind: "method",
							name: "loud",
							namespace: "",
							file: key.file,
							nameOffset: 0,
							start: 0,
							end: 0,
						},
						callers: [],
						complete: !cancelled,
						...(cancelled ? { cancelled: true as const } : {}),
					});
				const timer = setTimeout(() => answer(false), 2000);
				signal?.addEventListener("abort", () => {
					sawAbort = true;
					clearTimeout(timer);
					answer(true);
				});
			});
		Object.assign(service, { apexIncomingCalls: search });
		const cancelling = new CancellationTokenSource();
		const asking = session.client.sendRequest(
			"callHierarchy/incomingCalls",
			{ item: loud },
			cancelling.token,
		);
		setTimeout(() => cancelling.cancel(), 50);
		await expect(asking).rejects.toMatchObject({
			code: LSPErrorCodes.RequestCancelled,
		});
		expect(sawAbort).toBe(true);
	});

	it("leaves out a caller whose file changed on disk until it is indexed again", async () => {
		await start();
		const [loud] = (await prepare(alpha("Shout.cls"), SHOUT, "loud")) ?? [];
		const moved = CALLER.replace(
			"String b = Shout.loud(a);",
			"String b = Shout.loud(Shout.loud(a));",
		);
		fs.writeFileSync(alpha("Caller.cls"), moved);
		const first = callers(await incoming(loud));
		expect(first).not.toContain("run (Caller) <- loud");
		const later = await eventually(
			async () => callers(await incoming(loud)),
			(found) => found.includes("run (Caller) <- loud,loud"),
		);
		expect(later).toContain("run (Caller) <- loud,loud");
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
		apexRelations: () => ({ related: [], platformTypes: [], isComplete: true }),
		apexIncomingCalls: async () => undefined,
		openText: () => undefined,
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

	describe("incoming calls", () => {
		const site = (found: ApexItem, offset = 0) => ({
			file: found.file,
			offset,
			length: 2,
		});
		const callerOf = (
			found: ApexItem,
			more: Partial<IncomingCallsReport["callers"][number]> = {},
		): IncomingCallsReport["callers"][number] => ({
			caller: found,
			confirmed: [site(found)],
			possible: [],
			ambiguous: [],
			incomplete: [],
			...more,
		});
		const reportOf = (
			callers: IncomingCallsReport["callers"],
			more: Partial<IncomingCallsReport> = {},
		): IncomingCallsReport => ({
			callee: owner,
			callers,
			complete: true,
			...more,
		});
		const searching = (
			search: CallHierarchySource["apexIncomingCalls"],
			more: Partial<CallHierarchySource> = {},
		): CallHierarchySource => ({
			...fakeSource(() => answer([])),
			apexIncomingCalls: search,
			...more,
		});
		const ask = (
			source: CallHierarchySource,
			options = {},
			signal = new AbortController().signal,
			log: (message: string) => void = () => {},
		) => incomingCalls(source, options, prepared(owner), signal, log);
		const callersOf = (rows: unknown) =>
			(rows as CallHierarchyIncomingCall[]).map(({ from }) => from.name);
		const codeOf = (result: unknown) => (result as ResponseError<void>).code;
		const MARKER = "Callers may be missing";

		it("keeps a caller as references to the callee are kept, and others with crossProjectApex", async () => {
			const source = searching(async () =>
				reportOf([callerOf(inA), callerOf(inB), callerOf(inC)]),
			);
			// B declares a dependency on A, so its call counts; C's does not.
			expect(callersOf(await ask(source))).toEqual(["inA", "inB"]);
			expect(callersOf(await ask(source, { crossProjectApex: true }))).toEqual([
				"inA",
				"inB",
				"inC",
			]);
		});

		it("lists confirmed calls, or else possible ones, and counts what a row leaves out", async () => {
			const via = item("/a/Base.cls", "go");
			const source = searching(async () =>
				reportOf([
					callerOf(inA, {
						possible: [{ via, site: site(inA, 5) }],
						ambiguous: [site(inA, 9)],
					}),
					callerOf(item("/a/Other.cls", "other"), {
						confirmed: [],
						possible: [
							{ via, site: site(inA, 3) },
							{ via: "Database.Batchable.go", site: site(inA, 1) },
						],
					}),
				]),
			);
			const rows = (await ask(source)) as CallHierarchyIncomingCall[];
			expect(rows.map(({ from }) => from.detail)).toEqual([
				"Owner · +1 possible via Owner.go · 1 unsettled call not listed",
				"possible: via Owner.go, Database.Batchable.go · Owner",
				"1 ambiguous call",
			]);
			expect(rows[1].fromRanges.map(({ start }) => start.character)).toEqual([
				1, 3,
			]);
		});

		it("answers only the row that says callers may be missing when it lists nobody but left calls out, and logs every call left out", async () => {
			const logged: string[] = [];
			const source = searching(async () =>
				reportOf(
					[
						callerOf(inA, {
							confirmed: [],
							ambiguous: [site(inA)],
							incomplete: [
								{ ...site(inA, 4), reason: "unreadable" },
								{ ...site(inA, 6), reason: "unfinished" },
							],
						}),
					],
					{ complete: false, stale: ["/a/Gone.cls"] },
				),
			);
			const answer = await ask(source, {}, undefined, (message) =>
				logged.push(message),
			);
			const { data: _, ...asked } = prepared(owner);
			expect(answer).toEqual([
				{
					from: {
						...asked,
						name: "Callers may be missing",
						// Not the callee's kind: it is no caller.
						kind: SymbolKind.Null,
						detail:
							"the search is incomplete · 1 ambiguous call · 1 call to the unfinished callee · 1 call in types with syntax errors · 1 file changed on disk",
					},
					fromRanges: [],
				},
			]);
			expect(logged).toEqual([
				"[tatzeroko] incoming calls of Owner.go: callers may be missing (the search is incomplete; 1 ambiguous call; 1 call to the unfinished callee; 1 call in types with syntax errors; 1 file changed on disk)",
			]);
		});

		it("lists the callers, then the row that says callers may be missing, when the search is incomplete", async () => {
			const source = searching(async () =>
				reportOf([callerOf(inA)], { complete: false }),
			);
			const rows = (await ask(source)) as CallHierarchyIncomingCall[];
			expect(rows.map(({ from }) => [from.name, from.detail])).toEqual([
				["inA", "Owner"],
				[MARKER, "the search is incomplete"],
			]);
			expect(rows[1].from.data).toBeUndefined();
		});

		it("counts incomplete calls as unsettled on a row", async () => {
			const source = searching(async () =>
				reportOf([
					callerOf(inA, {
						incomplete: [{ ...site(inA, 4), reason: "unreadable" }],
					}),
				]),
			);
			const rows = (await ask(source)) as CallHierarchyIncomingCall[];
			expect(rows[0].from.detail).toBe("Owner · 1 unsettled call not listed");
		});

		it("counts the declarations possible calls go through, not the calls", async () => {
			const via = item("/a/Base.cls", "go");
			const source = searching(async () =>
				reportOf([
					callerOf(inA, {
						possible: [
							{ via, site: site(inA, 5) },
							{ via, site: site(inA, 7) },
						],
					}),
				]),
			);
			const rows = (await ask(source)) as CallHierarchyIncomingCall[];
			expect(rows[0].from.detail).toBe("Owner · +1 possible via Owner.go");
		});

		it("says nothing is missing for calls in callers routing does not show", async () => {
			// C neither depends on A nor is A: its calls are not shown, nor
			// counted, unless crossProjectApex shows them.
			const source = searching(async () =>
				reportOf([
					callerOf(inA),
					callerOf(inC, {
						confirmed: [],
						ambiguous: [site(inC)],
						incomplete: [{ ...site(inC, 4), reason: "unreadable" }],
					}),
				]),
			);
			expect(callersOf(await ask(source))).toEqual(["inA"]);
			const crossing = (await ask(source, {
				crossProjectApex: true,
			})) as CallHierarchyIncomingCall[];
			expect(crossing.map(({ from }) => [from.name, from.detail])).toEqual([
				["inA", "Owner"],
				[MARKER, "1 ambiguous call · 1 call in types with syntax errors"],
			]);
		});

		// `/b` depends on `/a`; `/c` is a stranger. A possible call is a
		// dispatch edge, judged as outgoing calls judge it.
		it("shows a possible caller exactly when outgoing calls show the callee", async () => {
			const target = item("/a/Base.cls", "run");
			const callees = [inA, inB, inC];
			const outgoing = fakeSource(() => ({
				...answer([target]),
				items: [
					...answer([target]).items,
					...callees.map((callee) => ({
						item: callee,
						class: "possible" as const,
						via: target,
						sites: [0],
					})),
				],
			}));
			for (const options of [{}, { crossProjectApex: true }]) {
				const shownOutgoing = nameOf(
					await outgoingCalls(outgoing, options, prepared(owner), () => false),
				).filter((name) => name !== "run");
				const shownIncoming: string[] = [];
				for (const callee of callees) {
					const source = searching(async () => ({
						callee,
						callers: [
							callerOf(owner, {
								confirmed: [],
								possible: [{ via: target, site: site(owner) }],
							}),
						],
						complete: true,
					}));
					const rows = (await incomingCalls(
						source,
						options,
						prepared(callee),
						new AbortController().signal,
						() => {},
					)) as CallHierarchyIncomingCall[];
					if (rows.some(({ from }) => from.name === owner.name)) {
						shownIncoming.push(callee.name);
					}
				}
				expect(shownIncoming).toEqual(
					callees
						.map(({ name }) => name)
						.filter((name) => shownOutgoing.includes(name)),
				);
				expect(shownIncoming).toEqual(
					options.crossProjectApex ? ["inA", "inB", "inC"] : ["inA", "inB"],
				);
			}
		});

		// `/b` and `/d` each depend on `/a` only; `/c` depends on nothing.
		const reaching = {
			declaresDependency: (from: string, to: string) =>
				["b", "d"].includes(projectOf(from)) && projectOf(to) === "a",
		};

		it("counts an unsettled call when both files see a declaration a call may reach the callee through", async () => {
			// Loud.speak in `/b` implements Speaker.speak in `/a`. SpeakBroken
			// in `/d` sees Speaker but not Loud; its call in a class with a
			// syntax error may still reach Loud.speak. A stranger's is not
			// counted.
			const speak = item("/b/Loud.cls", "speak");
			const broken = item("/d/SpeakBroken.cls", "go");
			const stranger = item("/c/Stranger.cls", "go");
			const source = searching(
				async () =>
					reportOf(
						[
							callerOf(broken, {
								confirmed: [],
								incomplete: [{ ...site(broken), reason: "unreadable" }],
							}),
							callerOf(stranger, {
								confirmed: [],
								ambiguous: [site(stranger)],
							}),
						],
						{ callee: speak },
					),
				{
					...reaching,
					apexRelations: () => ({
						related: [
							{ file: "/a/Speaker.cls", offset: 30, relation: "mayDispatch" },
							{ file: "/c/Other.cls", offset: 30, relation: "override" },
						],
						platformTypes: [],
						isComplete: true,
					}),
				},
			);
			const rows = (await incomingCalls(
				source,
				{},
				prepared(speak),
				new AbortController().signal,
				() => {},
			)) as CallHierarchyIncomingCall[];
			expect(rows.map(({ from }) => [from.name, from.detail])).toEqual([
				[MARKER, "1 call in types with syntax errors"],
			]);
		});

		it("counts an unsettled call it cannot judge when the callee's relations are unanswered", async () => {
			// No engine to answer relations: SpeakBroken's call is counted, not
			// dropped, so the list does not look complete.
			const speak = item("/b/Loud.cls", "speak");
			const broken = item("/d/SpeakBroken.cls", "go");
			const source = searching(
				async () =>
					reportOf(
						[
							callerOf(broken, {
								confirmed: [],
								incomplete: [{ ...site(broken), reason: "unreadable" }],
							}),
						],
						{ callee: speak },
					),
				{ ...reaching, apexRelations: () => undefined },
			);
			const rows = (await incomingCalls(
				source,
				{},
				prepared(speak),
				new AbortController().signal,
				() => {},
			)) as CallHierarchyIncomingCall[];
			expect(rows.map(({ from }) => [from.name, from.detail])).toEqual([
				[MARKER, "1 call in types with syntax errors"],
			]);
		});

		it("lists a possible call through a platform member as a reference, or with crossProjectApex", async () => {
			// MyBatch.execute in `/a` implements Database.Batchable's; FreeCaller
			// in `/c` sees nothing of `/a`.
			const free = item("/c/FreeCaller.cls", "go");
			const source = searching(async () =>
				reportOf([
					callerOf(inB, {
						confirmed: [],
						possible: [{ via: "Database.Batchable.execute", site: site(inB) }],
					}),
					callerOf(free, {
						confirmed: [],
						possible: [{ via: "Database.Batchable.execute", site: site(free) }],
					}),
				]),
			);
			expect(callersOf(await ask(source))).toEqual(["inB"]);
			expect(callersOf(await ask(source, { crossProjectApex: true }))).toEqual([
				"inB",
				"go",
			]);
		});

		it("shows a possible call only when the caller's file sees what it goes through too", async () => {
			// The callee in `/b` sees Base in `/a`; a caller in `/c` does not.
			const run = item("/b/Impl.cls", "run");
			const via = item("/a/Base.cls", "run");
			const source = searching(
				async () =>
					reportOf(
						[
							callerOf(inC, {
								confirmed: [],
								possible: [{ via, site: site(inC) }],
							}),
						],
						{ callee: run },
					),
				reaching,
			);
			const rows = await incomingCalls(
				source,
				{},
				prepared(run),
				new AbortController().signal,
				() => {},
			);
			expect(rows).toEqual([]);
		});

		it("lists nobody when a complete search finds no caller", async () => {
			const logged: string[] = [];
			const source = searching(async () => reportOf([]));
			expect(
				await ask(source, {}, undefined, (message) => logged.push(message)),
			).toEqual([]);
			expect(logged).toEqual([]);
		});

		it("never asks the engine with a malformed key", async () => {
			let asked = 0;
			const source = searching(async () => {
				asked++;
				return reportOf([]);
			});
			for (const data of [undefined, { v: 2, key: owner.key }, { v: 1 }]) {
				expect(
					await incomingCalls(
						source,
						{},
						{ ...prepared(owner), data },
						new AbortController().signal,
						() => {},
					),
				).toBe(null);
			}
			expect(asked).toBe(0);
		});

		it("answers ContentModified for a key no declaration has", async () => {
			expect(codeOf(await ask(searching(async () => undefined)))).toBe(
				LSPErrorCodes.ContentModified,
			);
		});

		it("answers RequestCancelled once aborted: before the search, in it, and on a cancelled report", async () => {
			let asked = 0;
			const counting = searching(async () => {
				asked++;
				return reportOf([callerOf(inA)]);
			});
			expect(codeOf(await ask(counting, {}, AbortSignal.abort()))).toBe(
				LSPErrorCodes.RequestCancelled,
			);
			expect(asked).toBe(0);
			const controller = new AbortController();
			const aborting = searching(async () => {
				controller.abort();
				return reportOf([callerOf(inA)]);
			});
			expect(codeOf(await ask(aborting, {}, controller.signal))).toBe(
				LSPErrorCodes.RequestCancelled,
			);
			const reported = searching(async () =>
				reportOf([], { cancelled: true, complete: false }),
			);
			expect(codeOf(await ask(reported))).toBe(LSPErrorCodes.RequestCancelled);
		});

		it("leaves out a caller whose text the engine does not hold, and indexes its file again", async () => {
			const changed: string[][] = [];
			const source = searching(
				async () =>
					reportOf([callerOf(inA), callerOf(item("/a/Also.cls", "also"))]),
				{
					apexHoldsText: (file) => file !== inA.file,
					filesChanged: (files) => changed.push([...files]),
				},
			);
			expect(callersOf(await ask(source))).toEqual(["also", MARKER]);
			expect(changed).toEqual([[inA.file]]);
		});

		it("answers only the row that says callers may be missing when its only caller's text is not the one the engine holds", async () => {
			const changed: string[][] = [];
			const source = searching(async () => reportOf([callerOf(inA)]), {
				apexHoldsText: () => false,
				filesChanged: (files) => changed.push([...files]),
			});
			const rows = (await ask(source)) as CallHierarchyIncomingCall[];
			expect(rows.map(({ from }) => [from.name, from.detail])).toEqual([
				[MARKER, "1 call in files changed meanwhile"],
			]);
			expect(changed).toEqual([[inA.file]]);
		});

		it("searches once more when a file read was edited meanwhile, then leaves its callers out", async () => {
			let asked = 0;
			let edits = 0;
			const source = searching(
				async (_key, read) => {
					asked++;
					await read(inA.file);
					return reportOf([
						callerOf(inA),
						callerOf(item("/a/Also.cls", "also")),
					]);
				},
				{
					readText: async () => "public class InA {}",
					// Open, and edited after every read.
					openText: (file) =>
						file === inA.file ? `public class InA {} // ${edits++}` : undefined,
				},
			);
			expect(callersOf(await ask(source))).toEqual(["also", MARKER]);
			expect(asked).toBe(2);
		});

		it("prepares a method whose override family the files leave open with callers may be missing", async () => {
			const open = {
				...fakeSource(() => answer([])),
				apexRelations: () => ({
					related: [],
					platformTypes: [],
					isComplete: false,
				}),
			};
			const [prepared] =
				((await prepareCallHierarchy(
					open,
					{},
					{ file: "/a/Asker.cls", text: "", offset: 0 },
					() => false,
				)) as CallHierarchyItem[] | null) ?? [];
			expect(prepared?.detail).toBe("Owner · callers may be missing");
		});
	});
});
