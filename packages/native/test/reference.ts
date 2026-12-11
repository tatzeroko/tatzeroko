import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	decodeApexFacts,
	encodeApexFacts,
	extractApexFacts,
	SymbolPool,
} from "@tatzeroko/core";
import {
	tokenize as coreTokenize,
	Kind,
} from "@tatzeroko/core/dist/apex/lexer";
import { expect } from "vitest";
import type {
	Backend,
	FactsExtractor,
	NativeFacts,
	NativeTokens,
} from "../src";

/** Files per batch when texts are extracted in batches. */
const BATCH_FILES = 64;

/** Tokens as plain arrays, cut to their count, for comparing. */
export const plain = ({ count, kind, start, end, docs }: NativeTokens) => ({
	count,
	kind: Array.from(kind.subarray(0, count)),
	start: Array.from(start.subarray(0, count)),
	end: Array.from(end.subarray(0, count)),
	docs: Array.from(docs),
});

/** Core's tokens of a text, as `plain` gives a build's. */
export const reference = (text: string) => {
	const { count, kind, start, end, docs } = coreTokenize(text);
	return plain({ count, kind, start, end, docs });
};

/**
 * Core's facts in the backends' shape: without `exposed`, which core derives
 * afterwards, and with identifiers as strings rather than symbol ids.
 */
export const referenceFacts = (text: string): NativeFacts => {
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
	return { types, identifiers: [...identifiers] };
};

/** Every Apex file below a folder, outside `.git` and `node_modules`. */
export function* apexFiles(folder: string): Generator<string> {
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

/**
 * Extracts `texts` in batches: each encoding must equal core's reference
 * encoding, and decode as core extracts the texts one after another, each
 * side with one symbol pool throughout.
 */
export const expectBatchesAsCore = (
	backend: Backend,
	texts: ReadonlyArray<string>,
	threads: number,
) => {
	const extractor = backend.createFactsExtractor(threads);
	try {
		expectExtractorAsCore(extractor, texts);
	} finally {
		extractor.dispose();
	}
};

const expectExtractorAsCore = (
	extractor: FactsExtractor,
	texts: ReadonlyArray<string>,
) => {
	const pool = new SymbolPool();
	const referencePool = new SymbolPool();
	for (let start = 0; start < texts.length; start += BATCH_FILES) {
		const batch = texts.slice(start, start + BATCH_FILES);
		const encoded = extractor.extract(batch);
		const { text, lengths, data } = encodeApexFacts(batch);
		expect(encoded.text, `batch at ${start}`).toBe(text);
		expect(Array.from(encoded.lengths), `batch at ${start}`).toEqual(
			Array.from(lengths),
		);
		expect(Array.from(encoded.data), `batch at ${start}`).toEqual(
			Array.from(data),
		);
		const decoded = decodeApexFacts(encoded, batch, pool);
		for (const [index, file] of batch.entries()) {
			expect(decoded[index], `file ${start + index}`).toEqual(
				extractApexFacts(file, referencePool),
			);
		}
	}
	expect(pool.size).toBe(referencePool.size);
};
