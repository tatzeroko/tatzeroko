import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type ApexSchema,
	generateTypings,
	HostWorkspace,
	isApexFile,
	isNamedByPath,
	type SalesforceProject,
	scanWorkspace,
} from "@tatzeroko/core";
import { describe, expect, it } from "vitest";
import { TextDocument } from "vscode-languageserver-textdocument";
import {
	type ApexDocuments,
	ARTIFACTS,
	type BackendKind,
	loadBackend,
	type OffsetChange,
	type SemanticWorkspace,
} from "../src";
import { checkOutline, watchStoreAnswers } from "./outline";

/**
 * Open documents in both builds, changed as an editor changes them: after
 * every change, the text LSP's own text documents hold, and the tree a fresh
 * parse of that text gives (the store checks it when asked to verify). A
 * workspace updated from the store answers as one given the text. Generated declarations must not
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

const NO_OBJECTS: ApexSchema = {
	object: () => undefined,
	childRelationship: () => undefined,
	objectNames: () => [],
	childRelationshipNames: () => [],
};

/** Offsets apart at which two workspaces are asked the same questions. */
const QUESTION_STEP = 97;

/** What a workspace answers across a file. */
const answers = (workspace: SemanticWorkspace, file: string, text: string) => {
	const asked: unknown[] = [];
	for (let offset = 0; offset <= text.length; offset += QUESTION_STEP) {
		asked.push(
			workspace.namesAt(file, text, offset),
			workspace.completionAt(file, text, offset),
			workspace.signatureHelpAt(file, text, offset),
		);
	}
	return asked;
};

/**
 * Edits a document `STEPS` times, a change at a time, checking the store
 * after every change; `after` sees each change's outcome.
 */
function edit(
	documents: ApexDocuments,
	name: string,
	text: string,
	seed: number,
	after: (
		changed: ReturnType<ApexDocuments["change"]>,
		text: string,
	) => void = () => {},
) {
	{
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
				expect(documents.holds(name, current), name).toBe(true);
				expect(documents.holds(name, `${current} `), name).toBe(false);
				after(changed, current);
			}
		}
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
				edit(documents, name, text, seed++);
			}
			expect(documents.size).toBe(0);
		} finally {
			documents.dispose();
		}
	});

	it("indexes an edited document as its text is indexed", () => {
		const runtime = backend.createRuntime(1);
		const documents = backend.createDocuments();
		const updated = runtime.createSemanticWorkspace(NO_OBJECTS);
		const given = runtime.createSemanticWorkspace(NO_OBJECTS);
		try {
			let seed = 0x5eed_0101;
			for (const name of conformanceInputs()) {
				const text = readFileSync(join(CONFORMANCE, name), "utf8");
				edit(documents, name, text, seed++, (_, current) => {
					const report = updated.updateFileFromDocument(name, documents);
					expect(report, name).toEqual(given.updateFile(name, current));
				});
				const last = "class Last { void m(Last other) { other.m(null); } }";
				documents.open(name, 1, last);
				updated.updateFileFromDocument(name, documents);
				given.updateFile(name, last);
				expect(answers(updated, name, last)).toEqual(
					answers(given, name, last),
				);
				documents.open(name, 2, text);
				updated.updateFileFromDocument(name, documents);
				given.updateFile(name, text);
				expect(answers(updated, name, text), name).toEqual(
					answers(given, name, text),
				);
				documents.close(name);
			}
		} finally {
			documents.dispose();
			runtime.dispose();
		}
	});

	it("outlines an edited document from what the store keeps as from its text", () => {
		const runtime = backend.createRuntime(1);
		const documents = backend.createDocuments();
		const kept = runtime.createSemanticWorkspace(NO_OBJECTS);
		const given = runtime.createSemanticWorkspace(NO_OBJECTS);
		const storeAnswers = watchStoreAnswers(kind, artifacts);
		try {
			let seed = 0x5eed_0201;
			let outlines = 0;
			for (const name of conformanceInputs()) {
				const text = readFileSync(join(CONFORMANCE, name), "utf8");
				edit(documents, name, text, seed++, (_, current) => {
					// The store answers questions with this text from its facts.
					kept.updateFileFromDocument(name, documents, {
						file: name,
						text: current,
					});
					const outline = kept.documentSymbols(name, current);
					expect(outline, name).toEqual(given.documentSymbols(name, current));
					checkOutline(current, outline, name);
					outlines++;
				});
			}
			expect(outlines).toBeGreaterThan(1000);
			// Each outline of `kept` came from the store, none of `given`'s.
			expect(storeAnswers).toHaveBeenCalledTimes(outlines);
		} finally {
			storeAnswers.mockRestore();
			documents.dispose();
			runtime.dispose();
		}
	});

	it("repairs an incomplete method like a fresh parse", () => {
		const documents = backend.createDocuments(true);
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
			documents.open("fresh.cls", 1, `${source} }`);
			expect(documents.diagnostics("incomplete.cls")).toEqual(
				documents.diagnostics("fresh.cls"),
			);
		} finally {
			documents.dispose();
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
			expect(documents.holds("A.cls", "'😀'")).toBe(false);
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
		const runtime = backend.createRuntime(1);
		let engine: SemanticWorkspace | undefined;
		const workspace = new HostWorkspace((schema) => {
			engine = runtime.createSemanticWorkspace(schema);
			return engine;
		});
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
							apex: workspace.apex,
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
					documents,
					file,
					texts.get(file) ?? "",
					seed++,
					(changed, text) => {
						// As the server indexes an open document.
						workspace.update(file, text, () => {
							engine?.updateFileFromDocument(file, documents);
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
			runtime.dispose();
		}
		expect(unchanged).toBeGreaterThan(0);
	});
});
