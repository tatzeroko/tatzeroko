import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { type ApexItem, normalizePath } from "@tatzeroko/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type Location,
	type LocationLink,
	LSPErrorCodes,
	ResponseError,
	SymbolKind,
	type TypeHierarchyItem,
} from "vscode-languageserver/node";
import { readItemData } from "../src/hierarchy-items";
import {
	implementationsAtName,
	prepareTypeHierarchy,
	relatedTypes,
	type TypeHierarchySource,
} from "../src/type-hierarchy";
import { type ProtocolSession, startProtocolSession } from "./protocol";

/** Longest wait for the server to index the workspace. */
const INDEX_MS = 10000;

const LINKING = { textDocument: { implementation: { linkSupport: true } } };

const SHAPE = "public interface Shape {\n\tInteger area();\n}\n";
const BASE = "public virtual class Base {}\n";
const SQUARE =
	"public virtual class Square extends Base implements Shape, Database.Batchable<SObject> {\n\tpublic Integer area() {\n\t\treturn 4;\n\t}\n}\n";
const SQUARE_TEST =
	"@IsTest\nprivate class SquareTest extends Square {\n\tstatic void check() {\n\t\tShape shape = new Square();\n\t}\n}\n";
const DUP = "public virtual class Dup {}\n";
const USES_DUP = "public class UsesDup extends Dup {\n\tDup other;\n}\n";
const TRIGGER = "trigger AccountTrigger on Account (before insert) {}\n";
const ANIMAL =
	"public virtual class Animal {\n\tpublic virtual String sound() {\n\t\treturn '';\n\t}\n\tpublic static String kind() {\n\t\treturn 'animal';\n\t}\n}\n";
const DOG =
	"public class Dog extends Animal {\n\tpublic override String sound() {\n\t\treturn 'woof';\n\t}\n}\n";
const BIRD =
	"public virtual class Bird {\n\tpublic virtual Integer legs { get; }\n}\n";
const PARROT =
	"public class Parrot extends Bird {\n\tpublic override Integer legs { get; }\n}\n";
const UTIL = "global virtual class Util {}\n";

/** The position of the start of `needle` in `text`, in UTF-16 code units. */
const positionOf = (text: string, needle: string, from = 0) => {
	const offset = text.indexOf(needle, from);
	expect(offset, needle).toBeGreaterThanOrEqual(0);
	const before = text.slice(0, offset).split("\n");
	return { line: before.length - 1, character: before.at(-1)?.length ?? 0 };
};

/** The range of the first `name` in `text`. */
const rangeOf = (text: string, name: string) => {
	const start = positionOf(text, name);
	return { start, end: { ...start, character: start.character + name.length } };
};

/** The range of a whole file's one declaration: from its start to its last `}`. */
const wholeRange = (text: string) => {
	const lines = text.trimEnd().split("\n");
	return {
		start: { line: 0, character: 0 },
		end: { line: lines.length - 1, character: lines.at(-1)?.length ?? 0 },
	};
};

