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
			expect(workspace.estimatedOwnedCapacityBytes()).toBeGreaterThan(0);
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

	it("selects subtype-compatible overloads and keeps uncertain calls ambiguous", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/Overloads.cls";
		const source =
			"class Base {} class Child extends Base {} " +
			"class Chooser { public static String choose(Base value) { return ''; } " +
			"public static Integer choose(String value) { return 1; } " +
			"public static String numeric(Long value) { return ''; } " +
			"public static Integer numeric(Decimal value) { return 1; } } " +
			"class Use { String run(Child child) { return Chooser.choose(child); } " +
			"Object uncertain() { return Chooser.choose(missing); } " +
			"Object numeric() { return Chooser.numeric(1); } }";
		const subtypeCall = source.indexOf("choose(child");
		const uncertainCall = source.indexOf("choose(missing");
		const numericCall = source.indexOf("numeric(1");
		try {
			workspace.updateFile(path, source);
			expect(workspace.inferExpressionType(path, subtypeCall)).toBe("String");
			expect(workspace.definitionAt(path, subtypeCall)).toEqual({
				file: path,
				offset: source.indexOf("String choose") + "String ".length,
			});
			expect(
				workspace.inferExpressionType(path, uncertainCall),
			).toBeUndefined();
			expect(workspace.definitionAt(path, uncertainCall)).toBeUndefined();
			expect(workspace.inferExpressionType(path, numericCall)).toBeUndefined();
			expect(workspace.definitionAt(path, numericCall)).toBeUndefined();
		} finally {
			workspace.dispose();
		}
	});

	it("resolves this and super receiver definitions", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/ReceiverKeywords.cls";
		const source =
			"class Parent { public String read() { return ''; } } " +
			"class Child extends Parent { String value; String run() { " +
			"return this.value + super.read(); } }";
		try {
			workspace.updateFile(path, source);
			expect(workspace.definitionAt(path, source.lastIndexOf("value"))).toEqual(
				{
					file: path,
					offset: source.indexOf("value;"),
				},
			);
			expect(workspace.definitionAt(path, source.lastIndexOf("read"))).toEqual({
				file: path,
				offset: source.indexOf("read()"),
			});
		} finally {
			workspace.dispose();
		}
	});

	it("provides source method and constructor signatures", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/Signatures.cls";
		const markedSource =
			"public class Library { public Library() {} public Library(Integer size, String label) {} private Library(Boolean hidden) {} " +
			"public static String find(Integer count) { return ''; } public static String find(String query, Integer limit) { return ''; } private static String find(Boolean hidden) { return ''; } } " +
			"public class Consumer { void run() { Library item = new Library(1, |); Library.find('x', |); } }";
		const constructorOffset = markedSource.indexOf("|");
		const methodOffset = markedSource.lastIndexOf("|") - 1;
		const source = markedSource.replaceAll("|", "");
		try {
			workspace.updateFile(path, source);
			const constructorHelp = workspace.signatureHelp(
				path,
				source,
				constructorOffset,
			);
			expect(constructorHelp?.signatures.map(({ label }) => label)).toEqual([
				"Library()",
				"Library(Integer size, String label)",
			]);
			expect(constructorHelp?.activeParameter).toBe(1);
			expect(constructorHelp?.activeSignature).toBe(1);
			expect(constructorHelp?.signatures[1]?.parameters).toEqual([
				[8, 20],
				[22, 34],
			]);

			const method = workspace.signatureHelp(path, source, methodOffset);
			expect(method?.signatures.map(({ label }) => label)).toEqual([
				"String find(Integer count)",
				"String find(String query, Integer limit)",
			]);
			expect(method?.activeParameter).toBe(1);
			expect(method?.activeSignature).toBe(1);
		} finally {
			workspace.dispose();
		}
	});

	it("resolves nested static receivers and constructed source types", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/Nested.cls";
		const source =
			"class Container { class Factory { public Factory() {} " +
			"public static String make() { return ''; } } } " +
			"class Use { Object run() { Container.Factory value = new Container.Factory(); " +
			"return Container.Factory.make(); } }";
		const constructed = source.indexOf("Factory();");
		const call = source.indexOf("make();");
		try {
			workspace.updateFile(path, source);
			expect(workspace.definitionAt(path, constructed)).toEqual({
				file: path,
				offset: source.indexOf("class Factory") + "class ".length,
			});
			expect(workspace.definitionAt(path, call)).toEqual({
				file: path,
				offset: source.indexOf("String make") + "String ".length,
			});
		} finally {
			workspace.dispose();
		}
	});

	it("feeds Salesforce object and relationship facts into shared inference", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/SchemaUse.cls";
		const source =
			"class SchemaUse { String read(Account account) { return account.Owner.Name; } }";
		const fieldUse = source.lastIndexOf("Name");
		try {
			workspace.updateFile(path, source);
			workspace.updateMetadataObject({
				name: "Account",
				fields: [
					{
						name: "OwnerId",
						metadataType: "Lookup",
						referenceTo: ["User"],
						relationshipName: "Owner",
						file: "/workspace/objects/Account/fields/OwnerId.field-meta.xml",
						offset: 23,
					},
				],
			});
			workspace.updateMetadataObject({
				name: "User",
				fields: [
					{
						name: "Name",
						metadataType: "Text",
						apexType: "String",
						referenceTo: [],
						file: "/workspace/objects/User/fields/Name.field-meta.xml",
						offset: 18,
					},
				],
			});

			expect(workspace.inferExpressionType(path, fieldUse)).toBe("String");
			expect(workspace.definitionAt(path, fieldUse)).toEqual({
				file: "/workspace/objects/User/fields/Name.field-meta.xml",
				offset: 18,
			});
			expect(
				workspace.resolveSoqlPlace({
					kind: "field",
					object: "Account",
					path: ["Owner", "Name"],
					segment: 1,
				}),
			).toEqual({
				definition: {
					file: "/workspace/objects/User/fields/Name.field-meta.xml",
					offset: 18,
				},
				hover: "`User.Name`: Text",
			});

			workspace.removeMetadataObject("User");
			expect(workspace.inferExpressionType(path, fieldUse)).toBeUndefined();
			expect(workspace.definitionAt(path, fieldUse)).toBeUndefined();
		} finally {
			workspace.dispose();
		}
	});
});
