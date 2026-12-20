import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	decodeApexFacts,
	generateTypings,
	isApexFile,
	isNamedByPath,
	type SalesforceProject,
	SemanticWorkspace,
	SymbolPool,
	scanWorkspace,
} from "@tatzeroko/core";
import { describe, expect, it } from "vitest";
import { TextDocument } from "vscode-languageserver-textdocument";
import {
	type ApexDocuments,
	ARTIFACTS,
	type Backend,
	type BackendKind,
	loadBackend,
	type OffsetChange,
} from "../src";

/**
 * Open documents in both builds, changed as an editor changes them: after
 * every change, the text LSP's own text documents hold, and the facts a
 * fresh extraction of that text gives. Generated declarations must not
 * change when a change says they did not.
 */
const CONFORMANCE = join(__dirname, "..", "conformance", "apex");
const WORKSPACE = join(
	__dirname,
	"..",
	"..",
	"tatzeroko-vscode",
	"test-fixtures",
	"apex-workspace",
);
const artifacts = process.env.TATZEROKO_ARTIFACTS ?? ARTIFACTS;
/** Editing steps per file; each types, deletes or pastes at one place. */
const STEPS = 60;
/** What a step types or pastes. */
const SNIPPETS = [
	"x",
	"Integer total = 0;",
	"if (a > b) {",
	"}",
	"(",
	")",
	"'é😀'",
	"/** Doc. */",
	"\n\t\t",
	"\r\n",
	"public void added(String s) { }",
	"@AuraEnabled",
	"List<Map<String, Id>> m;",
	"System.debug(",
];

/** A deterministic generator, so a failure reproduces. */
const random = (seed: number) => {
	let state = seed;
	return () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) / 2 ** 32;
	};
};

/** A replacement of `[start, end)` in the text as it is when it applies. */
type Splice = { start: number; end: number; text: string };

/**
 * The changes of one editing step on `text`, each against the text the
 * previous left: typing a snippet a character at a time, deleting characters
 * backwards one at a time, or pasting over a selection.
 */
function* step(original: string, next: () => number): Generator<Splice> {
	let text = original;
	let at = Math.floor(next() * (text.length + 1));
	// Not between the halves of a surrogate pair: an editor never puts the cursor there.
	if (/[\udc00-\udfff]/.test(text[at] ?? "")) {
		at--;
	}
	const snippet = SNIPPETS[Math.floor(next() * SNIPPETS.length)];
	const choice = next();
	if (choice < 0.5) {
		for (const character of snippet) {
			yield { start: at, end: at, text: character };
			at += character.length;
		}
	} else if (choice < 0.8) {
		const count = 1 + Math.floor(next() * 6);
		for (let n = 0; n < count && at > 0; n++) {
			const width = /[\udc00-\udfff]/.test(text[at - 1]) && at > 1 ? 2 : 1;
			yield { start: at - width, end: at, text: "" };
			text = text.slice(0, at - width) + text.slice(at);
			at -= width;
		}
	} else {
		let end = Math.min(text.length, at + Math.floor(next() * 40));
		if (/[\udc00-\udfff]/.test(text[end] ?? "")) {
			end++;
		}
		yield { start: at, end, text: snippet };
	}
}

/** Facts as core keeps them, from one encoding, with a fresh pool. */
const decoded = (
	encoded: Parameters<typeof decodeApexFacts>[0],
	text: string,
) => decodeApexFacts(encoded, [text], new SymbolPool())[0];

/**
 * Edits a document `STEPS` times, a change at a time, checking the store
 * after every change; `after` sees each change's outcome.
 */
