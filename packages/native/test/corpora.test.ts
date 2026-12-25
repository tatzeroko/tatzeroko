import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ARTIFACTS, type BackendKind, loadBackend } from "../src";
import { checkOutline, watchStoreAnswers } from "./outline";
import {
	filesMentioningInPages,
	incomingCallsInWindows,
	occurrencesInWindows,
} from "./windows";

/**
 * Both builds against each other on every Apex file of whole projects: the
 * folder TATZEROKO_CORPORA names, such as the corpora
 * `scripts/core-baseline.mjs` clones. `test:corpora` runs this file alone;
 * without the folder it fails. `scripts/compare-core.mjs` compares
 * them with the engine they replaced.
 */
const corpora = process.env.TATZEROKO_CORPORA;
if (!corpora) {
	throw new Error("set TATZEROKO_CORPORA to a folder of Salesforce projects");
}

/** Every Apex file below a folder, outside `.git` and `node_modules`. */
function* apexFiles(folder: string): Generator<string> {
	for (const name of readdirSync(folder)) {
		const path = join(folder, name);
		if (name === ".git" || name === "node_modules") {
			continue;
		}
		if (statSync(path).isDirectory()) {
			yield* apexFiles(path);
		} else if (/\.(cls|trigger|apex)$/i.test(name)) {
			yield path;
		}
	}
}

it("gives the same facts for every Apex file on both builds", () => {
	const native = loadBackend("native");
	const wasm = loadBackend("wasm");
	let files = 0;
	for (const path of apexFiles(corpora)) {
		const text = readFileSync(path, "utf8");
		expect(wasm.extractFacts(text), path).toEqual(native.extractFacts(text));
		files++;
	}
	expect(files).toBeGreaterThan(0);
});

it("describes every Apex file on both builds as its facts say", () => {
	const native = loadBackend("native");
	const nativeRuntime = native.createRuntime(4);
	const wasmRuntime = loadBackend("wasm").createRuntime();
	try {
		const paths = [...apexFiles(corpora)];
		const texts = paths.map((path) => readFileSync(path, "utf8"));
		const expected = texts.map((text) => {
			const first = native.extractFacts(text).types[0];
			return (
				first && {
					name: first.name,
					offset: first.offset,
					fields: first.members
						.filter(({ kind }) => kind === "field")
						.map(({ name, type, offset }) => [name, type, offset]),
				}
			);
		});
		expect(nativeRuntime.describeObjects(texts)).toEqual(expected);
		expect(wasmRuntime.describeObjects(texts)).toEqual(expected);
		expect(texts.length).toBeGreaterThan(0);
	} finally {
		nativeRuntime.dispose();
		wasmRuntime.dispose();
	}
});

const NO_OBJECTS = {
	object: () => undefined,
	childRelationship: () => undefined,
	objectNames: () => [],
	childRelationshipNames: () => [],
};

it("outlines every Apex file alike on both builds, names inside ranges inside parents", () => {
	const native = loadBackend("native").createRuntime(1);
	const wasm = loadBackend("wasm").createRuntime();
	try {
		const nativeWorkspace = native.createSemanticWorkspace(NO_OBJECTS);
		const wasmWorkspace = wasm.createSemanticWorkspace(NO_OBJECTS);
		let files = 0;
		let symbols = 0;
		for (const path of apexFiles(corpora)) {
			const text = readFileSync(path, "utf8");
			const outline = nativeWorkspace.documentSymbols(path, text);
			expect(wasmWorkspace.documentSymbols(path, text), path).toEqual(outline);
			symbols += checkOutline(text, outline, path);
			files++;
		}
		expect(files).toBeGreaterThan(0);
		expect(symbols).toBeGreaterThan(files);
	} finally {
		native.dispose();
		wasm.dispose();
	}
});

/** More than any corpus declares, so that one answer lists every symbol. */
const EVERY_SYMBOL = 10_000_000;

