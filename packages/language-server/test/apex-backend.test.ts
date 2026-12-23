import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type ApexDocuments,
	addonName,
	type Backend,
	type ComputeRuntime,
} from "@tatzeroko/native";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	APEX_BACKEND_KINDS,
	DEFAULT_APEX_BACKEND,
	loadApexBackend,
} from "../src/apex-backend";

/** A folder that names a user, as an addon's load error does. */
const SECRET_PATH = "/Users/someone/.vscode/extensions/tatzeroko/artifacts";

/**
 * A build that loads, or fails where `fails` says: its module, its runtime
 * or its document store. `events` records what was created and disposed, in
 * order.
 */
const fakeBuild = (
	kind: Backend["kind"],
	events: string[],
	fails?: "load" | "runtime" | "documents",
): Backend => {
	if (fails === "load") {
		throw new Error(`cannot open ${SECRET_PATH}/${kind}.node`);
	}
	const unused = () => {
		throw new Error("not used by the loader");
	};
	return {
		kind,
		extractFacts: unused,
		createRuntime: (threads = 1): ComputeRuntime => {
			if (fails === "runtime") {
				throw new Error(`no threads in ${SECRET_PATH}`);
			}
			events.push(`${kind} runtime`);
			return {
				kind,
				threads: kind === "native" ? threads : 1,
				describeObjects: unused,
				createSemanticWorkspace: unused,
				dispose: () => events.push(`${kind} runtime disposed`),
			};
		},
		createDocuments: () => {
			if (fails === "documents") {
				throw new Error(`store refused at "C:\\Users\\someone\\store"`);
			}
			events.push(`${kind} documents`);
			// Of the store, the loader only calls `dispose`.
			return {
				dispose: () => events.push(`${kind} documents disposed`),
			} as Partial<ApexDocuments> as ApexDocuments;
		},
	};
};

describe("loadApexBackend", () => {
	it("prefers the native build", () => {
		expect(DEFAULT_APEX_BACKEND).toBe("native");
		expect(APEX_BACKEND_KINDS).toEqual(["native", "wasm"]);
	});

	it("loads the requested build when it loads, with nothing passed over", () => {
		const events: string[] = [];
		const backend = loadApexBackend("native", SECRET_PATH, (kind) =>
			fakeBuild(kind, events),
		);
		expect(backend.name).toMatch(/^native \(\d+ threads?\)$/);
		expect(backend).toMatchObject({ requested: "native", fallbacks: [] });
		expect(events).toEqual(["native runtime", "native documents"]);
		if ("runtime" in backend) {
			backend.dispose();
		}
		expect(events.slice(2)).toEqual([
			"native documents disposed",
			"native runtime disposed",
		]);
	});

	it.each([
		["load", "failed to load: cannot open native.node"],
		["runtime", "failed to start: no threads in artifacts"],
		["documents", "failed to start: store refused at store"],
	] as const)("falls back from native to WebAssembly when native fails to %s, saying why without paths", (fails, reason) => {
		const events: string[] = [];
		const backend = loadApexBackend("native", SECRET_PATH, (kind) =>
			fakeBuild(kind, events, kind === "native" ? fails : undefined),
		);
		expect(backend).toMatchObject({
			name: "wasm (1 thread)",
			requested: "native",
			fallbacks: [{ backend: "native", reason }],
		});
		expect(backend).toHaveProperty("documents");
		// A native runtime started before its store failed is stopped first.
		expect(events).toEqual([
			...(fails === "documents"
				? ["native runtime", "native runtime disposed"]
				: []),
			"wasm runtime",
			"wasm documents",
		]);
	});

	it("never falls back from WebAssembly to native", () => {
		const events: string[] = [];
		const backend = loadApexBackend("wasm", SECRET_PATH, (kind) =>
			fakeBuild(kind, events, kind === "wasm" ? "runtime" : undefined),
		);
		expect(backend).toEqual({
			name: "wasm",
			requested: "wasm",
			fallbacks: [],
			failure: "cannot load: failed to start: no threads in artifacts",
		});
		expect(events).toEqual([]);
	});

	it("says there is no engine when no build starts, with every reason", () => {
		const events: string[] = [];
		const backend = loadApexBackend("native", SECRET_PATH, (kind) =>
			fakeBuild(kind, events, kind === "native" ? "load" : "documents"),
		);
		expect(backend).toEqual({
			name: "wasm",
			requested: "native",
			fallbacks: [
				{
					backend: "native",
					reason: "failed to load: cannot open native.node",
				},
			],
			failure: "cannot load: failed to start: store refused at store",
		});
		expect(events).toEqual(["wasm runtime", "wasm runtime disposed"]);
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
			expect(loadApexBackend(kind, artifacts)).toEqual({
				name: "wasm",
				requested: kind,
				fallbacks:
					kind === "native"
						? [
								{
									backend: "native",
									reason: `missing: no build for ${platform}`,
								},
							]
						: [],
				failure: `cannot load: missing: no build for ${platform}`,
			});
		});

		it("says a native build the platform refuses is incompatible, without its path", () => {
			fs.writeFileSync(path.join(artifacts, addonName()), "not a library");
			const backend = loadApexBackend("native", artifacts);
			const [fallback] = backend.fallbacks;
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