describe("type hierarchy and implementations over the protocol", () => {
	let base: string;
	let session: ProtocolSession;
	const alpha = (name: string, folder = "classes") =>
		path.join(base, "alpha/force-app", folder, name);
	const util = () => path.join(base, "beta/force-app/classes/Util.cls");
	const uriOf = (file: string) => pathToFileURL(file).href;
	/** The URI the server answers for a file: of its normalized path. */
	const answeredUri = (file: string) => pathToFileURL(normalizePath(file)).href;

	const start = async (capabilities: object = LINKING) => {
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
	/** Opens a file in the editor with `text`, which may differ from disk. */
	const open = (file: string, text: string, version = 1) =>
		session.client.sendNotification("textDocument/didOpen", {
			textDocument: { uri: uriOf(file), languageId: "apex", version, text },
		});
	const place = (file: string, text: string, needle: string, from = 0) => ({
		textDocument: { uri: uriOf(file) },
		position: positionOf(text, needle, from),
	});
	const prepare = async (
		file: string,
		text: string,
		needle: string,
		from = 0,
	) => {
		await open(file, text);
		return session.client.sendRequest<TypeHierarchyItem[] | null>(
			"textDocument/prepareTypeHierarchy",
			place(file, text, needle, from),
		);
	};
	const supertypes = (item: TypeHierarchyItem) =>
		session.client.sendRequest<TypeHierarchyItem[] | null>(
			"typeHierarchy/supertypes",
			{ item },
		);
	const subtypes = (item: TypeHierarchyItem) =>
		session.client.sendRequest<TypeHierarchyItem[] | null>(
			"typeHierarchy/subtypes",
			{ item },
		);
	const implementations = async (
		file: string,
		text: string,
		needle: string,
	) => {
		await open(file, text);
		return session.client.sendRequest<Location[] | LocationLink[] | null>(
			"textDocument/implementation",
			place(file, text, needle),
		);
	};
	const names = (items: ReadonlyArray<TypeHierarchyItem> | null) =>
		(items ?? []).map(({ name, detail }) =>
			detail === undefined ? name : `${name} (${detail})`,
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
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz-th-")));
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
		for (const folder of ["more", "triggers"]) {
			fs.mkdirSync(path.join(base, "alpha/force-app", folder));
		}
		const files: ReadonlyArray<[string, string]> = [
			[alpha("Shape.cls"), SHAPE],
			[alpha("Base.cls"), BASE],
			[alpha("Square.cls"), SQUARE],
			[alpha("SquareTest.cls"), SQUARE_TEST],
			[alpha("Dup.cls"), DUP],
			[alpha("Dup.cls", "more"), DUP],
			[alpha("UsesDup.cls"), USES_DUP],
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

	it("declares both providers for Apex files only, statically", async () => {
		await start();
		const selector = [{ scheme: "file", pattern: "**/*.{cls,trigger}" }];
		expect(session.capabilities).toMatchObject({
			typeHierarchyProvider: { documentSelector: selector },
			implementationProvider: { documentSelector: selector },
		});
	});

	it("prepares a type at its declaration with its ranges, key and what the files leave open", async () => {
		await start();
		const [square, ...rest] =
			(await prepare(alpha("Square.cls"), SQUARE, "Square")) ?? [];
		expect(rest).toEqual([]);
		expect(square).toEqual({
			name: "Square",
			kind: SymbolKind.Class,
			detail: "Database.Batchable<SObject> (not resolved)",
			uri: answeredUri(alpha("Square.cls")),
			range: wholeRange(SQUARE),
			selectionRange: rangeOf(SQUARE, "Square"),
			data: {
				v: 1,
				key: { file: normalizePath(alpha("Square.cls")), path: ["square"] },
			},
		});
		expect(readItemData(square.data)).toEqual(square.data.key);
	});

	it("lists confirmed supertypes and subtypes, one level, with their containers and test classes", async () => {
		await start();
		const [square] =
			(await prepare(alpha("Square.cls"), SQUARE, "Square")) ?? [];
		const above = (await supertypes(square)) ?? [];
		expect(names(above)).toEqual(["Base", "Shape"]);
		expect(above[0]).toMatchObject({
			kind: SymbolKind.Class,
			uri: answeredUri(alpha("Base.cls")),
			range: wholeRange(BASE),
			selectionRange: rangeOf(BASE, "Base"),
		});
		expect(above[1].kind).toBe(SymbolKind.Interface);
		expect(names(await subtypes(square))).toEqual(["SquareTest (@IsTest)"]);
		expect(names(await subtypes(above[0]))).toEqual(["Square"]);
		expect(names(await supertypes(above[0]))).toEqual([]);
	});

	it("prepares a type at a use, in another file", async () => {
		await start();
		const prepared = await prepare(
			alpha("SquareTest.cls"),
			SQUARE_TEST,
			"Shape shape",
		);
		expect(names(prepared)).toEqual(["Shape"]);
		expect(prepared?.[0]?.uri).toBe(answeredUri(alpha("Shape.cls")));
		expect(names(await subtypes(prepared?.[0] as TypeHierarchyItem))).toEqual([
			"Square",
		]);
	});

	it("prepares nothing for an ambiguous name, a member, a trigger or a variable", async () => {
		await start();
		expect(await prepare(alpha("UsesDup.cls"), USES_DUP, "Dup other")).toBe(
			null,
		);
		expect(await prepare(alpha("Square.cls"), SQUARE, "area")).toBe(null);
		expect(
			await prepare(
				alpha("AccountTrigger.trigger", "triggers"),
				TRIGGER,
				"AccountTrigger",
			),
		).toBe(null);
		expect(await prepare(alpha("SquareTest.cls"), SQUARE_TEST, "shape =")).toBe(
			null,
		);
	});

	it("says in the prepared item's detail what is ambiguous and what may be missing", async () => {
		await start();
		expect(
			names(await prepare(alpha("UsesDup.cls"), USES_DUP, "UsesDup")),
		).toEqual(["UsesDup (Dup (ambiguous))"]);
		// Either Dup may be UsesDup's supertype, so neither lists it.
		const [dup] = (await prepare(alpha("Dup.cls"), DUP, "Dup")) ?? [];
		expect(names([dup])).toEqual(["Dup (subtypes may be missing)"]);
		expect(await subtypes(dup)).toEqual([]);
	});

	it("says that subscribers may extend a global virtual type of a namespaced project", async () => {
		await start();
		expect(names(await prepare(util(), UTIL, "Util"))).toEqual([
			"Util (beta · subscribers may extend it)",
		]);
	});

	it("says that a supertype list the engine cut off is unfinished", async () => {
		const self = "public class Self extends Self {}\n";
		fs.writeFileSync(alpha("Self.cls"), self);
		await start();
		expect(names(await prepare(alpha("Self.cls"), self, "Self"))).toEqual([
			"Self (supertype list unfinished)",
		]);
	});

	it("leaves out the subscribers note for what they cannot extend", async () => {
		const beta = (name: string) =>
			path.join(base, "beta/force-app/classes", name);
		const files: ReadonlyArray<[string, string, string]> = [
			[alpha("Open.cls"), "global virtual class Open {}\n", "Open"],
			[beta("Sealed.cls"), "global class Sealed {}\n", "Sealed"],
			[beta("Inner.cls"), "public virtual class Inner {}\n", "Inner"],
		];
		for (const [file, text] of files) {
			fs.writeFileSync(file, text);
		}
		await start();
		for (const [file, text, name] of files) {
			expect(names(await prepare(file, text, name)), name).toEqual([
				name === "Sealed" || name === "Inner" ? `${name} (beta)` : name,
			]);
		}
	});

	it("prepares nothing for a type whose file changed on disk, until it is indexed again", async () => {
		await start();
		const changed = `\n\n${BASE}`;
		// No watcher tells the server: the engine still holds the old text.
		fs.writeFileSync(alpha("Base.cls"), changed);
		expect(await prepare(alpha("Square.cls"), SQUARE, "Base", 10)).toBe(null);
		const later = await eventually(
			() => prepare(alpha("Square.cls"), SQUARE, "Base", 10),
			(items) => items !== null,
		);
		expect(later?.[0]?.selectionRange).toEqual(rangeOf(changed, "Base"));
	});

	it("answers ContentModified for a type no longer declared, and null for foreign data", async () => {
		await start();
		const [base] = (await prepare(alpha("Base.cls"), BASE, "Base")) ?? [];
		await open(alpha("Base.cls"), "public class Renamed {}\n", 2);
		const error = await eventually(
			() =>
				supertypes(base).then(
					() => undefined,
					(failure: unknown) => failure,
				),
			(failure) => failure !== undefined,
		);
		expect(error).toBeInstanceOf(ResponseError);
		expect((error as ResponseError<void>).code).toBe(
			LSPErrorCodes.ContentModified,
		);
		for (const data of [undefined, { v: 2, key: base.data.key }, { v: 1 }]) {
			expect(await subtypes({ ...base, data })).toBe(null);
		}
		expect(
			await subtypes({
				...base,
				data: { v: 1, key: { file: "\ud800", path: ["base"] } },
			}),
		).toBe(null);
		// The engine still answers: no malformed key reached it. Base is gone.
		expect(names(await prepare(alpha("Square.cls"), SQUARE, "Square"))).toEqual(
			[
				"Square (Base (not resolved) · Database.Batchable<SObject> (not resolved))",
			],
		);
	});

	it("lists the classes implementing a type at any depth as links, interfaces left out", async () => {
		await start();
		const found = (await implementations(
			alpha("Shape.cls"),
			SHAPE,
			"Shape",
		)) as LocationLink[];
		expect(found).toEqual([
			{
				targetUri: answeredUri(alpha("Square.cls")),
				targetRange: wholeRange(SQUARE),
				targetSelectionRange: rangeOf(SQUARE, "Square"),
			},
			{
				targetUri: answeredUri(alpha("SquareTest.cls")),
				targetRange: {
					start: { line: 0, character: 0 },
					end: wholeRange(SQUARE_TEST).end,
				},
				targetSelectionRange: rangeOf(SQUARE_TEST, "SquareTest"),
			},
		]);
	});

	it("gives a client without links the names' locations", async () => {
		await start({});
		expect(await implementations(alpha("Base.cls"), BASE, "Base")).toEqual([
			{
				uri: answeredUri(alpha("Square.cls")),
				range: rangeOf(SQUARE, "Square"),
			},
			{
				uri: answeredUri(alpha("SquareTest.cls")),
				range: rangeOf(SQUARE_TEST, "SquareTest"),
			},
		]);
	});

	it("answers no implementations at an ambiguous name or a field", async () => {
		await start();
		expect(
			await implementations(alpha("UsesDup.cls"), USES_DUP, "Dup other"),
		).toBe(null);
		expect(await implementations(alpha("UsesDup.cls"), USES_DUP, "other")).toBe(
			null,
		);
	});

	it("lists the methods implementing an interface method", async () => {
		await start();
		const found = (await implementations(
			alpha("Shape.cls"),
			SHAPE,
			"area",
		)) as LocationLink[];
		expect(found).toEqual([
			{
				targetUri: answeredUri(alpha("Square.cls")),
				targetRange: {
					start: positionOf(SQUARE, "public Integer area"),
					end: { line: 3, character: 2 },
				},
				targetSelectionRange: rangeOf(SQUARE, "area"),
			},
		]);
	});

	it("lists the overrides of a virtual method, and the method itself, as locations for a client without links", async () => {
		fs.writeFileSync(alpha("Animal.cls"), ANIMAL);
		fs.writeFileSync(alpha("Dog.cls"), DOG);
		await start({});
		expect(await implementations(alpha("Animal.cls"), ANIMAL, "sound")).toEqual(
			[
				{
					uri: answeredUri(alpha("Animal.cls")),
					range: rangeOf(ANIMAL, "sound"),
				},
				{ uri: answeredUri(alpha("Dog.cls")), range: rangeOf(DOG, "sound") },
			],
		);
	});

	it("lists a virtual property and a subclass's override", async () => {
		fs.writeFileSync(alpha("Bird.cls"), BIRD);
		fs.writeFileSync(alpha("Parrot.cls"), PARROT);
		await start({});
		expect(await implementations(alpha("Bird.cls"), BIRD, "legs")).toEqual([
			{ uri: answeredUri(alpha("Bird.cls")), range: rangeOf(BIRD, "legs") },
			{ uri: answeredUri(alpha("Parrot.cls")), range: rangeOf(PARROT, "legs") },
		]);
	});

	it("answers an empty list at a static method", async () => {
		fs.writeFileSync(alpha("Animal.cls"), ANIMAL);
		await start();
		expect(await implementations(alpha("Animal.cls"), ANIMAL, "kind")).toEqual(
			[],
		);
	});

	it("leaves out an implementation in a file changed on disk, and indexes the file again", async () => {
		await start();
		const changed = `\n\n${SQUARE}`;
		// No watcher tells the server: the engine still holds the old text.
		fs.writeFileSync(alpha("Square.cls"), changed);
		const first = (await implementations(
			alpha("Shape.cls"),
			SHAPE,
			"Shape",
		)) as LocationLink[];
		expect(first.map(({ targetUri }) => targetUri)).toEqual([
			answeredUri(alpha("SquareTest.cls")),
		]);
		const later = await eventually(
			async () =>
				(await implementations(
					alpha("Shape.cls"),
					SHAPE,
					"Shape",
				)) as LocationLink[],
			(links) => links.length === 2,
		);
		expect(later[0].targetSelectionRange).toEqual(rangeOf(changed, "Square"));
	});

	it("leaves out a method implementation in a file changed on disk, and indexes the file again", async () => {
		await start();
		const changed = `\n\n${SQUARE}`;
		fs.writeFileSync(alpha("Square.cls"), changed);
		expect(await implementations(alpha("Shape.cls"), SHAPE, "area")).toEqual(
			[],
		);
		const later = await eventually(
			async () =>
				(await implementations(
					alpha("Shape.cls"),
					SHAPE,
					"area",
				)) as LocationLink[],
			(links) => links.length === 1,
		);
		expect(later[0].targetSelectionRange).toEqual(rangeOf(changed, "area"));
	});
});

const item = (
	file: string,
	name: string,
	kind: ApexItem["kind"] = "class",
): ApexItem => ({
	key: { file, path: [name.toLowerCase()] },
	kind,
	name,
	namespace: "",
	file,
	nameOffset: 13,
	start: 0,
	end: 16 + name.length,
});

/**
 * A source over fixed answers in two projects, `/a` and `/b`, where `/b`
 * declares a dependency on `/a` and `/c` on none.
 */
const fakeSource = (
	items: ReadonlyArray<ApexItem>,
	overrides: Partial<TypeHierarchySource> = {},
) => {
	const confirmed = items.map((found) => ({
		item: found,
		class: "confirmed" as const,
	}));
	const projectOf = (file: string) => file.split("/")[1];
	const source: TypeHierarchySource = {
		apexItemsAt: () => ({ items: [confirmed[0]] }),
		apexSupertypes: () => ({
			items: confirmed.slice(1),
			ambiguous: [],
			outside: [],
			complete: true,
		}),
		apexSubtypes: () => ({ items: confirmed.slice(1), complete: true }),
		apexImplementationsAt: () => ({
			items: confirmed.slice(1),
			complete: true,
		}),
		apexHoldsText: () => true,
		readText: async (file) => `public class ${path.basename(file, ".cls")} {}`,
		filesChanged: () => {},
		sameProject: (source, target) => projectOf(source) === projectOf(target),
		declaresDependency: (source, target) =>
			projectOf(source) === "b" && projectOf(target) === "a",
		...overrides,
	};
	return source;
};

describe("type hierarchy routing", () => {
	const owner = item("/a/Owner.cls", "Owner");
	const inB = item("/b/InB.cls", "InB");
	const inC = item("/c/InC.cls", "InC");
	const prepared = (found: ApexItem): TypeHierarchyItem => ({
		name: found.name,
		kind: SymbolKind.Class,
		uri: pathToFileURL(found.file).href,
		range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
		selectionRange: {
			start: { line: 0, character: 0 },
			end: { line: 0, character: 0 },
		},
		data: { v: 1, key: found.key },
	});
	const nameOf = (answer: unknown) =>
		(answer as TypeHierarchyItem[]).map(({ name }) => name);

	// A subtype's own project must see the type: `/b` depends on `/a`.
	it("keeps a subtype whose project may be shown the type", async () => {
		const source = fakeSource([owner, inB, inC]);
		const answer = await relatedTypes(
			source,
			{},
			prepared(owner),
			"subtypes",
			() => false,
		);
		expect(nameOf(answer)).toEqual(["InB"]);
		expect(
			nameOf(
				await relatedTypes(
					source,
					{ crossProjectApex: true },
					prepared(owner),
					"subtypes",
					() => false,
				),
			),
		).toEqual(["InB", "InC"]);
	});

	// A supertype must be one the type's file may be shown.
	it("keeps a supertype the type's file may be shown", async () => {
		const source = fakeSource([inB, owner, inC]);
		const answer = await relatedTypes(
			source,
			{},
			prepared(inB),
			"supertypes",
			() => false,
		);
		expect(nameOf(answer)).toEqual(["Owner"]);
	});

	// Each class is judged by its own edge, which the engine decides: the
	// server checks only that the asker may be shown the type.
	it("lists the engine's implementations to a file that may be shown the type, and none to another", async () => {
		const source = fakeSource([owner, inB, inC]);
		const request = { file: "/b/Asker.cls", text: "", offset: 0 };
		const answer = (await implementationsAtName(
			source,
			{},
			request,
			false,
			() => false,
		)) as Location[];
		expect(answer.map(({ uri }) => uri)).toEqual([
			pathToFileURL(inB.file).href,
			pathToFileURL(inC.file).href,
		]);
		expect(
			await implementationsAtName(
				source,
				{},
				{ ...request, file: "/c/Asker.cls" },
				false,
				() => false,
			),
		).toBe(null);
	});

	describe("member implementations", () => {
		const member = (file: string, name: string, kind: ApexItem["kind"]) => ({
			...item(file, name),
			kind,
		});
		const method = member("/a/Owner.cls", "run", "method");
		const override = member("/b/InB.cls", "run", "method");
		const unfinished = member("/c/InC.cls", "run", "method");
		const request = { file: "/b/Asker.cls", text: "", offset: 0 };
		const sourceOf = (
			answered: ReadonlyArray<{
				item: ApexItem;
				class: "confirmed" | "possible";
			}>,
			at: ApexItem = method,
		) =>
			fakeSource([method], {
				apexItemsAt: () => ({ items: [{ item: at, class: "confirmed" }] }),
				apexImplementationsAt: () => ({ items: answered, complete: true }),
			});
		const urisOf = async (source: TypeHierarchySource, asker = request) =>
			(
				(await implementationsAtName(source, {}, asker, false, () => false)) as
					| Location[]
					| null
			)?.map(({ uri }) => uri);

		it("leaves out a possible item", async () => {
			const source = sourceOf([
				{ item: override, class: "confirmed" },
				{ item: unfinished, class: "possible" },
			]);
			expect(await urisOf(source)).toEqual([pathToFileURL(override.file).href]);
		});

		it("answers an empty list when the engine lists none", async () => {
			expect(await urisOf(sourceOf([]))).toEqual([]);
		});

		it("gives nothing at a constructor or a field", async () => {
			for (const kind of ["constructor", "field"] as const) {
				const source = sourceOf(
					[{ item: override, class: "confirmed" }],
					member("/a/Owner.cls", "Owner", kind),
				);
				expect(await urisOf(source)).toBeUndefined();
			}
		});

		it("lists to an asker that may be shown the member's type, and none to another", async () => {
			const source = sourceOf([{ item: override, class: "confirmed" }]);
			expect(await urisOf(source)).toEqual([pathToFileURL(override.file).href]);
			expect(await urisOf(source, { ...request, file: "/c/Asker.cls" })).toBe(
				undefined,
			);
		});
	});

	it("prepares nothing the asking file may not be shown", async () => {
		const source = fakeSource([owner]);
		expect(
			await prepareTypeHierarchy(
				source,
				{},
				{ file: "/c/Asker.cls", text: "", offset: 0 },
				() => false,
			),
		).toBe(null);
	});

	it("prepares nothing at a sole candidate whose parameter list is unfinished", async () => {
		const source = fakeSource([owner], {
			apexItemsAt: () => ({
				items: [{ item: owner, class: "incomplete" }],
			}),
		});
		expect(
			await prepareTypeHierarchy(
				source,
				{},
				{ file: "/a/Asker.cls", text: "", offset: 0 },
				() => false,
			),
		).toBe(null);
	});

	it("answers RequestCancelled once cancelled during the reads", async () => {
		const source = fakeSource([owner, inB]);
		const answer = await relatedTypes(
			source,
			{},
			prepared(owner),
			"subtypes",
			() => true,
		);
		expect(answer).toBeInstanceOf(ResponseError);
		expect((answer as ResponseError<void>).code).toBe(
			LSPErrorCodes.RequestCancelled,
		);
	});
});
