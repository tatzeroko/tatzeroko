import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadBackend } from "../src";

/**
 * Both builds against each other on every Apex file of whole projects: the
 * folder TATZEROKO_CORPORA names, such as the corpora
 * `scripts/core-baseline.mjs` clones. `test:corpora` runs this file alone;
 * without the folder it fails. `scripts/reference-differential.mjs` compares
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

it("gives the same tokens and facts for every Apex file on both builds", () => {
	const native = loadBackend("native");
	const wasm = loadBackend("wasm");
	let files = 0;
	for (const path of apexFiles(corpora)) {
		const text = readFileSync(path, "utf8");
		expect(wasm.tokenize(text), path).toEqual(native.tokenize(text));
		expect(wasm.extractFacts(text), path).toEqual(native.extractFacts(text));
		files++;
	}
	expect(files).toBeGreaterThan(0);
});
