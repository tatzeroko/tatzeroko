import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { extractApexFacts, SymbolPool } from "@tatzeroko/core";
import {
	tokenize as coreTokenize,
	Kind,
} from "@tatzeroko/core/dist/apex/lexer";
import { describe, expect, it } from "vitest";
import {
	type BackendKind,
	loadBackend,
	type NativeFacts,
	type NativeTokens,
} from "../src";

/**
 * Both builds against core's TypeScript lexer, which is the reference. Run
 * after `build:rust`; a missing build fails here rather than being skipped.
 * Set TATZEROKO_CORPORA to a folder of projects to compare every Apex file
 * in it as well.
 */
const CONFORMANCE = join(__dirname, "..", "conformance", "apex");
/** Enough random texts to reach lone surrogates and unterminated literals often. */
const RANDOM_TEXTS = 2000;
const RANDOM_LENGTH = 300;
/** Points per conformance input at which `damaged` cuts or inserts. */
const DAMAGE_POINTS = 40;
/** Apex-like code units, weighted so that literals and comments occur often. */
const ALPHABET = "ab_$09 .\n'\\/*<>=(){};é";

const plain = ({ count, kind, start, end, docs }: NativeTokens) => ({
	count,
	kind: Array.from(kind.subarray(0, count)),
	start: Array.from(start.subarray(0, count)),
	end: Array.from(end.subarray(0, count)),
	docs: Array.from(docs),
});

const reference = (text: string) => {
	const { count, kind, start, end, docs } = coreTokenize(text);
	return plain({ count, kind, start, end, docs });
};

/**
 * Core's facts in the backends' shape: without `exposed`, which core derives
 * afterwards, and with identifiers as strings rather than symbol ids.
 */
const referenceFacts = (text: string): NativeFacts => {
	const types = extractApexFacts(text, new SymbolPool()).types.map((type) => ({
		...type,
		members: type.members.map(({ exposed: _exposed, ...member }) => member),
	}));
	const tokens = coreTokenize(text);
	const identifiers = new Set<string>();
	for (let i = 0; i < tokens.count; i++) {
		if (tokens.kind[i] === Kind.Ident) {
			identifiers.add(text.slice(tokens.start[i], tokens.end[i]).toLowerCase());
		}
	}
	return { types, identifiers: [...identifiers].sort() };
};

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

/** The conformance inputs, without core's recordings of them. */
const inputs = () => {
	const names = readdirSync(CONFORMANCE).filter(
		(name) => !/\.(tokens|facts)$/.test(name),
	);
	expect(names.length).toBeGreaterThanOrEqual(7);
	return names;
};

describe.each<BackendKind>(["native", "wasm"])("the %s build", (kind) => {
	const backend = loadBackend(kind);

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
		const other = loadBackend(kind === "native" ? "wasm" : "native");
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

	it("gives the same facts on every call", () => {
		const text = readFileSync(join(CONFORMANCE, "declarations.cls"), "utf8");
		const first = backend.extractFacts(text);
		for (let i = 0; i < 200; i++) {
			expect(backend.extractFacts(text)).toEqual(first);
		}
	});

	const corpora = process.env.TATZEROKO_CORPORA;
	it.runIf(corpora)(
		"tokenizes every Apex file in TATZEROKO_CORPORA as core does",
		() => {
			let files = 0;
			for (const path of apexFiles(corpora ?? "")) {
				const text = readFileSync(path, "utf8");
				expect(plain(backend.tokenize(text)), path).toEqual(reference(text));
				files++;
			}
			expect(files).toBeGreaterThan(0);
		},
	);

	it.runIf(corpora)(
		"extracts the facts core extracts from every Apex file in TATZEROKO_CORPORA",
		() => {
			let files = 0;
			for (const path of apexFiles(corpora ?? "")) {
				const text = readFileSync(path, "utf8");
				expect(backend.extractFacts(text), path).toEqual(referenceFacts(text));
				files++;
			}
			expect(files).toBeGreaterThan(0);
		},
	);
});