it("lists every corpus symbol alike on both builds, each name at its offset in the indexed text", () => {
	const native = loadBackend("native").createRuntime(4);
	const wasm = loadBackend("wasm").createRuntime();
	try {
		const nativeWorkspace = native.createSemanticWorkspace(NO_OBJECTS);
		const wasmWorkspace = wasm.createSemanticWorkspace(NO_OBJECTS);
		const files = new Map(
			[...apexFiles(corpora)].map((path) => [
				path.replaceAll("\\", "/"),
				readFileSync(path, "utf8"),
			]),
		);
		nativeWorkspace.indexFiles([...files]);
		wasmWorkspace.indexFiles([...files]);

		const all = nativeWorkspace.workspaceSymbols("", EVERY_SYMBOL);
		expect(all.complete).toBe(true);
		expect(wasmWorkspace.workspaceSymbols("", EVERY_SYMBOL)).toEqual(all);
		for (const symbol of all.items) {
			const text = files.get(symbol.file);
			expect(text, symbol.file).toBeDefined();
			expect(
				text?.substr(symbol.nameOffset, symbol.name.length),
				`${symbol.file}@${symbol.nameOffset}`,
			).toBe(symbol.name);
		}
		expect(all.items.length).toBeGreaterThan(files.size);

		for (const query of ["a", "get", "Acc", "gS", "test", "zzqx"]) {
			expect(wasmWorkspace.workspaceSymbols(query, 256), query).toEqual(
				nativeWorkspace.workspaceSymbols(query, 256),
			);
		}
		for (const [file, text] of files) {
			expect(nativeWorkspace.holdsText(file, text), file).toBe(true);
			expect(wasmWorkspace.holdsText(file, text), file).toBe(true);
		}
	} finally {
		native.dispose();
		wasm.dispose();
	}
});

it("gives every corpus declaration's item alike on both builds, its name inside its range", () => {
	const native = loadBackend("native").createRuntime(4);
	const wasm = loadBackend("wasm").createRuntime();
	try {
		const nativeWorkspace = native.createSemanticWorkspace(NO_OBJECTS);
		const wasmWorkspace = wasm.createSemanticWorkspace(NO_OBJECTS);
		const files = new Map(
			[...apexFiles(corpora)].map((path) => [
				path.replaceAll("\\", "/"),
				readFileSync(path, "utf8"),
			]),
		);
		nativeWorkspace.indexFiles([...files]);
		wasmWorkspace.indexFiles([...files]);

		const all = nativeWorkspace.workspaceSymbols("", EVERY_SYMBOL);
		for (const symbol of all.items) {
			const item = nativeWorkspace.itemOf(symbol.key);
			expect(item, JSON.stringify(symbol.key)).toBeDefined();
			expect(wasmWorkspace.itemOf(symbol.key)).toEqual(item);
			if (!item) {
				continue;
			}
			const text = files.get(item.file) ?? "";
			const label = `${item.file}@${item.nameOffset}`;
			expect(item.key, label).toEqual(symbol.key);
			expect(item.nameOffset, label).toBe(symbol.nameOffset);
			expect(item.start, label).toBeLessThanOrEqual(item.nameOffset);
			expect(item.nameOffset, label).toBeLessThan(item.end);
			expect(item.end, label).toBeLessThanOrEqual(text.length);
			// At its name, a declaration stands for itself.
			const at = nativeWorkspace.itemsAt(item.file, text, item.nameOffset);
			expect(at, label).toEqual(
				wasmWorkspace.itemsAt(item.file, text, item.nameOffset),
			);
			expect(
				at.items.some(
					({ item: found }) =>
						JSON.stringify(found.key) === JSON.stringify(item.key),
				),
				label,
			).toBe(true);
		}
		expect(all.items.length).toBeGreaterThan(files.size);
	} finally {
		native.dispose();
		wasm.dispose();
	}
});

/** Every how many corpus methods and constructors outgoing calls are asked of. */
const CALLER_STEP = 5;

