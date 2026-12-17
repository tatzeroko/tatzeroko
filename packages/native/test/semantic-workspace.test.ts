import { describe, expect, it } from "vitest";
import { ARTIFACTS, type BackendKind, loadBackend } from "../src";

const artifacts = process.env.TATZEROKO_ARTIFACTS ?? ARTIFACTS;

describe.each<BackendKind>([
	"native",
	"wasm",
])("the %s semantic workspace", (kind) => {
	it("indexes files, infers an overloaded call at a UTF-16 offset, and removes stale answers", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/Factory.cls";
		const source =
			"class Factory { String make(Integer n) { return ''; } Integer make(String s) { return 1; } " +
			"class Use { String run(Factory factory) { // 😀\n return factory.make(1); } } }";
		const call = source.indexOf("make(1");
		try {
			workspace.updateFile(path, source);
			expect(workspace.inferExpressionType(path, call)).toBe("String");

			workspace.removeFile(path);
			expect(workspace.inferExpressionType(path, call)).toBeUndefined();
		} finally {
			workspace.dispose();
		}
	});
});