function edit(
	backend: Backend,
	documents: ApexDocuments,
	name: string,
	text: string,
	seed: number,
	after: (
		changed: ReturnType<ApexDocuments["change"]>,
		text: string,
	) => void = () => {},
) {
	const fresh = backend.createFactsExtractor(1);
	try {
		let document = TextDocument.create(name, "apex", 1, text);
		documents.open(name, 1, text);
		const next = random(seed);
		for (let n = 0; n < STEPS; n++) {
			for (const splice of step(document.getText(), next)) {
				// As the server does: LSP's change, read into offsets by its own document.
				const change = {
					range: {
						start: document.positionAt(splice.start),
						end: document.positionAt(splice.end),
					},
					text: splice.text,
				};
				const offsets: OffsetChange = {
					range: [
						document.offsetAt(change.range.start),
						document.offsetAt(change.range.end),
					],
					text: change.text,
				};
				const version = document.version + 1;
				document = TextDocument.update(document, [change], version);
				const changed = documents.change(name, version, [offsets]);
				const current = document.getText();
				expect(changed.mismatches, name).toBe(0);
				expect(documents.text(name), name).toBe(current);
				const facts = documents.facts(name);
				expect(facts && decoded(facts, current), name).toEqual(
					decoded(fresh.extract([current]), current),
				);
				after(changed, current);
			}
		}
	} finally {
		fresh.dispose();
	}
	expect(documents.close(name)).toBe(true);
}

const conformanceInputs = () =>
	readdirSync(CONFORMANCE).filter((name) => !/\.(tokens|facts)$/.test(name));

