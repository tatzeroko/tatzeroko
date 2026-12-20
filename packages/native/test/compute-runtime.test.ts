import { describe, expect, it } from "vitest";
import { ARTIFACTS, type BackendKind, loadBackend } from "../src";

const artifacts = process.env.TATZEROKO_ARTIFACTS ?? ARTIFACTS;

describe.each<BackendKind>(["native", "wasm"])("%s compute runtime", (kind) => {
	it("owns facts and semantic children with an idempotent close", () => {
		const backend = loadBackend(kind, artifacts);
		const runtime = backend.createRuntime(1);
		const extractor = runtime.createFactsExtractor();
		const workspace = runtime.createSemanticWorkspace("/workspace");

		expect(runtime.threads).toBe(1);
		expect(
			extractor.extract(["class RuntimeProbe {}"]).data.length,
		).toBeGreaterThan(0);
		workspace.updateFile(
			"/workspace/RuntimeProbe.cls",
			"class RuntimeProbe {}",
		);
		expect(runtime.activeOperations).toBe(0);

		extractor.dispose();
		extractor.dispose();
		workspace.dispose();
		workspace.dispose();
		runtime.dispose();
		runtime.dispose();
	});

	it("rejects children after runtime disposal", () => {
		const backend = loadBackend(kind, artifacts);
		const runtime = backend.createRuntime(1);
		const extractor = runtime.createFactsExtractor();
		const workspace = runtime.createSemanticWorkspace("/workspace");

		runtime.dispose();
		expect(() => extractor.extract(["class Closed {}"])).toThrow();
		expect(() =>
			workspace.updateFile("/workspace/Closed.cls", "class Closed {}"),
		).toThrow();
	});
});
