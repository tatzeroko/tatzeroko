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
});
