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
			"class Factory { public String make(Integer n) { return ''; } public Integer make(String s) { return 1; } " +
			"class Use { String helper(Integer n) { return ''; } Factory cast(Object input) { return (Factory) input; } Set<Id> keys(Map<Id, Account> entries) { return entries.keySet(); } String run(Factory factory) { // 😀\n" +
			"Factory created = new Factory(); String local = factory.make(1); helper(1); return local; } } }";
		const call = source.indexOf("make(1");
		const localUse = source.lastIndexOf("local");
		const helperUse = source.indexOf("helper(1");
		const keySetCall = source.indexOf("keySet()");
		const construction = source.indexOf("new Factory");
		const cast = source.indexOf("(Factory)");
		try {
			workspace.updateFile(path, source);
			expect(workspace.inferExpressionType(path, call)).toBe("String");
			expect(workspace.inferExpressionType(path, keySetCall)).toBe("Set<Id>");
			expect(workspace.inferExpressionType(path, construction)).toBe("Factory");
			expect(workspace.inferExpressionType(path, cast)).toBe("Factory");
			expect(workspace.definitionAt(path, localUse + 2)).toEqual({
				file: path,
				offset: source.indexOf("local ="),
			});
			expect(workspace.definitionAt(path, helperUse)).toEqual({
				file: path,
				offset: source.indexOf("helper(Integer"),
			});
			expect(workspace.definitionAt(path, call)).toEqual({
				file: path,
				offset: source.indexOf("String make") + "String ".length,
			});
			expect(workspace.referencesAt(path, call)).toEqual([
				{
					file: path,
					offset: source.indexOf("String make") + "String ".length,
					length: 4,
				},
				{ file: path, offset: call, length: 4 },
			]);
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