it("answers outgoing calls alike on both builds, each site inside its caller", () => {
	const native = loadBackend("native").createRuntime(4);
	const wasm = loadBackend("wasm").createRuntime();
	try {
		const nativeWorkspace = native.createSemanticWorkspace(NO_OBJECTS);
		const wasmWorkspace = wasm.createSemanticWorkspace(NO_OBJECTS);
		const files = new Map(
			[...apexFiles(corpora)].map((path) => [
				path.replaceAll("\\", "/"),
				readFileSync(path, "utf8"),
			]),
		);
		nativeWorkspace.indexFiles([...files]);
		wasmWorkspace.indexFiles([...files]);

		const callers = nativeWorkspace
			.workspaceSymbols("", EVERY_SYMBOL)
			.items.filter(
				(symbol) =>
					symbol.kind === "method" ||
					symbol.kind === "constructor" ||
					symbol.kind === "trigger",
			)
			.filter((_, index) => index % CALLER_STEP === 0);
		let sites = 0;
		for (const symbol of callers) {
			const text = files.get(symbol.file) ?? "";
			const label = `${symbol.file}@${symbol.nameOffset}`;
			const answer = nativeWorkspace.callsFrom(symbol.key, text);
			expect(wasmWorkspace.callsFrom(symbol.key, text), label).toEqual(answer);
			const caller = nativeWorkspace.itemOf(symbol.key);
			if (!answer || !caller) {
				throw new Error(`${label}: no calls for an indexed declaration`);
			}
			const inside = (site: number) =>
				caller.start <= site && site < caller.end;
			for (const callee of answer.items) {
				expect(callee.sites.every(inside), label).toBe(true);
				expect(callee.via !== undefined, label).toBe(
					callee.class === "possible",
				);
				sites += callee.sites.length;
			}
			for (const call of [...answer.ambiguous, ...answer.unresolved]) {
				expect(inside(call.site), label).toBe(true);
			}
		}
		expect(sites).toBeGreaterThan(callers.length);
	} finally {
		native.dispose();
		wasm.dispose();
	}
});

it("answers every corpus method's and property's implementations alike on both builds, each a member of its name with a body", () => {
	const native = loadBackend("native").createRuntime(4);
	const wasm = loadBackend("wasm").createRuntime();
	try {
		const nativeWorkspace = native.createSemanticWorkspace(NO_OBJECTS);
		const wasmWorkspace = wasm.createSemanticWorkspace(NO_OBJECTS);
		const files = new Map(
			[...apexFiles(corpora)].map((path) => [
				path.replaceAll("\\", "/"),
				readFileSync(path, "utf8"),
			]),
		);
		nativeWorkspace.indexFiles([...files]);
		wasmWorkspace.indexFiles([...files]);

		const members = nativeWorkspace
			.workspaceSymbols("", EVERY_SYMBOL)
			.items.filter(({ kind }) => kind === "method" || kind === "property");
		let overrides = 0;
		for (const symbol of members) {
			const label = `${symbol.file}@${symbol.nameOffset}`;
			const text = files.get(symbol.file) ?? "";
			const found = nativeWorkspace.implementationsAt(
				symbol.file,
				text,
				symbol.nameOffset,
			);
			expect(found, label).toBeDefined();
			expect(
				wasmWorkspace.implementationsAt(symbol.file, text, symbol.nameOffset),
				label,
			).toEqual(found);
			for (const { item, class: certainty } of found?.items ?? []) {
				expect(item.kind, label).toBe(symbol.kind);
				expect(item.name.toLowerCase(), label).toBe(symbol.name.toLowerCase());
				if (certainty === "confirmed") {
					expect(item.isAbstract, label).toBeUndefined();
				}
				const itemText = files.get(item.file) ?? "";
				expect(itemText.substr(item.nameOffset, item.name.length), label).toBe(
					item.name,
				);
				if (JSON.stringify(item.key) !== JSON.stringify(symbol.key)) {
					overrides++;
				}
			}
		}
		expect(overrides).toBeGreaterThan(100);
	} finally {
		native.dispose();
		wasm.dispose();
	}
});

