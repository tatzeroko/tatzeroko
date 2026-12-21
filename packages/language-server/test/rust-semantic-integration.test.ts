import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { ARTIFACTS } from "@tatzeroko/native";
import { afterEach, describe, expect, it } from "vitest";
import {
	CancellationToken,
	type Connection,
	type TextDocuments,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { decorateLanguageHandlers } from "../src/handlers";
import {
	loadRustSemanticBackend,
	type RustSemanticBackendKind,
} from "../src/rust-semantic-backend";
import {
	createWorkspaceService,
	type WorkspaceService,
} from "../src/workspace";

const SOURCE = {
	"base/sfdx-project.json":
		'{"packageDirectories":[{"path":"src","package":"base"}]}',
	"base/src/classes/Factory.cls":
		"class Factory { global String make(Integer value) { return ''; } }",
	"user/sfdx-project.json":
		'{"packageDirectories":[{"path":"src","package":"user","dependencies":[{"package":"base"}]}]}',
	"user/src/classes/Use.cls":
		"class Use { String run() { Factory factory = new Factory(); return factory.make(1); } }",
};

describe.each<RustSemanticBackendKind>([
	"native",
	"wasm",
])("experimental Rust language-server backend (%s)", (kind) => {
	let root: string;
	let service: WorkspaceService;

	const at = (file: string) => path.join(root, file);
	const write = (file: string, text: string) => {
		const target = at(file);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, text);
	};

	afterEach(() => {
		service?.dispose();
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("routes supported editor queries through Rust across packages", async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "tz-rust-ls-"));
		for (const [file, text] of Object.entries(SOURCE)) {
			write(file, text);
		}
		const backend = loadRustSemanticBackend(kind, ARTIFACTS);
		service = createWorkspaceService({
			roots: [root],
			onTypings: () => {},
			rustSemantic: backend,
		});
		await service.initialize();

		const file = at("user/src/classes/Use.cls");
		const text = fs.readFileSync(file, "utf8");
		const typeUse = text.indexOf("Factory factory");
		const call = text.indexOf("factory.make");
		expect(service.definitions(file, text, typeUse + 1)).toEqual([
			{
				file: at("base/src/classes/Factory.cls"),
				offset: SOURCE["base/src/classes/Factory.cls"].indexOf("Factory"),
				length: 0,
			},
		]);
		expect(service.definitions(file, text, call + "factory.".length)).toEqual([
			{
				file: at("base/src/classes/Factory.cls"),
				offset:
					SOURCE["base/src/classes/Factory.cls"].indexOf("String make") +
					"String ".length,
				length: 0,
			},
		]);
		expect(
			service.signatureHelp(file, text, text.indexOf("make(1") + 5),
		).toEqual({
			signatures: [
				{
					label: "String make(Integer value)",
					parameters: [[12, 25]],
					file: at("base/src/classes/Factory.cls"),
					offset:
						SOURCE["base/src/classes/Factory.cls"].indexOf("String make") +
						"String ".length,
				},
			],
			activeSignature: 0,
			activeParameter: 0,
		});

		const status = service.status();
		expect(status.rustSemantic.backend).toBe(kind);
		expect(status.rustSemantic.bindingCalls).toBeGreaterThan(0);
		expect(status.rustSemantic.duplicateApexIndexing).toBe(false);
		expect(status.rustSemantic.unsupportedRequests).toBe(0);

		let definitionHandler:
			| ((params: unknown, token: CancellationToken) => Promise<unknown>)
			| undefined;
		const connection = new Proxy(
			{},
			{
				get:
					(_, name) =>
					(
						handler: (
							params: unknown,
							token: CancellationToken,
						) => Promise<unknown>,
					) => {
						if (name === "onDefinition") {
							definitionHandler = handler;
						}
					},
			},
		) as unknown as Connection;
		const uri = pathToFileURL(file).href;
		const document = TextDocument.create("file:///use.cls", "apex", 1, text);
		const documents = {
			get: (requested: string) => (requested === uri ? document : undefined),
		} as unknown as TextDocuments<TextDocument>;
		decorateLanguageHandlers({
			connection,
			documents,
			lastEdit: () => undefined,
			state: {
				service,
				options: {},
				canWatchFiles: false,
				canFollowWorkspaceFolders: false,
			},
		});
		const response = await definitionHandler?.(
			{
				textDocument: { uri },
				position: document.positionAt(call + "factory.".length),
			},
			CancellationToken.None,
		);
		expect(response).toEqual([
			{
				uri: pathToFileURL(at("base/src/classes/Factory.cls")).href,
				range: {
					start: { line: 0, character: 30 },
					end: { line: 0, character: 30 },
				},
			},
		]);
	});

	it("projects source SObject metadata into Rust completion", async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "tz-rust-soql-"));
		write("sfdx-project.json", '{"packageDirectories":[{"path":"src"}]}');
		write(
			"src/objects/Probe__c/Probe__c.object-meta.xml",
			"<CustomObject><fullName>Probe__c</fullName><label>Probe</label></CustomObject>",
		);
		write(
			"src/objects/Probe__c/fields/Score__c.field-meta.xml",
			"<CustomField><fullName>Score__c</fullName><type>Number</type><label>Score</label></CustomField>",
		);
		write(
			"src/classes/Query.cls",
			"class Query { void run() { [SELECT  FROM ]; } }",
		);
		service = createWorkspaceService({
			roots: [root],
			onTypings: () => {},
			rustSemantic: loadRustSemanticBackend(kind, ARTIFACTS),
		});
		await service.initialize();
		const file = at("src/classes/Query.cls");
		const text = fs.readFileSync(file, "utf8");
		const result = service.apexCompletion(
			file,
			text,
			text.indexOf("FROM") + "FROM ".length,
		);
		expect(result?.items.map(({ label }) => label)).toContain("Probe__c");
	});

	it("uses the Rust declaration projection while preserving emitted typings", async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "tz-rust-typing-"));
		write(
			"sfdx-project.json",
			'{"packageDirectories":[{"path":"src","package":"app"}]}',
		);
		write(
			"src/classes/Ctrl.cls",
			"public class Ctrl {\n\t/**\n\t * Finds records.\n\t */\n\t@AuraEnabled public static String find(Integer id) { return ''; }\n}",
		);
		write("src/lwc/btn/btn.js", "export const value = 1;");
		const published: ReadonlyArray<unknown>[] = [];
		const backend = loadRustSemanticBackend(kind, ARTIFACTS);
		service = createWorkspaceService({
			roots: [root],
			onTypings: (projects) => published.push(projects),
			rustSemantic: backend,
		});
		await service.initialize();

		const typings = published.at(-1)?.[0] as {
			modules: Readonly<Record<string, string>>;
			files: Readonly<Record<string, string>>;
		};
		const apex = "@salesforce/apex/Ctrl.find";
		expect(typings.modules[apex]).toBeDefined();
		expect(typings.files[typings.modules[apex]]).toContain("Promise<string>");
		expect(typings.modules["c/btn"]).toMatch(/lwc\/btn\/btn\.js$/);
	});

	it("uses Rust Apex identities for LWC method references", async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "tz-rust-lwc-refs-"));
		write("sfdx-project.json", '{"packageDirectories":[{"path":"src"}]}');
		const apexFile = "src/classes/Ctrl.cls";
		const apex =
			"public class Ctrl { @AuraEnabled public static String find(Integer id) { return ''; } }";
		write(apexFile, apex);
		const useFile = "src/classes/Use.cls";
		const use = "public class Use { String run() { return Ctrl.find(1); } }";
		write(useFile, use);
		write(
			"src/lwc/btn/btn.js",
			"import find from '@salesforce/apex/Ctrl.find';\nexport { find };",
		);
		const backend = loadRustSemanticBackend(kind, ARTIFACTS);
		service = createWorkspaceService({
			roots: [root],
			onTypings: () => {},
			rustSemantic: backend,
		});
		await service.initialize();

		const references = await service.references(
			at(useFile),
			use,
			use.indexOf("find"),
		);
		expect(references).toContainEqual({
			file: at("src/lwc/btn/btn.js"),
			offset: "import find from '".length,
			length: "@salesforce/apex/Ctrl.find".length,
		});
		const declarationReferences = await service.references(
			at(apexFile),
			apex,
			apex.indexOf("find"),
		);
		expect(declarationReferences).toContainEqual({
			file: at("src/lwc/btn/btn.js"),
			offset: "import find from '".length,
			length: "@salesforce/apex/Ctrl.find".length,
		});
	});

	it("keeps complete generated typings byte-identical to TypeScript", async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "tz-rust-typing-parity-"));
		write(
			"sfdx-project.json",
			'{"packageDirectories":[{"path":"src","package":"app"}]}',
		);
		write(
			"src/classes/Ctrl.cls",
			"public class Ctrl {\n\t/** Finds records. */\n\t@AuraEnabled public static String find(Integer id) { return ''; }\n}",
		);
		write("src/lwc/btn/btn.js", "export const value = 1;");

		const baseline: ReadonlyArray<unknown>[] = [];
		const reference = createWorkspaceService({
			roots: [root],
			onTypings: (projects) => baseline.push(projects),
		});
		await reference.initialize();

		const projected: ReadonlyArray<unknown>[] = [];
		const backend = loadRustSemanticBackend(kind, ARTIFACTS);
		service = createWorkspaceService({
			roots: [root],
			onTypings: (projects) => projected.push(projects),
			rustSemantic: backend,
		});
		await service.initialize();
		reference.dispose();

		expect(projected.at(-1)).toEqual(baseline.at(-1));
	});

	it("keeps generated typings equivalent through body and signature edits", async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "tz-rust-typing-edits-"));
		write("sfdx-project.json", '{"packageDirectories":[{"path":"src"}]}');
		const file = "src/classes/Ctrl.cls";
		const initial =
			"public class Ctrl { @AuraEnabled public static String find(Integer id) { return ''; } }";
		write(file, initial);

		const baseline: ReadonlyArray<unknown>[] = [];
		const reference = createWorkspaceService({
			roots: [root],
			onTypings: (projects) => baseline.push(projects),
		});
		await reference.initialize();
		const projected: ReadonlyArray<unknown>[] = [];
		service = createWorkspaceService({
			roots: [root],
			onTypings: (projects) => projected.push(projects),
			rustSemantic: loadRustSemanticBackend(kind, ARTIFACTS),
		});
		await service.initialize();
		const initialTypings = baseline.at(-1);

		write(file, initial.replace("return ''", "return 'body'"));
		await reference.filesChanged([at(file)]);
		await service.filesChanged([at(file)]);
		await reference.idle();
		await service.idle();
		expect(projected.at(-1)).toEqual(initialTypings);

		write(
			file,
			initial.replace(
				"String find(Integer id)",
				"String find(Integer id, String prefix)",
			),
		);
		await reference.filesChanged([at(file)]);
		await service.filesChanged([at(file)]);
		await reference.idle();
		await service.idle();
		expect(projected.at(-1)).toEqual(baseline.at(-1));
		reference.dispose();
	});

	it("keeps virtual Apex return shapes equivalent", async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "tz-rust-virtual-types-"));
		write("sfdx-project.json", '{"packageDirectories":[{"path":"src"}]}');
		write(
			"src/classes/Ctrl.cls",
			`public virtual class Base {
	@AuraEnabled public String baseName;
}
public class Child extends Base {
	@AuraEnabled public String childName;
}
public class Ctrl {
	@AuraEnabled public static Child find() { return null; }
}`,
		);

		const baseline: ReadonlyArray<unknown>[] = [];
		const reference = createWorkspaceService({
			roots: [root],
			onTypings: (projects) => baseline.push(projects),
		});
		await reference.initialize();
		const projected: ReadonlyArray<unknown>[] = [];
		service = createWorkspaceService({
			roots: [root],
			onTypings: (projects) => projected.push(projects),
			rustSemantic: loadRustSemanticBackend(kind, ARTIFACTS),
		});
		await service.initialize();
		reference.dispose();
		expect(projected.at(-1)).toEqual(baseline.at(-1));
	});

	it("keeps nested virtual Apex return shapes equivalent", async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "tz-rust-nested-types-"));
		write("sfdx-project.json", '{"packageDirectories":[{"path":"src"}]}');
		write(
			"src/classes/Ctrl.cls",
			`public class Ctrl {
	public class Row {
		@AuraEnabled public String name;
		@AuraEnabled public List<Row> children;
	}
	@AuraEnabled public static List<Row> rows(Integer size) { return null; }
}`,
		);

		const baseline: ReadonlyArray<unknown>[] = [];
		const reference = createWorkspaceService({
			roots: [root],
			onTypings: (projects) => baseline.push(projects),
		});
		await reference.initialize();
		const projected: ReadonlyArray<unknown>[] = [];
		service = createWorkspaceService({
			roots: [root],
			onTypings: (projects) => projected.push(projects),
			rustSemantic: loadRustSemanticBackend(kind, ARTIFACTS),
		});
		await service.initialize();
		reference.dispose();
		expect(projected.at(-1)).toEqual(baseline.at(-1));
	});

	it("keeps malformed edits and workspace additions observable without TypeScript fallback", async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "tz-rust-ls-"));
		for (const [file, text] of Object.entries(SOURCE)) {
			write(file, text);
		}
		service = createWorkspaceService({
			roots: [root],
			onTypings: () => {},
			rustSemantic: loadRustSemanticBackend(kind, ARTIFACTS),
		});
		await service.initialize();

		const file = at("user/src/classes/Use.cls");
		const malformed = "class Use { String run() { return missing.make( ;";
		service.documentChanged(file, malformed, { version: 2 });
		expect(
			service.definitions(file, malformed, malformed.indexOf("missing")),
		).toEqual([]);
		expect(service.status().rustSemantic.unsupportedRequests).toBeGreaterThan(
			0,
		);

		write(
			"user/src/classes/NewFactory.cls",
			"class NewFactory { String make() { return ''; } }",
		);
		service.filesChanged([at("user/src/classes/NewFactory.cls")]);
		await service.idle();
		const restored =
			"class Use { String run() { NewFactory value; return value.make(); } }";
		service.documentChanged(file, restored, { version: 3 });
		expect(
			service.definitions(file, restored, restored.indexOf("NewFactory") + 1),
		).toEqual([
			{
				file: at("user/src/classes/NewFactory.cls"),
				offset: "class ".length,
				length: 0,
			},
		]);
		service.documentChanged(file, malformed, { version: 2 });
		expect(service.openText(file)).toBe(restored);
		expect(service.status().rustSemantic.updateMilliseconds).toBeGreaterThan(0);
	});

	it("removes Rust files and refreshes layout when workspace folders change", async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "tz-rust-folders-"));
		const first = path.join(root, "first");
		const second = path.join(root, "second");
		const firstFile = path.join(first, "src/classes/First.cls");
		const secondFile = path.join(second, "src/classes/Second.cls");
		for (const [folder, name] of [
			[first, "First"],
			[second, "Second"],
		] as const) {
			write(
				path.relative(root, path.join(folder, "sfdx-project.json")),
				'{"packageDirectories":[{"path":"src"}]}',
			);
			write(
				path.relative(root, path.join(folder, `src/classes/${name}.cls`)),
				`public class ${name} {}\nclass Use${name} { ${name} value = new ${name}(); }`,
			);
		}
		service = createWorkspaceService({
			roots: [first],
			onTypings: () => {},
			rustSemantic: loadRustSemanticBackend(kind, ARTIFACTS),
		});
		await service.initialize();
		const firstText = fs.readFileSync(firstFile, "utf8");
		expect(
			service.definitions(
				firstFile,
				firstText,
				firstText.lastIndexOf("First") + 1,
			),
		).toHaveLength(1);

		service.workspaceFoldersChanged([second], [first]);
		await service.idle();

		expect(
			service.definitions(firstFile, firstText, firstText.indexOf("First") + 1),
		).toEqual([]);
		const secondText = fs.readFileSync(secondFile, "utf8");
		expect(
			service.definitions(
				secondFile,
				secondText,
				secondText.lastIndexOf("Second") + 1,
			),
		).toHaveLength(1);
		expect(service.status().rustSemantic.duplicateApexIndexing).toBe(false);
	});

	it("falls back to the TypeScript index after a Rust update failure", async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "tz-rust-failure-"));
		for (const [file, text] of Object.entries(SOURCE)) {
			write(file, text);
		}
		const loaded = loadRustSemanticBackend(kind, ARTIFACTS);
		let fail = true;
		const backend = {
			...loaded,
			createWorkspace: (
				workspaceRoot: string,
				layout: Parameters<typeof loaded.createWorkspace>[1],
			) => {
				const workspace = loaded.createWorkspace(workspaceRoot, layout);
				return new Proxy(workspace, {
					get(target, property, receiver) {
						if (property === "updateFileWithFacts" && fail) {
							fail = false;
							return () => {
								throw new Error("injected Rust update failure");
							};
						}
						return Reflect.get(target, property, receiver);
					},
				});
			},
		};
		service = createWorkspaceService({
			roots: [root],
			onTypings: () => {},
			rustSemantic: backend,
		});
		await service.initialize();

		const file = at("user/src/classes/Use.cls");
		const edited =
			"class Use { String run() { Factory factory; return factory.make(1); } }";
		service.documentChanged(file, edited, { version: 2 });
		await service.idle();

		expect(service.status().rustSemantic.failure).toContain(
			"injected Rust update failure",
		);
		expect(
			service.definitions(file, edited, edited.indexOf("Factory") + 1),
		).toEqual([
			{
				file: at("base/src/classes/Factory.cls"),
				offset: SOURCE["base/src/classes/Factory.cls"].indexOf("Factory"),
				length: 0,
			},
		]);
		expect(service.status().rustSemantic.duplicateApexIndexing).toBe(false);
	});

	it("rescans and recreates Rust after a disk update failure", async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "tz-rust-disk-failure-"));
		for (const [file, text] of Object.entries(SOURCE)) {
			write(file, text);
		}
		const loaded = loadRustSemanticBackend(kind, ARTIFACTS);
		let fail = false;
		let creations = 0;
		const backend = {
			...loaded,
			createWorkspace: (
				workspaceRoot: string,
				layout: Parameters<typeof loaded.createWorkspace>[1],
			) => {
				creations += 1;
				const workspace = loaded.createWorkspace(workspaceRoot, layout);
				return new Proxy(workspace, {
					get(target, property, receiver) {
						if (property === "indexFiles" && fail) {
							fail = false;
							return () => {
								throw new Error("injected disk indexing failure");
							};
						}
						return Reflect.get(target, property, receiver);
					},
				});
			},
		};
		service = createWorkspaceService({
			roots: [root],
			onTypings: () => {},
			rustSemantic: backend,
		});
		await service.initialize();
		const file = at("user/src/classes/Use.cls");
		const edited =
			"class Use { String run() { Factory factory; return factory.make(2); } }";
		fs.writeFileSync(file, edited);
		fail = true;
		service.filesChanged([file]);
		await service.idle();
		await service.idle();

		expect(service.status().rustSemantic.failure).toContain(
			"injected disk indexing failure",
		);
		expect(creations).toBeGreaterThan(1);
		expect(
			service.definitions(file, edited, edited.indexOf("Factory") + 1),
		).toEqual([
			{
				file: at("base/src/classes/Factory.cls"),
				offset: SOURCE["base/src/classes/Factory.cls"].indexOf("Factory"),
				length: 0,
			},
		]);
	});
});
