import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ARTIFACTS, addonName, type BackendKind, loadBackend } from "../src";
import { checkOutline } from "./outline";
import {
	filesMentioningInPages,
	incomingCallsInWindows,
	occurrencesInWindows,
} from "./windows";

/**
 * Both builds against each other, and against the tokens recorded from the
 * TypeScript lexer they replaced; the crate's own tests compare the facts
 * recorded with them. Run after `build:rust`; a missing build fails here
 * rather than being skipped. `test:corpora` compares whole projects.
 */
const CONFORMANCE = join(__dirname, "..", "conformance", "apex");
/** Classes that call each other's methods and constructors, for incoming calls. */
const CALLING_CLASSES: Readonly<Record<string, string>> = {
	"Shape.cls": "public interface Shape { Decimal area(); }",
	"Base.cls":
		"public virtual class Base implements Shape {\n\tpublic virtual Decimal area() { return 0; }\n\tpublic Decimal twice() { return area() * 2; }\n}",
	"Square.cls":
		"public class Square extends Base {\n\tDecimal side;\n\tpublic Square(Decimal side) { this.side = side; }\n\tpublic Square() { this(1); }\n\tpublic override Decimal area() { return side * side + super.area(); }\n}",
	"Totals.cls":
		"public class Totals {\n\tShape first = new Square(2);\n\t{ new Square().twice(); }\n\tpublic static Decimal sum(List<Shape> shapes, Base base, Square square) {\n\t\tDecimal total = base.area() + square.area() + square.twice();\n\t\tfor (Shape shape : shapes) { total += shape.area(); }\n\t\treturn total + new Square(3).area();\n\t}\n}",
	"Run.trigger":
		"trigger Run on Account (before insert) {\n\tTotals.sum(new List<Shape>(), new Square(), new Square(4));\n}",
};
/** Enough random texts to reach lone surrogates and unterminated literals often. */
const RANDOM_TEXTS = 2000;
const RANDOM_LENGTH = 300;
/** Points per conformance input at which `damaged` cuts or inserts. */
const DAMAGE_POINTS = 40;
/** Apex-like code units, weighted so that literals and comments occur often. */
const ALPHABET = "ab_$09 .\n'\\/*<>=(){};é";

/**
 * Damaged versions of a text: cut at regular points, and with a brace,
 * parenthesis, quote or annotation sign inserted there.
 */
function* damaged(text: string): Generator<string> {
	const step = Math.max(1, Math.floor(text.length / DAMAGE_POINTS));
	for (let at = 0; at < text.length; at += step) {
		yield text.slice(0, at);
		for (const insert of ["{", "}", "(", "'", "@", "/*"]) {
			yield text.slice(0, at) + insert + text.slice(at);
		}
	}
}

/** A deterministic generator, so a failure reproduces. */
function* randomTexts(): Generator<string> {
	let seed = 0x2f6b_1a37;
	const next = () => {
		seed ^= seed << 13;
		seed ^= seed >>> 17;
		seed ^= seed << 5;
		return seed >>> 0;
	};
	for (let n = 0; n < RANDOM_TEXTS; n++) {
		const units: number[] = [];
		const length = next() % RANDOM_LENGTH;
		for (let i = 0; i < length; i++) {
			// One unit in eight is arbitrary, lone surrogates among them.
			units.push(
				next() % 8 === 0
					? next() & 0xffff
					: ALPHABET.charCodeAt(next() % ALPHABET.length),
			);
		}
		yield String.fromCharCode(...units);
	}
}

/** The conformance inputs, without what was recorded of them. */
const inputs = () => {
	const names = readdirSync(CONFORMANCE).filter(
		(name) => !/\.(tokens|facts)$/.test(name),
	);
	expect(names.length).toBeGreaterThanOrEqual(7);
	return names;
};

describe("addon names", () => {
	it("name the platform and architecture, and on Linux the C library", () => {
		expect(addonName("darwin", "arm64")).toBe("tatzeroko.darwin-arm64.node");
		expect(addonName("win32", "x64")).toBe("tatzeroko.win32-x64.node");
		expect(addonName("linux", "x64", "gnu")).toBe(
			"tatzeroko.linux-x64-gnu.node",
		);
		expect(addonName("linux", "arm64", "musl")).toBe(
			"tatzeroko.linux-arm64-musl.node",
		);
	});
});

/**
 * The builds tested: `build:rust`'s, or those of a packaged extension, whose
 * `artifacts` folder `TATZEROKO_ARTIFACTS` names.
 */