it("answers every corpus type's hierarchy alike on both builds, each subtype with the type among its supertypes", () => {
	const native = loadBackend("native").createRuntime(4);
	const wasm = loadBackend("wasm").createRuntime();
	try {
		const nativeWorkspace = native.createSemanticWorkspace(NO_OBJECTS);
		const wasmWorkspace = wasm.createSemanticWorkspace(NO_OBJECTS);
		const files = new Map(
			[...apexFiles(corpora)].map((path) => [
				path.replaceAll("\\", "/"),
				readFileSync(path, "utf8"),
			]),
		);
		nativeWorkspace.indexFiles([...files]);
		wasmWorkspace.indexFiles([...files]);

		const typeKinds = new Set(["class", "interface", "enum", "trigger"]);
		const types = nativeWorkspace
			.workspaceSymbols("", EVERY_SYMBOL)
			.items.filter((symbol) => typeKinds.has(symbol.kind));
		const keyOf = (key: object) => JSON.stringify(key);
		const supertypesOf = new Map<string, Set<string>>();
		const subtypesOf = new Map<string, Set<string>>();
		let edges = 0;
		let implementations = 0;
		for (const symbol of types) {
			const label = `${symbol.file}@${symbol.nameOffset}`;
			const above = nativeWorkspace.supertypes(symbol.key);
			const below = nativeWorkspace.subtypes(symbol.key);
			expect(above, label).toBeDefined();
			expect(wasmWorkspace.supertypes(symbol.key), label).toEqual(above);
			expect(wasmWorkspace.subtypes(symbol.key), label).toEqual(below);
			const listed = [
				...(above?.items ?? []).map(({ item }) => item),
				...(above?.ambiguous ?? []).flatMap(({ candidates }) => candidates),
				...(below?.items ?? []).map(({ item }) => item),
			];
			for (const item of listed) {
				const text = files.get(item.file) ?? "";
				expect(item.start, label).toBeLessThanOrEqual(item.nameOffset);
				expect(item.nameOffset, label).toBeLessThan(item.end);
				expect(text.substr(item.nameOffset, item.name.length), label).toBe(
					item.name,
				);
			}
			supertypesOf.set(
				keyOf(symbol.key),
				new Set((above?.items ?? []).map(({ item }) => keyOf(item.key))),
			);
			subtypesOf.set(
				keyOf(symbol.key),
				new Set((below?.items ?? []).map(({ item }) => keyOf(item.key))),
			);

			const text = files.get(symbol.file) ?? "";
			const found = nativeWorkspace.implementationsAt(
				symbol.file,
				text,
				symbol.nameOffset,
			);
			expect(
				wasmWorkspace.implementationsAt(symbol.file, text, symbol.nameOffset),
				label,
			).toEqual(found);
			for (const { item } of found?.items ?? []) {
				expect(item.kind, label).toBe("class");
				implementations++;
			}
		}
		// S is a subtype of T exactly when T is a supertype of S.
		for (const [type, subtypes] of subtypesOf) {
			for (const subtype of subtypes) {
				expect(
					supertypesOf.get(subtype)?.has(type),
					`${subtype} < ${type}`,
				).toBe(true);
				edges++;
			}
		}
		for (const [type, supertypes] of supertypesOf) {
			for (const supertype of supertypes) {
				expect(
					subtypesOf.get(supertype)?.has(type),
					`${type} < ${supertype}`,
				).toBe(true);
			}
		}
		expect(edges).toBeGreaterThan(100);
		expect(implementations).toBeGreaterThan(100);
	} finally {
		native.dispose();
		wasm.dispose();
	}
});

/** Every how many corpus methods and constructors incoming calls are asked of. */
const CALLEE_STEP = 10;
/** Small pages and windows, so that most answers span several. */
const FILES_PER_PAGE = 5;
const SITES_PER_WINDOW = 3;

