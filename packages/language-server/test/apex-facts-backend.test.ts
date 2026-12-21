import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type ApexDocuments,
	addonName,
	type Backend,
	type EncodedFacts,
} from "@tatzeroko/native";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	DEFAULT_APEX_FACTS_BACKEND,
	loadApexFactsBackend,
} from "../src/apex-facts-backend";

/** A folder that names a user, as an addon's load error does. */
const SECRET_PATH = "/Users/someone/.vscode/extensions/tatzeroko/artifacts";

/**
 * A build that loads, or fails where `fails` says: its module, its
 * extractor or its document store. `events` records what was created and
 * disposed, in order.
 */
const fakeBuild = (
	kind: Backend["kind"],
	events: string[],
	fails?: "load" | "extractor" | "documents",
): Backend => {
	if (fails === "load") {
		throw new Error(`cannot open ${SECRET_PATH}/${kind}.node`);
	}
	const unused = () => {
		throw new Error("not used by the loader");
	};
	return {
		kind,
		tokenize: unused,
		extractFacts: unused,
		createFactsExtractor: (threads) => {
			if (fails === "extractor") {
				throw new Error(`no threads in ${SECRET_PATH}`);
			}
			events.push(`${kind} extractor`);
			return {
				threads: kind === "native" ? threads : 1,
				extract: (): EncodedFacts => unused(),
				dispose: () => events.push(`${kind} extractor disposed`),
			};
		},
		createDocuments: () => {
			if (fails === "documents") {
				throw new Error(`store refused at "C:\\Users\\someone\\store"`);
			}
			events.push(`${kind} documents`);
			// The loader only hands the store on; it calls none of its methods.
			return {} as ApexDocuments;
		},
	};
};

describe("loadApexFactsBackend", () => {
	it("uses Rust native extraction as the default backend", () => {
		expect(DEFAULT_APEX_FACTS_BACKEND).toBe("native");
	});

	it("gives no backend for TypeScript, which core runs itself", () => {
		expect(loadApexFactsBackend("typescript")).toBeUndefined();
	});

	it("loads the requested build when it loads, with nothing passed over", () => {
		const events: string[] = [];
		const backend = loadApexFactsBackend("native", SECRET_PATH, (kind) =>
			fakeBuild(kind, events),
		);
		expect(backend?.name).toMatch(/^native \(\d+ threads?\)$/);
		expect(backend?.requested).toBe("native");
		expect(backend?.fallbacks).toBeUndefined();
		expect(backend?.documents).toBeDefined();
		expect(events).toEqual(["native extractor", "native documents"]);
	});

	it.each([
		["load", "failed to load: cannot open native.node"],
		["extractor", "failed to start: no threads in artifacts"],
		["documents", "failed to start: store refused at store"],
	] as const)("falls back from native to WebAssembly when native fails to %s, saying why without paths", (fails, reason) => {
		const events: string[] = [];
		const backend = loadApexFactsBackend("native", SECRET_PATH, (kind) =>
			fakeBuild(kind, events, kind === "native" ? fails : undefined),
		);
		expect(backend?.name).toBe("wasm (1 thread)");
		expect(backend?.requested).toBe("native");
		expect(backend?.fallbacks).toEqual([{ backend: "native", reason }]);
		expect(backend?.documents).toBeDefined();
		// A native extractor started before its store failed is stopped first.
		expect(events).toEqual(
			fails === "documents"
				? [
						"native extractor",
						"native extractor disposed",
						"wasm extractor",
						"wasm documents",
					]
				: ["wasm extractor", "wasm documents"],
		);
	});

	it("never falls back from WebAssembly to native: TypeScript comes after it", () => {
		const events: string[] = [];
		const backend = loadApexFactsBackend("wasm", SECRET_PATH, (kind) =>
			fakeBuild(kind, events, kind === "wasm" ? "extractor" : undefined),
		);
		expect(backend?.name).toBe("wasm");
		expect(backend?.requested).toBe("wasm");
		expect(backend?.fallbacks).toBeUndefined();
		expect(() => backend?.extract(["class A {}"])).toThrow(
			/^cannot load: failed to start: no threads in artifacts$/,
		);
		expect(events).toEqual([]);
	});

	it("leaves TypeScript to take over when no build loads, with every reason", () => {
		const events: string[] = [];
		const backend = loadApexFactsBackend("native", SECRET_PATH, (kind) =>
			fakeBuild(kind, events, kind === "native" ? "load" : "documents"),
		);
		expect(backend?.name).toBe("wasm");
		expect(backend?.requested).toBe("native");
		expect(backend?.fallbacks).toEqual([
			{ backend: "native", reason: "failed to load: cannot open native.node" },
		]);
		for (let call = 0; call < 2; call++) {
			expect(() => backend?.extract(["class A {}"])).toThrow(
				/^cannot load: failed to start: store refused at store$/,
			);
		}
		expect(events).toEqual(["wasm extractor", "wasm extractor disposed"]);
	});

	describe("with the builds on disk", () => {
		let artifacts: string;
		beforeEach(() => {
			artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "tz artifacts "));
		});
		afterEach(() => {
			fs.rmSync(artifacts, { recursive: true, force: true });
		});
		const platform = `${process.platform}-${process.arch}`;

		it.each([
			"native",
			"wasm",
		] as const)("says a %s build is missing from a folder without it", (kind) => {
			const backend = loadApexFactsBackend(kind, artifacts);
			expect(backend?.name).toBe("wasm");
			expect(backend?.fallbacks).toEqual(
				kind === "native"
					? [{ backend: "native", reason: `missing: no build for ${platform}` }]
					: undefined,
			);
			for (let call = 0; call < 2; call++) {
				expect(() => backend?.extract(["class A {}"])).toThrow(
					`cannot load: missing: no build for ${platform}`,
				);
			}
		});

		it("says a native build the platform refuses is incompatible, without its path", () => {
			fs.writeFileSync(path.join(artifacts, addonName()), "not a library");
			const backend = loadApexFactsBackend("native", artifacts);
			const [fallback] = backend?.fallbacks ?? [];
			expect(fallback?.backend).toBe("native");
			expect(fallback?.reason).toMatch(
				new RegExp(`^incompatible with ${platform}: `),
			);
			// The folder's name has a space, where a path pattern alone would stop.
			expect(fallback?.reason).not.toContain(path.basename(artifacts));
			expect(fallback?.reason).not.toContain(os.tmpdir());
		});
	});
});