const artifacts = process.env.TATZEROKO_ARTIFACTS ?? ARTIFACTS;

describe.each<BackendKind>(["native", "wasm"])("the %s build", (kind) => {
	const backend = loadBackend(kind, artifacts);
	const other = loadBackend(kind === "native" ? "wasm" : "native", artifacts);

	it("reads random text as the other build does, lone surrogates included", () => {
		const documents = backend.createDocuments();
		const otherDocuments = other.createDocuments();
		try {
			for (const text of randomTexts()) {
				const label = JSON.stringify(text);
				expect(backend.extractFacts(text), label).toEqual(
					other.extractFacts(text),
				);
				// The syntax tree covers every token, so its errors and their
				// offsets compare the whole text.
				documents.open("random.cls", 1, text);
				otherDocuments.open("random.cls", 1, text);
				expect(documents.text("random.cls"), label).toBe(
					otherDocuments.text("random.cls"),
				);
				expect(documents.diagnostics("random.cls"), label).toEqual(
					otherDocuments.diagnostics("random.cls"),
				);
			}
		} finally {
			documents.dispose();
			otherDocuments.dispose();
		}
	});

	it("extracts facts from damaged text as the other build does, names in place", () => {
		let texts = 0;
		for (const name of inputs()) {
			for (const text of damaged(
				readFileSync(join(CONFORMANCE, name), "utf8"),
			)) {
				const facts = backend.extractFacts(text);
				expect(facts, JSON.stringify(text)).toEqual(other.extractFacts(text));
				for (const type of facts.types) {
					expect(text.substr(type.offset, type.name.length)).toBe(type.name);
					expect(type.end).toBeLessThanOrEqual(text.length);
					for (const member of type.members) {
						expect(text.substr(member.offset, member.name.length)).toBe(
							member.name,
						);
					}
				}
				texts++;
			}
		}
		expect(texts).toBeGreaterThan(1000);
	});

	it("outlines random and damaged text as the other build does, names in place", () => {
		const noObjects = {
			object: () => undefined,
			childRelationship: () => undefined,
			objectNames: () => [],
			childRelationshipNames: () => [],
		};
		const runtime = backend.createRuntime(1);
		const otherRuntime = other.createRuntime(1);
		const workspace = runtime.createSemanticWorkspace(noObjects);
		const otherWorkspace = otherRuntime.createSemanticWorkspace(noObjects);
		try {
			const texts = [...randomTexts()];
			for (const name of inputs()) {
				texts.push(...damaged(readFileSync(join(CONFORMANCE, name), "utf8")));
			}
			let symbols = 0;
			let incomplete = 0;
			for (const text of texts) {
				const label = JSON.stringify(text);
				const outline = workspace.documentSymbols("C.cls", text);
				expect(outline, label).toEqual(
					otherWorkspace.documentSymbols("C.cls", text),
				);
				symbols += checkOutline(text, outline, label);
				incomplete += outline.complete ? 0 : 1;
			}
			expect(symbols).toBeGreaterThan(10_000);
			expect(incomplete).toBeGreaterThan(1000);
		} finally {
			runtime.dispose();
			otherRuntime.dispose();
		}
	});

	it("lists workspace symbols as the other build does, names in place", () => {
		const noObjects = {
			object: () => undefined,
			childRelationship: () => undefined,
			objectNames: () => [],
			childRelationshipNames: () => [],
		};
		const runtime = backend.createRuntime(1);
		const otherRuntime = other.createRuntime(1);
		const workspace = runtime.createSemanticWorkspace(noObjects);
		const otherWorkspace = otherRuntime.createSemanticWorkspace(noObjects);
		try {
			const files = new Map<string, string>();
			for (const name of inputs()) {
				const text = readFileSync(join(CONFORMANCE, name), "utf8");
				files.set(`/w/${name}`, text);
				for (const [index, copy] of [...damaged(text)].entries()) {
					files.set(`/w/damaged/${index}/${name}`, copy);
				}
			}
			const layout = {
				projects: [
					{
						root: "/w",
						namespace: "ns",
						units: [
							{
								root: "/w/damaged",
								dependencies: [],
								transitiveDependencies: false,
								packageIds: [],
								versionIds: [],
							},
						],
					},
				],
			};
			for (const each of [workspace, otherWorkspace]) {
				each.setLayout(layout);
				each.indexFiles([...files]);
			}

			let symbols = 0;
			for (const query of ["", "a", "get", "Acc", "gS", "zzqx", "é"]) {
				for (const limit of [0, 1, 256, 100_000]) {
					const answer = workspace.workspaceSymbols(query, limit);
					expect(answer, `${query} ${limit}`).toEqual(
						otherWorkspace.workspaceSymbols(query, limit),
					);
					expect(answer.items.length).toBeLessThanOrEqual(limit);
					for (const symbol of answer.items) {
						const text = files.get(symbol.file) ?? "";
						expect(
							text.substr(symbol.nameOffset, symbol.name.length),
							symbol.file,
						).toBe(symbol.name);
						symbols++;
					}
				}
			}
			expect(symbols).toBeGreaterThan(10_000);

			const all = workspace.workspaceSymbols("", 100_000);
			expect(all.complete).toBe(true);
			for (const symbol of all.items.filter((_, index) => index % 97 === 0)) {
				expect(workspace.workspaceSymbol(symbol.key)).toEqual(symbol);
				expect(otherWorkspace.workspaceSymbol(symbol.key)).toEqual(symbol);
			}
			expect(
				workspace.workspaceSymbol({ file: "/w/none.cls", path: ["none"] }),
			).toBeUndefined();

			const [file, text] = [...files][0];
			expect(workspace.holdsText(file, text)).toBe(true);
			expect(otherWorkspace.holdsText(file, `${text} `)).toBe(false);
			expect(workspace.holdsText("/w/none.cls", text)).toBe(false);
		} finally {
			runtime.dispose();
			otherRuntime.dispose();
		}
	});

	it("names items as the other build does, each inside its range, found again by its key", () => {
		const noObjects = {
			object: () => undefined,
			childRelationship: () => undefined,
			objectNames: () => [],
			childRelationshipNames: () => [],
		};
		const runtime = backend.createRuntime(1);
		const otherRuntime = other.createRuntime(1);
		const workspace = runtime.createSemanticWorkspace(noObjects);
		const otherWorkspace = otherRuntime.createSemanticWorkspace(noObjects);
		try {
			const files = new Map<string, string>();
			/** Every how many offsets a damaged copy is asked at. */
			const damagedStep = 7;
			const steps = new Map<string, number>();
			for (const name of inputs()) {
				const text = readFileSync(join(CONFORMANCE, name), "utf8");
				files.set(`/w/${name}`, text);
				steps.set(`/w/${name}`, 1);
				for (const [index, copy] of [...damaged(text)].entries()) {
					files.set(`/w/damaged/${index}/${name}`, copy);
					steps.set(`/w/damaged/${index}/${name}`, damagedStep);
				}
			}
			for (const each of [workspace, otherWorkspace]) {
				each.indexFiles([...files]);
			}

			let items = 0;
			for (const [file, text] of files) {
				const step = steps.get(file) ?? 1;
				for (let offset = 0; offset <= text.length + 1; offset += step) {
					const answer = workspace.itemsAt(file, text, offset);
					expect(answer, `${file}@${offset}`).toEqual(
						otherWorkspace.itemsAt(file, text, offset),
					);
					for (const { item } of answer.items) {
						const own = files.get(item.file) ?? "";
						expect(own.substr(item.nameOffset, item.name.length)).toBe(
							item.name,
						);
						expect(item.start).toBeLessThanOrEqual(item.nameOffset);
						expect(item.nameOffset).toBeLessThan(item.end);
						expect(item.end).toBeLessThanOrEqual(own.length);
						expect(workspace.itemOf(item.key)).toEqual(item);
						expect(otherWorkspace.itemOf(item.key)).toEqual(item);
						items++;
					}
				}
			}
			expect(items).toBeGreaterThan(1000);
			expect(
				workspace.itemOf({ file: "/w/none.cls", path: ["none"] }),
			).toBeUndefined();
		} finally {
			runtime.dispose();
			otherRuntime.dispose();
		}
	});

	it("answers outgoing calls as the other build does, each site inside its caller", () => {
		const noObjects = {
			object: () => undefined,
			childRelationship: () => undefined,
			objectNames: () => [],
			childRelationshipNames: () => [],
		};
		const runtime = backend.createRuntime(1);
		const otherRuntime = other.createRuntime(1);
		const workspace = runtime.createSemanticWorkspace(noObjects);
		const otherWorkspace = otherRuntime.createSemanticWorkspace(noObjects);
		try {
			const files = new Map<string, string>();
			for (const name of inputs()) {
				const text = readFileSync(join(CONFORMANCE, name), "utf8");
				files.set(`/w/${name}`, text);
				for (const [index, copy] of [...damaged(text)].entries()) {
					files.set(`/w/damaged/${index}/${name}`, copy);
				}
			}
			for (const each of [workspace, otherWorkspace]) {
				each.indexFiles([...files]);
			}

			let sites = 0;
			for (const symbol of workspace.workspaceSymbols("", 1_000_000).items) {
				const text = files.get(symbol.file) ?? "";
				const label = `${symbol.file}@${symbol.nameOffset}`;
				const answer = workspace.callsFrom(symbol.key, text);
				expect(answer, label).toEqual(
					otherWorkspace.callsFrom(symbol.key, text),
				);
				const caller = workspace.itemOf(symbol.key);
				if (!answer || !caller) {
					throw new Error(`${label}: no calls for an indexed declaration`);
				}
				const inside = (site: number) =>
					caller.start <= site && site < caller.end;
				for (const callee of answer.items) {
					expect(callee.via !== undefined, label).toBe(
						callee.class === "possible",
					);
					expect(callee.sites.every(inside), label).toBe(true);
					sites += callee.sites.length;
				}
				for (const call of [...answer.ambiguous, ...answer.unresolved]) {
					expect(inside(call.site), label).toBe(true);
					sites++;
				}
				// A text other than the one indexed is not read.
				expect(workspace.callsFrom(symbol.key, `${text} `)).toBeUndefined();
			}
			expect(sites).toBeGreaterThan(100);
		} finally {
			runtime.dispose();
			otherRuntime.dispose();
		}
	});

	it("answers type hierarchies and implementations as the other build does", () => {
		const noObjects = {
			object: () => undefined,
			childRelationship: () => undefined,
			objectNames: () => [],
			childRelationshipNames: () => [],
		};
		const runtime = backend.createRuntime(1);
		const otherRuntime = other.createRuntime(1);
		const workspace = runtime.createSemanticWorkspace(noObjects);
		const otherWorkspace = otherRuntime.createSemanticWorkspace(noObjects);
		try {
			const files = new Map<string, string>();
			for (const name of inputs()) {
				const text = readFileSync(join(CONFORMANCE, name), "utf8");
				files.set(`/w/${name}`, text);
				for (const [index, copy] of [...damaged(text)].entries()) {
					files.set(`/w/damaged/${index}/${name}`, copy);
				}
			}
			for (const each of [workspace, otherWorkspace]) {
				each.indexFiles([...files]);
			}
			const typeKinds = new Set(["class", "interface", "enum", "trigger"]);
			const types = workspace
				.workspaceSymbols("", 100_000)
				.items.filter((symbol) => typeKinds.has(symbol.kind));
			expect(types.length).toBeGreaterThan(1000);
			let answered = 0;
			for (const symbol of types) {
				const label = JSON.stringify(symbol.key);
				const above = workspace.supertypes(symbol.key);
				expect(above, label).toEqual(otherWorkspace.supertypes(symbol.key));
				answered += above ? 1 : 0;
				const below = workspace.subtypes(symbol.key);
				expect(below, label).toEqual(otherWorkspace.subtypes(symbol.key));
				for (const { item } of below?.items ?? []) {
					const parents = workspace.supertypes(item.key)?.items ?? [];
					expect(
						parents.some(
							(parent) =>
								JSON.stringify(parent.item.key) === JSON.stringify(symbol.key),
						),
						label,
					).toBe(true);
				}
				const text = files.get(symbol.file) ?? "";
				expect(
					workspace.implementationsAt(symbol.file, text, symbol.nameOffset),
					label,
				).toEqual(
					otherWorkspace.implementationsAt(
						symbol.file,
						text,
						symbol.nameOffset,
					),
				);
			}
			// Every type answers; the inputs declare few types below others,
			// and test:corpora checks edges on whole projects.
			expect(answered).toBe(types.length);

			// A method's or property's implementations, at its name.
			const members = workspace
				.workspaceSymbols("", 100_000)
				.items.filter(({ kind }) => kind === "method" || kind === "property");
			expect(members.length).toBeGreaterThan(1000);
			let listed = 0;
			for (const symbol of members) {
				const text = files.get(symbol.file) ?? "";
				const found = workspace.implementationsAt(
					symbol.file,
					text,
					symbol.nameOffset,
				);
				expect(found, JSON.stringify(symbol.key)).toEqual(
					otherWorkspace.implementationsAt(
						symbol.file,
						text,
						symbol.nameOffset,
					),
				);
				listed += found?.items.length ?? 0;
			}
			expect(listed).toBeGreaterThan(0);
		} finally {
			runtime.dispose();
			otherRuntime.dispose();
		}
	});

	it("answers incoming calls as the other build does, each site inside its caller", () => {
		const noObjects = {
			object: () => undefined,
			childRelationship: () => undefined,
			objectNames: () => [],
			childRelationshipNames: () => [],
		};
		const runtime = backend.createRuntime(1);
		const otherRuntime = other.createRuntime(1);
		const workspace = runtime.createSemanticWorkspace(noObjects);
		const otherWorkspace = otherRuntime.createSemanticWorkspace(noObjects);
		try {
			// The inputs seldom call their own methods: calls between classes,
			// through an interface and a virtual base, and constructors too.
			const files = new Map<string, string>();
			const sources: Array<[string, string]> = [
				...inputs().map((name): [string, string] => [
					name,
					readFileSync(join(CONFORMANCE, name), "utf8"),
				]),
				...Object.entries(CALLING_CLASSES),
			];
			for (const [name, text] of sources) {
				files.set(`/w/${name}`, text);
				for (const [index, copy] of [...damaged(text)].entries()) {
					files.set(`/w/damaged/${index}/${name}`, copy);
				}
			}
			for (const each of [workspace, otherWorkspace]) {
				each.indexFiles([...files]);
			}

			let sites = 0;
			const callees = workspace.workspaceSymbols("", 1_000_000).items.filter(
				(symbol) =>
					(symbol.kind === "method" || symbol.kind === "constructor") &&
					// Each damaged copy is still searched for them.
					!symbol.file.startsWith("/w/damaged/"),
			);
			for (const symbol of callees) {
				const callee = workspace.itemOf(symbol.key);
				if (!callee) {
					throw new Error(`${symbol.file}: no item for an indexed declaration`);
				}
				const relations = workspace.relations([
					{ file: callee.file, offset: callee.nameOffset },
				]);
				const mentioning = workspace.filesMentioning(callee.name);
				for (const each of [workspace, otherWorkspace]) {
					for (const limit of [1, 3]) {
						expect(
							filesMentioningInPages(each, callee.name, limit),
							`${callee.name}, pages of ${limit}`,
						).toEqual(mentioning);
					}
				}
				for (const file of mentioning) {
					const text = files.get(file) ?? "";
					const label = `${callee.name} in ${file}`;
					const answer = workspace.incomingCallsIn(
						file,
						text,
						symbol.key,
						relations,
					);
					expect(answer, label).toEqual(
						otherWorkspace.incomingCallsIn(file, text, symbol.key, relations),
					);
					// Windows of the occurrences list together what one question does.
					for (const each of [workspace, otherWorkspace]) {
						for (const isType of [false, true]) {
							expect(
								occurrencesInWindows(each, file, text, callee.name, isType, 2),
								`${label}, places`,
							).toEqual(workspace.occurrences(file, text, callee.name, isType));
						}
						for (const limit of [1, 2]) {
							expect(
								incomingCallsInWindows(
									each,
									file,
									text,
									symbol.key,
									relations,
									limit,
								),
								`${label}, windows of ${limit}`,
							).toEqual(answer);
						}
					}
					if (!answer) {
						throw new Error(`${label}: no calls for the indexed text`);
					}
					for (const site of answer.sites) {
						const { caller } = site;
						expect(caller.file, label).toBe(file);
						expect(caller.start <= site.offset, label).toBe(true);
						expect(site.offset < caller.end, label).toBe(true);
						expect(text.substr(site.offset, callee.name.length), label).toBe(
							callee.name,
						);
						expect(site.via !== undefined, label).toBe(
							site.class === "possible",
						);
						sites++;
					}
					// A text other than the one indexed is not read.
					expect(
						workspace.incomingCallsIn(file, `${text} `, symbol.key, relations),
					).toBeUndefined();
				}
			}
			expect(sites).toBeGreaterThan(100);
		} finally {
			runtime.dispose();
			otherRuntime.dispose();
		}
	});

	it("gives the same facts on every call", () => {
		const text = readFileSync(join(CONFORMANCE, "declarations.cls"), "utf8");
		const first = backend.extractFacts(text);
		for (let i = 0; i < 200; i++) {
			expect(backend.extractFacts(text)).toEqual(first);
		}
	});
});
