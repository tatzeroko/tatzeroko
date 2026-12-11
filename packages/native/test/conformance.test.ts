import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ARTIFACTS, addonName, type BackendKind, loadBackend } from "../src";
import {
	expectBatchesAsCore,
	plain,
	reference,
	referenceFacts,
} from "./reference";

/**
 * Both builds against core's TypeScript, which is the reference: tokens,
 * facts and batches. Run after `build:rust`; a missing build fails here
 * rather than being skipped. `test:corpora` compares whole projects.
 */
const CONFORMANCE = join(__dirname, "..", "conformance", "apex");
/** Enough random texts to reach lone surrogates and unterminated literals often. */
const RANDOM_TEXTS = 2000;
const RANDOM_LENGTH = 300;
/** Points per conformance input at which `damaged` cuts or inserts. */
const DAMAGE_POINTS = 40;
/** Apex-like code units, weighted so that literals and comments occur often. */
const ALPHABET = "ab_$09 .\n'\\/*<>=(){};é";

/**
 * Damaged versions of a text: cut at regular points, and with a brace,
 * parenthesis, quote or annotation sign inserted there. Core and the parser
 * recover from damage differently (classified in decision 8), so these are
 * compared across builds and with invariants, not with core.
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

/** The conformance inputs, without core's recordings of them. */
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

	it("tokenizes every conformance input as core does", () => {
		for (const name of inputs()) {
			const text = readFileSync(join(CONFORMANCE, name), "utf8");
			expect(plain(backend.tokenize(text)), name).toEqual(reference(text));
		}
	});

	it("tokenizes random text as core does, lone surrogates included", () => {
		for (const text of randomTexts()) {
			expect(plain(backend.tokenize(text)), JSON.stringify(text)).toEqual(
				reference(text),
			);
		}
	});

	it("counts offsets in UTF-16 code units", () => {
		const tokens = backend.tokenize("é 😀 x");
		expect(Array.from(tokens.start)).toEqual([0, 2, 3, 5]);
	});

	it("extracts the facts core extracts from every conformance input", () => {
		for (const name of inputs()) {
			const text = readFileSync(join(CONFORMANCE, name), "utf8");
			expect(backend.extractFacts(text), name).toEqual(referenceFacts(text));
		}
	});

	it("extracts facts from damaged text as the other build does, names in place", () => {
		const other = loadBackend(kind === "native" ? "wasm" : "native", artifacts);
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

	it("decodes a batch into core's facts, symbol ids included", () => {
		const texts = inputs().map((name) =>
			readFileSync(join(CONFORMANCE, name), "utf8"),
		);
		expectBatchesAsCore(backend, [...texts, ...texts.toReversed()], 4);
	});

	it("refuses to extract once disposed, and disposes once", () => {
		const extractor = backend.createFactsExtractor(2);
		expect(extractor.extract(["class A {}"]).lengths.length).toBeGreaterThan(0);
		extractor.dispose();
		extractor.dispose();
		// WebAssembly runs on the calling thread and has nothing to stop.
		if (backend.kind === "native") {
			expect(() => extractor.extract(["class A {}"])).toThrow(
				"the extractor is disposed",
			);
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
