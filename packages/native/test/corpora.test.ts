import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type BackendKind, loadBackend } from "../src";
import {
	apexFiles,
	expectBatchesAsCore,
	plain,
	reference,
	referenceFacts,
} from "./reference";

/**
 * Both builds against core on every Apex file of whole projects: the folder
 * TATZEROKO_CORPORA names, such as the corpora `scripts/core-baseline.mjs`
 * clones. `test:corpora` runs this file alone; without the folder it fails.
 */
const corpora = process.env.TATZEROKO_CORPORA;
if (!corpora) {
	throw new Error("set TATZEROKO_CORPORA to a folder of Salesforce projects");
}
const texts = [...apexFiles(corpora)].map((path) => ({
	path,
	text: readFileSync(path, "utf8"),
}));

describe.each<BackendKind>(["native", "wasm"])("the %s build", (kind) => {
	const backend = loadBackend(kind);

	it("tokenizes every Apex file as core does", () => {
		expect(texts.length).toBeGreaterThan(0);
		for (const { path, text } of texts) {
			expect(plain(backend.tokenize(text)), path).toEqual(reference(text));
		}
	});

	it("extracts the facts core extracts from every Apex file", () => {
		for (const { path, text } of texts) {
			expect(backend.extractFacts(text), path).toEqual(referenceFacts(text));
		}
	});

	it("decodes batches of every Apex file into core's facts", () => {
		expectBatchesAsCore(
			backend,
			texts.map(({ text }) => text),
			8,
		);
	});
});
