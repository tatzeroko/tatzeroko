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
			"class Use { String helper(Integer n) { return ''; } String run(Factory factory) { // 😀\n" +
			"String local = factory.make(1); helper(1); return local; } } }";
		const call = source.indexOf("make(1");
		const localUse = source.lastIndexOf("local");
		const helperUse = source.indexOf("helper(1");
		try {
			workspace.updateFile(path, source);
			expect(workspace.inferExpressionType(path, call)).toBe("String");
			expect(workspace.definitionAt(path, localUse + 2)).toEqual({
				file: path,
				offset: source.indexOf("local ="),
			});
			expect(workspace.definitionAt(path, helperUse)).toEqual({
				file: path,
				offset: source.indexOf("helper(Integer"),
			});
			expect(workspace.referencesAt(path, localUse + 2)).toEqual([
				{ file: path, offset: source.indexOf("local ="), length: 5 },
				{ file: path, offset: localUse, length: 5 },
			]);

			workspace.updateFile(
				path,
				`${source}\nclass Incomplete { void run() { helper(`,
			);
			expect(workspace.definitionAt(path, localUse + 2)).toEqual({
				file: path,
				offset: source.indexOf("local ="),
			});
			expect(workspace.referencesAt(path, localUse + 2)).toHaveLength(2);

			workspace.removeFile(path);
			expect(workspace.inferExpressionType(path, call)).toBeUndefined();
			expect(workspace.definitionAt(path, localUse)).toBeUndefined();
			expect(workspace.referencesAt(path, localUse)).toBeUndefined();
		} finally {
			workspace.dispose();
		}
	});
});