it("answers incoming calls alike on both builds, confirmed and possible calls as outgoing calls list them", () => {
	const native = loadBackend("native").createRuntime(4);
	const wasm = loadBackend("wasm").createRuntime();
	try {
		const nativeWorkspace = native.createSemanticWorkspace(NO_OBJECTS);
		const wasmWorkspace = wasm.createSemanticWorkspace(NO_OBJECTS);
		const files = new Map(
			[...apexFiles(corpora)].map((path) => [
				path.replaceAll("\\", "/"),
				readFileSync(path, "utf8"),
			]),
		);
		nativeWorkspace.indexFiles([...files]);
		wasmWorkspace.indexFiles([...files]);
		const same = (left: object, right: object) =>
			JSON.stringify(left) === JSON.stringify(right);

		const symbols = nativeWorkspace.workspaceSymbols("", EVERY_SYMBOL).items;
		const callees = symbols
			.filter(
				(symbol) => symbol.kind === "method" || symbol.kind === "constructor",
			)
			.filter((_, index) => index % CALLEE_STEP === 0);
		let confirmed = 0;
		let possible = 0;
		// c in incoming(m) implies m in outgoing(c), confirmed or possible
		// through the same declaration.
		for (const symbol of callees) {
			const callee = nativeWorkspace.itemOf(symbol.key);
			if (!callee) {
				throw new Error(`${symbol.file}: no item for an indexed declaration`);
			}
			const relations = nativeWorkspace.relations([
				{ file: callee.file, offset: callee.nameOffset },
			]);
			const mentioning = nativeWorkspace.filesMentioning(callee.name);
			for (const workspace of [nativeWorkspace, wasmWorkspace]) {
				expect(
					filesMentioningInPages(workspace, callee.name, FILES_PER_PAGE),
					callee.name,
				).toEqual(mentioning);
			}
			for (const file of mentioning) {
				const text = files.get(file) ?? "";
				const label = `${callee.file}@${callee.nameOffset} in ${file}`;
				const answer = nativeWorkspace.incomingCallsIn(
					file,
					text,
					symbol.key,
					relations,
				);
				expect(
					wasmWorkspace.incomingCallsIn(file, text, symbol.key, relations),
					label,
				).toEqual(answer);
				// Windows of the occurrences list together what one question does.
				const places = nativeWorkspace.occurrences(
					file,
					text,
					callee.name,
					false,
				);
				for (const workspace of [nativeWorkspace, wasmWorkspace]) {
					expect(
						occurrencesInWindows(
							workspace,
							file,
							text,
							callee.name,
							false,
							SITES_PER_WINDOW,
						),
						`${label}, places`,
					).toEqual(places);
					expect(
						incomingCallsInWindows(
							workspace,
							file,
							text,
							symbol.key,
							relations,
							SITES_PER_WINDOW,
						),
						label,
					).toEqual(answer);
				}
				for (const site of answer?.sites ?? []) {
					// A possible call through a platform member is left out: the
					// engine's outgoing calls list workspace callees only, so a
					// platform interface's implementation has no outgoing item to
					// match, and the server routes such a call as a reference,
					// not as a dispatch edge.
					const via = typeof site.via === "object" ? site.via : undefined;
					if (
						site.class !== "confirmed" &&
						!(site.class === "possible" && via)
					) {
						continue;
					}
					const outgoing = nativeWorkspace.callsFrom(site.caller.key, text);
					expect(
						outgoing?.items.some(
							(item) =>
								item.class === site.class &&
								same(item.item.key, symbol.key) &&
								JSON.stringify(item.via?.key) === JSON.stringify(via?.key) &&
								item.sites.includes(site.offset),
						),
						`${label}@${site.offset} (${site.class})`,
					).toBe(true);
					if (site.class === "confirmed") {
						confirmed++;
					} else {
						possible++;
					}
				}
			}
		}
		// m in outgoing(c) implies c in incoming(m).
		const callers = symbols
			.filter((symbol) => symbol.kind === "method")
			.filter((_, index) => index % CALLEE_STEP === 0);
		for (const symbol of callers) {
			const text = files.get(symbol.file) ?? "";
			for (const item of nativeWorkspace.callsFrom(symbol.key, text)?.items ??
				[]) {
				if (item.class !== "confirmed" && item.class !== "possible") {
					continue;
				}
				const relations = nativeWorkspace.relations([
					{ file: item.item.file, offset: item.item.nameOffset },
				]);
				const sites =
					nativeWorkspace.incomingCallsIn(
						symbol.file,
						text,
						item.item.key,
						relations,
					)?.sites ?? [];
				for (const offset of item.sites) {
					expect(
						sites.some(
							(site) =>
								site.class === item.class &&
								site.offset === offset &&
								same(site.caller.key, symbol.key) &&
								JSON.stringify(
									typeof site.via === "object" ? site.via.key : undefined,
								) === JSON.stringify(item.via?.key),
						),
						`${item.item.name} from ${symbol.file}@${offset} (${item.class})`,
					).toBe(true);
					if (item.class === "confirmed") {
						confirmed++;
					} else {
						possible++;
					}
				}
			}
		}
		expect(confirmed).toBeGreaterThan(callees.length);
		expect(possible).toBeGreaterThan(0);
	} finally {
		native.dispose();
		wasm.dispose();
	}
});

