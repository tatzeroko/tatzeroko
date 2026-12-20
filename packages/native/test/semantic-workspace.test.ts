import { describe, expect, it } from "vitest";
import { ARTIFACTS, type BackendKind, loadBackend } from "../src";

const artifacts = process.env.TATZEROKO_ARTIFACTS ?? ARTIFACTS;

describe.each<BackendKind>([
	"native",
	"wasm",
])("the %s semantic workspace", (kind) => {
	it("projects importable Apex methods from the shared semantic model", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace", {
			projects: [
				{
					root: "/consumer",
					units: [
						{
							root: "/consumer/app",
							packageName: "App",
							dependencies: [{ name: "Core" }],
						},
					],
				},
				{
					root: "/provider",
					namespace: "acme",
					units: [
						{ root: "/provider/core", packageName: "Core", dependencies: [] },
					],
				},
			],
		});
		try {
			const source =
				"global class Ctrl { /** Hello. */ @AuraEnabled global static String hello(Integer value) { return ''; } }";
			workspace.updateFile("/provider/core/Ctrl.cls", source);
			expect(workspace.importableMethods("/consumer")).toEqual([
				expect.objectContaining({
					module: "@salesforce/apex/acme.Ctrl.hello",
					owner: expect.objectContaining({ name: "Ctrl" }),
					method: expect.objectContaining({
						name: "hello",
						type: "String",
						offset: source.indexOf("hello"),
						exposed: {
							line: 0,
							column: source.indexOf("hello"),
							docText: "/** Hello. */",
						},
					}),
				}),
			]);
			expect(workspace.importableMethods("/consumer")[0]?.owner).toEqual({
				file: "/provider/core/Ctrl.cls",
				name: "Ctrl",
			});
		} finally {
			workspace.dispose();
		}
	});

	it("makes disposal explicit and rejects later mutations", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		workspace.dispose();
		workspace.dispose();
	});

	it("projects resolved declaration types without exposing Rust identities", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/Shared.cls";
		const source =
			"public class Shared { public String value() { return ''; } }";
		try {
			workspace.updateFile(path, source);
			const resolved = workspace.resolveDeclarationTypes(path, "Shared");
			expect(resolved).toEqual([
				expect.objectContaining({
					visibility: "own",
					declaration: expect.objectContaining({
						file: path,
						name: "Shared",
					}),
				}),
			]);
			expect(resolved[0]?.declaration.members[0]?.offset).toBe(
				source.indexOf("value"),
			);
		} finally {
			workspace.dispose();
		}
	});

	it("uses the host-scanned package layout for dependency visibility", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace", {
			projects: [
				{
					root: "/consumer",
					namespace: "",
					units: [
						{
							root: "/consumer/app",
							packageName: "App",
							dependencies: [{ name: "Core" }],
						},
					],
				},
				{
					root: "/provider",
					namespace: "acme",
					units: [
						{
							root: "/provider/core",
							packageName: "Core",
							dependencies: [],
						},
					],
				},
			],
		});
		const clientPath = "/consumer/app/Client.cls";
		const client =
			"class Client { void run() { acme.Shared value; acme.Shared.call(); acme.Hidden.call(); } }";
		const providerPath = "/provider/core/Api.cls";
		try {
			const indexedFacts = workspace.indexFiles([
				{ path: clientPath, text: client },
				{
					path: providerPath,
					text:
						"global class Shared { global static void call() {} } " +
						"class Hidden { public static void call() {} }",
				},
			]);
			expect(indexedFacts.map(({ path }) => path)).toEqual([
				clientPath,
				providerPath,
			]);
			expect(indexedFacts[1]?.facts.types[0]?.name).toBe("Shared");
			expect(indexedFacts[1]?.facts.identifiers).toContain("shared");
			expect(
				workspace.definitionAt(
					clientPath,
					client.indexOf("acme.Shared.call") + "acme.Shared.".length,
				),
			).toEqual({
				file: providerPath,
				offset: "global class Shared { global static void ".length,
			});
			expect(
				workspace.definitionAt(clientPath, client.indexOf("acme.Hidden.call")),
			).toBeUndefined();
		} finally {
			workspace.dispose();
		}
	});

	it("resolves methods on typed for-each locals", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/Query.cls";
		const source =
			"class Query { List<Query> children; String toSOQL() { return ''; } " +
			"String run() { for (Query child : children) { return child.toSOQL(); } return ''; } }";
		try {
			workspace.updateFile(path, source);
			expect(
				workspace.definitionAt(path, source.lastIndexOf("toSOQL")),
			).toEqual({
				file: path,
				offset: source.indexOf("toSOQL"),
			});
		} finally {
			workspace.dispose();
		}
	});

	it("returns facts from the same parse as an incremental update", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/Updated.cls";
		try {
			const updated = workspace.updateFileWithFacts(
				path,
				"class Updated { String value; }",
			);
			expect(updated.report.kind).toBe("SemanticChange");
			expect(updated.facts.types[0]?.name).toBe("Updated");
			expect(updated.facts.types[0]?.members[0]?.name).toBe("value");
		} finally {
			workspace.dispose();
		}
	});

	it("shares source-member completion and hover through both bindings", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/Query.cls";
		const source =
			"class Base { public String read(Integer value) { return ''; } } " +
			"class Query extends Base { String run() { Query child = new Query(); return child.read(1); } }";
		try {
			workspace.updateFile(path, source);
			const memberOffset = source.lastIndexOf("child.read") + "child.".length;
			const completion = workspace.completionAt(
				path,
				source,
				memberOffset + "rea".length,
			);
			expect(completion).toEqual({
				context: "source-member",
				replace: [memberOffset, memberOffset + 3],
				items: [{ label: "read", kind: "method" }],
			});
			expect(
				workspace.sourceHoverAt(
					path,
					source.lastIndexOf("child.read") + "child.".length,
				),
			).toEqual({
				definition: {
					file: path,
					offset: "class Base { public String ".length,
				},
				contents: "String read(Integer value)",
			});
		} finally {
			workspace.dispose();
		}
	});

	it("completes expression names and binds from the Rust HIR", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/Query.cls";
		const source =
			"// 😀\nclass Query { Integer limitTo; void run() { Integer count = 1; " +
			"List<Account> rows = [SELECT Id FROM Account WHERE Name = :cou]; return co; } }";
		try {
			workspace.updateFile(path, source);
			const bindOffset = source.indexOf(":cou") + ":cou".length;
			expect(workspace.completionAt(path, source, bindOffset)).toEqual({
				context: "bind",
				replace: [bindOffset - 3, bindOffset],
				items: [
					{ label: "count", kind: "variable" },
					{ label: "limitTo", kind: "field" },
					{ label: "run", kind: "method" },
				],
			});

			const nameOffset = source.indexOf("co;") + 2;
			expect(workspace.completionAt(path, source, nameOffset)).toEqual({
				context: "apex-name",
				replace: [nameOffset - 2, nameOffset],
				items: [
					{ label: "Query", kind: "type" },
					{ label: "count", kind: "variable" },
					{ label: "limitTo", kind: "field" },
					{ label: "run", kind: "method" },
				],
			});
		} finally {
			workspace.dispose();
		}
	});

	it("completes Apex types after new through both bindings", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/Query.cls";
		const source =
			"class AccountService {} class AccountController { " +
			"void run() { new AccountS; } }";
		try {
			workspace.updateFile(path, source);
			const offset = source.indexOf("AccountS;") + "AccountS".length;
			expect(workspace.completionAt(path, source, offset)).toEqual({
				context: "apex-type",
				replace: [offset - "AccountS".length, offset],
				items: [{ label: "AccountService", kind: "type" }],
			});
		} finally {
			workspace.dispose();
		}
	});

	it("completes metadata fields in SObject constructors", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/Query.cls";
		const source = "class Query { void run() { new Account(Na); } }";
		try {
			workspace.updateFile(path, source);
			workspace.updateMetadataObject({
				name: "Account",
				fields: [
					{
						name: "Name",
						metadataType: "Text",
						referenceTo: [],
						file: "/schema/Account/Name.xml",
						offset: 1,
					},
				],
			});
			const offset = source.indexOf("Na") + 2;
			expect(workspace.completionAt(path, source, offset)).toEqual({
				context: "constructor-field",
				replace: [offset - 2, offset],
				items: [{ label: "Name", kind: "field" }],
				unresolved: undefined,
			});
		} finally {
			workspace.dispose();
		}
	});

	it("resolves enum values as static members of enum receivers", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/Query.cls";
		const source =
			"class Query { enum SortOrder { ASCENDING, DESCENDING } " +
			"String run() { return SortOrder.ASCENDING.name(); } }";
		try {
			workspace.updateFile(path, source);
			expect(
				workspace.definitionAt(path, source.lastIndexOf("ASCENDING")),
			).toEqual({
				file: path,
				offset: source.indexOf("ASCENDING"),
			});
		} finally {
			workspace.dispose();
		}
	});

	it("resolves sibling nested types from an enclosing nested body", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/Query.cls";
		const source =
			"class Query { enum SortOrder { ASCENDING } class Ordering { " +
			"String run() { return SortOrder.ASCENDING.name(); } } }";
		try {
			workspace.updateFile(path, source);
			expect(
				workspace.definitionAt(path, source.lastIndexOf("ASCENDING")),
			).toEqual({
				file: path,
				offset: source.indexOf("ASCENDING"),
			});
		} finally {
			workspace.dispose();
		}
	});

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
			expect(workspace.estimatedOwnedCapacityBreakdown()).toMatchObject({
				bodyHirBytes: expect.any(Number),
				dependencyBytes: expect.any(Number),
				totalBytes: expect.any(Number),
			});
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

	it("propagates qualified construction types through native and WASM bindings", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/QualifiedConstruction.cls";
		const source =
			"class Outer { class Inner {} } " +
			"class QualifiedConstruction { Outer.Inner make() { return new Outer.Inner(); } }";
		try {
			workspace.updateFile(path, source);
			expect(
				workspace.inferExpressionType(path, source.indexOf("new Outer.Inner")),
			).toBe("Outer.Inner");
		} finally {
			workspace.dispose();
		}
	});

	it("resolves qualified types used in body declarations", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const outerPath = "/workspace/classes/Outer.cls";
		const usePath = "/workspace/classes/Use.cls";
		const outer = "public class Outer { public interface Inner {} }";
		const source = "class Use { void run() { Outer.Inner value; } }";
		try {
			workspace.updateFile(outerPath, outer);
			workspace.updateFile(usePath, source);
			expect(workspace.definitionAt(usePath, source.indexOf("Outer"))).toEqual({
				file: outerPath,
				offset: "public class ".length,
			});
			expect(workspace.definitionAt(usePath, source.indexOf("Inner"))).toEqual({
				file: outerPath,
				offset: "public class Outer { public interface ".length,
			});
		} finally {
			workspace.dispose();
		}
	});

	it("resolves qualified types used in declaration signatures", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/SignatureUse.cls";
		const source =
			"class Outer { public interface Inner {} } " +
			"class Use { void run(Outer.Inner value) {} }";
		try {
			workspace.updateFile(path, source);
			expect(workspace.definitionAt(path, source.lastIndexOf("Inner"))).toEqual(
				{
					file: path,
					offset: source.indexOf("Inner"),
				},
			);
		} finally {
			workspace.dispose();
		}
	});

	it("propagates source field types into chained receiver calls", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/FieldReceiver.cls";
		const source =
			"class Factory { public String make() { return ''; } } " +
			"class FieldReceiver { public static Factory value = new Factory(); " +
			"String run() { return value.make(); } }";
		try {
			workspace.updateFile(path, source);
			expect(
				workspace.inferExpressionType(path, source.indexOf("value.make")),
			).toBe("String");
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

	it("propagates shared platform return types through native and WASM bindings", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/Platform.cls";
		const source =
			"class Platform { Datetime now() { return System.now(); } " +
			"String text() { return String.valueOf(1).trim(); } " +
			"Date next() { return Date.today().addDays(1); } " +
			"Boolean test() { return System.isRunningTest(); } " +
			"Integer cpu() { return System.getCpuTime(); } " +
			"String request() { return System.getRequestId(); } " +
			"Blob decoded() { return EncodingUtil.base64Decode('x'); } }";
		try {
			workspace.updateFile(path, source);
			expect(
				workspace.inferExpressionType(path, source.indexOf("System.now")),
			).toBe("Datetime");
			expect(
				workspace.inferExpressionType(path, source.indexOf("String.valueOf")),
			).toBe("String");
			expect(
				workspace.inferExpressionType(path, source.indexOf("Date.today")),
			).toBe("Date");
			expect(
				workspace.inferExpressionType(
					path,
					source.indexOf("System.isRunningTest"),
				),
			).toBe("Boolean");
			expect(
				workspace.inferExpressionType(
					path,
					source.indexOf("System.getCpuTime"),
				),
			).toBe("Integer");
			expect(
				workspace.inferExpressionType(
					path,
					source.indexOf("System.getRequestId"),
				),
			).toBe("String");
			expect(
				workspace.inferExpressionType(
					path,
					source.indexOf("EncodingUtil.base64Decode"),
				),
			).toBe("Blob");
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
			"public class Consumer { void run() { Library item = new Library(1, |); Library.find('x', |); Library.find(1, |); } }";
		const constructorOffset = markedSource.indexOf("|");
		const methodMarker = markedSource.indexOf("|", constructorOffset + 1);
		const methodOffset = methodMarker - 1;
		const typedMethodOffset = markedSource.lastIndexOf("|");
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

			const typedMethod = workspace.signatureHelp(
				path,
				source,
				typedMethodOffset - 2,
			);
			expect(typedMethod?.activeSignature).toBe(0);
		} finally {
			workspace.dispose();
		}
	});

	it("does not retain signatures across malformed edits", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/Damaged.cls";
		const complete =
			"class Damaged { void work(Integer value) {} void run() { work(1); } }";
		const malformed =
			"class Damaged { void work(Integer value) {} void run() { work(1; ";
		const completeOffset = complete.indexOf("work(1") + "work(".length;
		const malformedOffset = malformed.indexOf("work(1") + "work(".length;
		try {
			workspace.updateFile(path, complete);
			expect(
				workspace.signatureHelp(path, complete, completeOffset)?.signatures,
			).toHaveLength(1);

			workspace.updateFile(path, malformed);
			expect(workspace.signatureHelp(path, malformed, malformedOffset)).toBe(
				undefined,
			);

			const fresh = backend.createSemanticWorkspace("/workspace");
			try {
				fresh.updateFile(path, malformed);
				expect(
					fresh.signatureHelp(path, malformed, malformedOffset),
				).toBeUndefined();
			} finally {
				fresh.dispose();
			}

			workspace.updateFile(path, complete);
			expect(
				workspace.signatureHelp(path, complete, completeOffset)?.signatures,
			).toHaveLength(1);
		} finally {
			workspace.dispose();
		}
	});

	it("provides constructor signatures from field initializers", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/InitializerSignatures.cls";
		const source =
			"class Library { public Library(Integer size, String label) {} } " +
			"class Consumer { Library item = new Library(1, ); }";
		const offset = source.indexOf(", )") + 2;
		try {
			workspace.updateFile(path, source);
			const help = workspace.signatureHelp(path, source, offset);
			expect(help?.signatures.map(({ label }) => label)).toEqual([
				"Library(Integer size, String label)",
			]);
			expect(help?.activeParameter).toBe(1);
		} finally {
			workspace.dispose();
		}
	});

	it("excludes instance methods from static signature help", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/StaticSignatures.cls";
		const source =
			"class Use { " +
			"public static void run() { work( ); } " +
			"public void work(Integer value) {} " +
			"public static void work(String value) {} " +
			"}";
		try {
			workspace.updateFile(path, source);
			const help = workspace.signatureHelp(
				path,
				source,
				source.indexOf("( )") + 2,
			);
			expect(help?.signatures.map(({ label }) => label)).toEqual([
				"void work(String value)",
			]);
		} finally {
			workspace.dispose();
		}
	});

	it("keeps instance overloads in instance signature context", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/InstanceSignatures.cls";
		const source =
			"class Use { " +
			"static void work(String value) {} " +
			"void work(Integer value) { work(1); } " +
			"}";
		try {
			workspace.updateFile(path, source);
			const help = workspace.signatureHelp(
				path,
				source,
				source.indexOf("work(1") + "work(".length,
			);
			expect(help?.signatures.map(({ label }) => label)).toEqual([
				"void work(String value)",
				"void work(Integer value)",
			]);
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

	it("keeps polymorphic SOQL relationship paths unresolved", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const polymorphicPath = {
			kind: "field" as const,
			object: "Task",
			path: ["What", "Name"],
			segment: 1,
		};
		try {
			workspace.updateMetadataObject({
				name: "Task",
				fields: [
					{
						name: "WhatId",
						metadataType: "Lookup",
						referenceTo: ["Account", "Opportunity"],
						relationshipName: "What",
						file: "/workspace/objects/Task/fields/WhatId.xml",
						offset: 10,
					},
				],
			});
			workspace.updateMetadataObject({
				name: "Account",
				fields: [
					{
						name: "OwnerId",
						metadataType: "Lookup",
						referenceTo: ["User"],
						relationshipName: "Owner",
						file: "/workspace/objects/Account/fields/OwnerId.xml",
						offset: 20,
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
						file: "/workspace/objects/User/fields/Name.xml",
						offset: 30,
					},
				],
			});

			expect(workspace.resolveSoqlPlace(polymorphicPath)).toBeUndefined();
			const source =
				"class Query { void run() { [SELECT What.Na FROM Task]; } }";
			workspace.updateFile("/workspace/classes/Query.cls", source);
			const completion = workspace.completionAt(
				"/workspace/classes/Query.cls",
				source,
				source.indexOf("What.Na") + "What.Na".length,
			);
			expect(completion?.items).toEqual([]);
			expect(
				workspace.resolveSoqlPlace({
					kind: "field",
					object: "Task",
					path: ["What"],
					segment: 0,
				}),
			).toEqual({
				definition: {
					file: "/workspace/objects/Task/fields/WhatId.xml",
					offset: 10,
				},
				hover: "`Task.WhatId`: Lookup",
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
					file: "/workspace/objects/User/fields/Name.xml",
					offset: 30,
				},
				hover: "`User.Name`: Text",
			});
		} finally {
			workspace.dispose();
		}
	});

	it("keeps metadata snapshots isolated by project and replaces stale objects", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace", {
			projects: [
				{ root: "/one", units: [] },
				{ root: "/two", units: [] },
			],
		});
		const snapshot = (field: string, file: string) => ({
			origin: {
				orgId: "org",
				userId: "user",
				capturedAt: "now",
				file,
				generation: 1,
			},
			objects: [
				{
					name: "Account",
					fields: [
						{
							name: field,
							metadataType: "Text",
							apexType: "String",
							referenceTo: [],
							file,
							offset: 1,
						},
					],
				},
			],
		});
		try {
			workspace.replaceMetadataSnapshot(
				"/one",
				snapshot("OneOnly", "/one/schema.json"),
			);
			workspace.replaceMetadataSnapshot(
				"/two",
				snapshot("TwoOnly", "/two/schema.json"),
			);
			const place = {
				kind: "field" as const,
				object: "Account",
				path: ["OneOnly"],
				segment: 0,
			};
			expect(
				workspace.resolveSoqlPlaceAt("/one/classes/Query.cls", place),
			).toEqual({
				definition: { file: "/one/schema.json", offset: 1 },
				hover: "`Account.OneOnly`: Text",
			});
			expect(
				workspace.resolveSoqlPlaceAt("/two/classes/Query.cls", place),
			).toBeUndefined();

			workspace.replaceMetadataSnapshot(
				"/one",
				snapshot("Replacement", "/one/replacement.json"),
			);
			expect(
				workspace.resolveSoqlPlaceAt("/one/classes/Query.cls", place),
			).toBeUndefined();
		} finally {
			workspace.dispose();
		}
	});

	it("resolves explicit describe child relationships without child fields", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/Query.cls";
		const source =
			"class Query { void run() { [SELECT (SELECT Id FROM Co) FROM Account]; } }";
		try {
			workspace.updateFile(path, source);
			workspace.updateMetadataObject({
				name: "Account",
				fields: [],
				childRelationships: [
					{
						name: "Contacts",
						childObject: "Contact",
						field: "AccountId",
						file: "/schema/Contact/AccountId.xml",
						offset: 12,
					},
				],
			});

			expect(
				workspace.resolveSoqlPlace({
					kind: "relationship",
					parent: "Account",
					relationship: "Contacts",
				}),
			).toEqual({
				definition: {
					file: "/schema/Contact/AccountId.xml",
					offset: 12,
				},
				hover:
					"`Contacts`: `Contact` records whose `AccountId` is this `Account`",
			});
			const offset = source.lastIndexOf("Co") + 2;
			expect(workspace.completionAt(path, source, offset)).toEqual({
				context: "soql-object",
				replace: [offset - 2, offset],
				items: [{ label: "Contacts", kind: "relationship" }],
			});

			workspace.updateMetadataObject({
				name: "Contact",
				fields: [
					{
						name: "Name",
						metadataType: "Text",
						referenceTo: [],
						file: "/schema/Contact/Name.xml",
						offset: 20,
					},
					{
						name: "AccountId",
						metadataType: "Lookup",
						referenceTo: ["Account"],
						file: "/schema/Contact/AccountId.xml",
						offset: 12,
					},
				],
			});
			const fieldSource =
				"class Query { void run() { [SELECT (SELECT Na FROM Contacts) FROM Account]; } }";
			const fieldOffset = fieldSource.indexOf("Na") + 2;
			expect(workspace.completionAt(path, fieldSource, fieldOffset)).toEqual({
				context: "soql-field",
				replace: [fieldOffset - 2, fieldOffset],
				items: [
					{ label: "AccountId", kind: "field" },
					{ label: "Name", kind: "field" },
				],
				unresolved: undefined,
			});
		} finally {
			workspace.dispose();
		}
	});

	it("completes metadata-backed SOQL objects and fields", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/Query.cls";
		const source =
			"class Query { void run() { List<Account> rows = [SELECT Na FROM Account]; } }";
		try {
			workspace.updateFile(path, source);
			workspace.updateMetadataObject({
				name: "Account",
				fields: [
					{
						name: "Name",
						metadataType: "Text",
						referenceTo: [],
						file: "/schema/Account/Name.xml",
						offset: 1,
					},
				],
			});
			workspace.updateMetadataObject({
				name: "User",
				fields: [],
			});
			const fieldOffset = source.indexOf("Na") + 2;
			expect(workspace.completionAt(path, source, fieldOffset)).toEqual({
				context: "soql-field",
				replace: [fieldOffset - 2, fieldOffset],
				items: [{ label: "Name", kind: "field" }],
			});
			const objectSource =
				"class Query { void run() { List<Account> rows = [SELECT Name FROM Ac]; } }";
			const objectOffset = objectSource.lastIndexOf("Ac") + 2;
			expect(workspace.completionAt(path, objectSource, objectOffset)).toEqual({
				context: "soql-object",
				replace: [objectOffset - 2, objectOffset],
				items: [
					{ label: "Account", kind: "object" },
					{ label: "User", kind: "object" },
				],
			});
		} finally {
			workspace.dispose();
		}
	});

	it("completes fields through SOQL parent relationship paths", () => {
		const backend = loadBackend(kind, artifacts);
		const workspace = backend.createSemanticWorkspace("/workspace");
		const path = "/workspace/classes/Query.cls";
		const source =
			"class Query { void run() { [SELECT Owner.Na FROM Account]; } }";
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
						file: "/schema/Account/OwnerId.xml",
						offset: 1,
					},
				],
			});
			workspace.updateMetadataObject({
				name: "User",
				fields: [
					{
						name: "Name",
						metadataType: "Text",
						referenceTo: [],
						file: "/schema/User/Name.xml",
						offset: 2,
					},
				],
			});

			const offset = source.indexOf("Na") + 2;
			expect(workspace.completionAt(path, source, offset)).toEqual({
				context: "soql-field",
				replace: [offset - 2, offset],
				items: [{ label: "Name", kind: "field" }],
				unresolved: undefined,
			});
			const dotSource =
				"class Query { void run() { [SELECT Owner. FROM Account]; } }";
			const dotOffset = dotSource.indexOf("Owner.") + "Owner.".length;
			expect(workspace.completionAt(path, dotSource, dotOffset)).toEqual({
				context: "soql-field",
				replace: [dotOffset, dotOffset],
				items: [{ label: "Name", kind: "field" }],
				unresolved: undefined,
			});
		} finally {
			workspace.dispose();
		}
	});
});