describe.each<BackendKind>(["native", "wasm"])("the %s build", (kind) => {
	const backend = loadBackend(kind, artifacts);

	it("keeps an edited document what the editor holds, parsed afresh", () => {
		const documents = backend.createDocuments(true);
		try {
			let seed = 0x5eed_0001;
			for (const name of conformanceInputs()) {
				const text = readFileSync(join(CONFORMANCE, name), "utf8");
				edit(backend, documents, name, text, seed++);
			}
			expect(documents.size).toBe(0);
		} finally {
			documents.dispose();
		}
	});

	it("answers position syntax after every edit as a document opened afresh does", () => {
		const documents = backend.createDocuments();
		const fresh = backend.createDocuments();
		try {
			let seed = 0x5eed_0101;
			for (const name of conformanceInputs().slice(0, 6)) {
				const text = readFileSync(join(CONFORMANCE, name), "utf8");
				edit(backend, documents, name, text, seed++, (_, current) => {
					const version = documents.version(name) ?? -1;
					fresh.open("fresh", 1, current);
					// Every 7th offset and the last few, where the edit's text ends.
					for (let offset = 0; offset <= current.length; offset++) {
						if (offset % 7 !== 0 && offset < current.length - 3) {
							continue;
						}
						expect(
							documents.positionSyntax(name, version, offset),
							`${name} at ${offset}`,
						).toEqual(fresh.positionSyntax("fresh", 1, offset));
					}
					fresh.close("fresh");
				});
			}
		} finally {
			documents.dispose();
			fresh.dispose();
		}
	});

	it("answers position syntax only at the document's version and within its text", () => {
		const documents = backend.createDocuments();
		try {
			const text = "class C { void m() { a.b(1, |); } }";
			const offset = text.indexOf("|");
			documents.open("c", 4, text.replace("|", ""));
			expect(documents.positionSyntax("c", 3, offset)).toBeUndefined();
			expect(documents.positionSyntax("c", 4, text.length + 5)).toBeUndefined();
			expect(documents.positionSyntax("other", 4, offset)).toBeUndefined();
			expect(documents.positionSyntax("c", 4, offset)).toEqual({
				completion: { kind: "argument" },
				call: {
					isNew: false,
					name: [23, 24],
					open: 24,
					activeParameter: 1,
					isClosed: true,
				},
				isInBind: false,
			});
		} finally {
			documents.dispose();
		}
	});

	it("gives position syntax ranges in UTF-16", () => {
		const documents = backend.createDocuments();
		try {
			// Before the receiver: two characters outside the BMP and one inside.
			const text = "class C { void m() { String s = '😀😀é'; s.| } }";
			const offset = text.indexOf("|");
			documents.open("c", 1, text.replace("|", ""));
			const syntax = documents.positionSyntax("c", 1, offset);
			expect(syntax?.completion).toEqual({
				kind: "member",
				receiver: [offset - 2, offset - 1],
			});
		} finally {
			documents.dispose();
		}
	});

	it("repairs an incomplete method like a fresh parse", () => {
		const documents = backend.createDocuments(true);
		const fresh = backend.createDocuments(true);
		const source = "class C { void broken() { if (ready { work(); }";
		try {
			documents.open("incomplete.cls", 1, source);
			const offset = source.length;
			const changed = documents.change("incomplete.cls", 2, [
				{
					range: [offset, offset],
					text: " }",
				},
			]);
			expect(changed.mismatches).toBe(0);
			const text = `${source} }`;
			fresh.open("fresh.cls", 1, text);
			expect(documents.facts("incomplete.cls")).toEqual(
				fresh.facts("fresh.cls"),
			);
		} finally {
			documents.dispose();
			fresh.dispose();
		}
	});

	it("refuses a stale version and an offset inside a surrogate pair, and closes", () => {
		const documents = backend.createDocuments();
		try {
			const insert = (offset: number): OffsetChange => ({
				range: [offset, offset],
				text: "x",
			});
			documents.open("A.cls", 2, "'😀'");
			expect(() => documents.change("A.cls", 2, [insert(0)])).toThrow(
				/version/,
			);
			expect(documents.text("A.cls")).toBeUndefined();
			documents.open("A.cls", 2, "'😀'");
			expect(() => documents.change("A.cls", 3, [insert(2)])).toThrow(
				/surrogate/,
			);
			expect(documents.text("A.cls")).toBeUndefined();
			expect(() => documents.change("A.cls", 4, [insert(0)])).toThrow(
				/not open/,
			);
		} finally {
			documents.dispose();
		}
	});

	it("lists declarations around an offset and diagnostics in UTF-16 offsets", () => {
		const documents = backend.createDocuments();
		try {
			const text = "/* é😀 */ public class C { void m() { if (x) { } }";
			documents.open("C.cls", 1, text);
			expect(
				documents
					.enclosing("C.cls", text.indexOf("if"))
					?.map(({ kind, name, nameOffset }) => [kind, name, nameOffset]),
			).toEqual([
				["method", "m", text.indexOf("m()")],
				["class", "C", text.indexOf("C {")],
			]);
			const diagnostics = documents.diagnostics("C.cls") ?? [];
			expect(diagnostics.length).toBeGreaterThan(0);
			expect(diagnostics.every(({ offset }) => offset <= text.length)).toBe(
				true,
			);
			expect(documents.heapBytes).toBeGreaterThan(text.length);
		} finally {
			documents.dispose();
		}
	});

	it("says declarations are unchanged only when the generated declarations are", async () => {
		const scan = await scanWorkspace([WORKSPACE]);
		const workspace = new SemanticWorkspace();
		workspace.setModel(scan.model);
		const texts = new Map<string, string>();
		for (const file of [
			...scan.apexFiles,
			...scan.lwcFiles,
			...scan.sobjectFiles,
			...scan.linkFiles,
		].sort()) {
			const text = isNamedByPath(file) ? "" : readFileSync(file, "utf8");
			texts.set(file, text);
			workspace.update(file, text);
		}
		const typings = () =>
			JSON.stringify(
				scan.model.projects.map((project: SalesforceProject) =>
					generateTypings(
						{
							model: workspace.model,
							index: workspace.apex,
							lwc: workspace.lwc,
							sobjects: workspace.sobjects,
							named: workspace.named,
						},
						project,
					),
				),
			);

		const documents = backend.createDocuments(true);
		let unchanged = 0;
		try {
			let seed = 0x5eed_1001;
			for (const file of scan.apexFiles.filter(isApexFile)) {
				let previous = typings();
				edit(
					backend,
					documents,
					file,
					texts.get(file) ?? "",
					seed++,
					(changed, text) => {
						// Indexed from the store's facts, as the server would index an open document.
						workspace.updateAll([[file, text]], () => {
							const facts = documents.facts(file);
							if (!facts) {
								throw new Error(`${file} is not open`);
							}
							return facts;
						});
						const current = typings();
						if (!changed.declarations) {
							unchanged++;
							expect(current, file).toBe(previous);
						}
						previous = current;
					},
				);
				workspace.update(file, texts.get(file) ?? "");
			}
		} finally {
			documents.dispose();
		}
		expect(unchanged).toBeGreaterThan(0);
	});
});