/** Every how many corpus files one is edited, and edits per file. */
const EDITED_FILE_STEP = 15;
const EDITS_PER_FILE = 40;
/** What an edit inserts: words, brackets, comment and string openers, an astral character. */
const INSERTS = [
	"x",
	" ",
	"\n",
	"}",
	"{",
	"(",
	")",
	";",
	"void m() {",
	"/*",
	"*/",
	"'",
	"😀",
	",",
];

it.each<BackendKind>([
	"native",
	"wasm",
])("outlines an edited corpus file from the %s store as from its text", (kind) => {
	const backend = loadBackend(kind);
	const runtime = backend.createRuntime(1);
	const documents = backend.createDocuments();
	let seed = 0x9e37_79b9;
	const next = () => {
		seed ^= seed << 13;
		seed ^= seed >>> 17;
		seed ^= seed << 5;
		return seed >>> 0;
	};
	try {
		const kept = runtime.createSemanticWorkspace(NO_OBJECTS);
		const given = runtime.createSemanticWorkspace(NO_OBJECTS);
		const storeAnswers = watchStoreAnswers(kind, ARTIFACTS);
		let edits = 0;
		const paths = [...apexFiles(corpora)].filter(
			(_, index) => index % EDITED_FILE_STEP === 0,
		);
		for (const path of paths) {
			let text = readFileSync(path, "utf8");
			documents.open(path, 1, text);
			for (let version = 2; version < EDITS_PER_FILE + 2; version++) {
				let at = next() % (text.length + 1);
				// Never between the halves of a surrogate pair.
				if (/[\udc00-\udfff]/.test(text[at] ?? "")) {
					at--;
				}
				const insert = INSERTS[next() % INSERTS.length];
				const removed =
					next() % 3 === 0 && /[^\ud800-\udfff]/.test(text[at] ?? "") ? 1 : 0;
				documents.change(path, version, [
					{ range: [at, at + removed], text: insert },
				]);
				text = text.slice(0, at) + insert + text.slice(at + removed);
				kept.updateFileFromDocument(path, documents, { file: path, text });
				const outline = kept.documentSymbols(path, text);
				expect(outline, `${path} at edit ${version}`).toEqual(
					given.documentSymbols(path, text),
				);
				checkOutline(text, outline, `${path} at edit ${version}`);
				edits++;
			}
			documents.close(path);
		}
		expect(edits).toBeGreaterThan(0);
		// Each outline of `kept` came from the store, none of `given`'s.
		expect(storeAnswers).toHaveBeenCalledTimes(edits);
		storeAnswers.mockRestore();
	} finally {
		documents.dispose();
		runtime.dispose();
	}
});
