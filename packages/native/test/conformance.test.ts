import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { tokenize as coreTokenize } from "@tatzeroko/core/dist/apex/lexer";
import { describe, expect, it } from "vitest";
import { type BackendKind, loadBackend, type NativeTokens } from "../src";

/**
 * Both builds against core's TypeScript lexer, which is the reference. Run
 * after `build:rust`; a missing build fails here rather than being skipped.
 * Set TATZEROKO_CORPORA to a folder of projects to compare every Apex file
 * in it as well.
 */
const CONFORMANCE = join(__dirname, "..", "conformance", "lexer");
/** Enough random texts to reach lone surrogates and unterminated literals often. */
const RANDOM_TEXTS = 2000;
const RANDOM_LENGTH = 300;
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

describe.each<BackendKind>(["native", "wasm"])("the %s build", (kind) => {
	const backend = loadBackend(kind);

	it("tokenizes every conformance input as core does", () => {
		const inputs = readdirSync(CONFORMANCE).filter(
			(name) => !name.endsWith(".tokens"),
		);
		expect(inputs.length).toBeGreaterThanOrEqual(5);
		for (const name of inputs) {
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
});
