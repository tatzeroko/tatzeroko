import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	generateTypings,
	HostWorkspace,
	parseProject,
	WorkspaceModel,
} from "@tatzeroko/core";
import { loadBackend } from "@tatzeroko/native";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TsServer } from "./tsserver-process";

const runtime = loadBackend("native").createRuntime(1);
const createWorkspace = () =>
	new HostWorkspace((schema) => runtime.createSemanticWorkspace(schema));

const packageRoot = path.resolve(__dirname, "..");

/** "Cannot find module"; TS 5 and 6 word it differently for default settings. */
const UNRESOLVED = [2307, 2792];

describe("plugin in tsserver", () => {
	let root: string;
	let server: TsServer;
	const at = (file: string) => path.join(root, file);
	const write = (file: string, text: string) => {
		fs.mkdirSync(path.dirname(at(file)), { recursive: true });
		fs.writeFileSync(at(file), text);
		return at(file);
	};
	const errors = async (file: string) =>
		(await server.ask("semanticDiagnosticsSync", { file })).body.map(
			(d: { code: number }) => d.code,
		);

	beforeEach(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz ts ")));
		const scope = at("probe/node_modules/@tatzeroko");
		fs.mkdirSync(scope, { recursive: true });
		fs.symlinkSync(
			packageRoot,
			path.join(scope, "typescript-plugin"),
			"junction",
		);
		write("w/sfdx-project.json", "{}");
		// No `extends`: what the Salesforce extension generates, plus checkJs.
		write(
			"w/app/lwc/jsconfig.json",
			'{"compilerOptions":{"checkJs":true,"target":"es2022","module":"esnext","types":[]},"include":["**/*","../../.sfdx/typings/lwc/**/*.d.ts"]}',
		);
		write(
			"w/.sfdx/typings/lwc/apex/Ctl.d.ts",
			'declare module "@salesforce/apex/Ctl.find" { export default function find(): Promise<any>; }',
		);
		server = new TsServer(at("probe"));
	});

	afterEach(() => {
		server.dispose();
		fs.rmSync(root, { recursive: true, force: true });
	});

	const source =
		'import find from "@salesforce/apex/Ctl.find";\nimport { a } from "c/btn";\nfind({ q: 1 });\na;\n';

	const push = (type: string, extra: Record<string, string> = {}) => {
		const w = at("w").replace(/\\/g, "/");
		const file = `${w}/.tatzeroko-virtual/apex/Ctl.find.d.ts`;
		return server.ask("configurePlugin", {
			pluginName: "@tatzeroko/typescript-plugin",
			configuration: {
				projects: [
					{
						root: w,
						modules: {
							"@salesforce/apex/Ctl.find": file,
							"c/btn": `${w}/more/lwc/btn/btn.js`,
							...extra,
						},
						files: {
							[file]: `export default function find(params: { q: ${type} }): Promise<number>;\n//# sourceMappingURL=Ctl.find.d.ts.map\n`,
							[`${file}.map`]: JSON.stringify({
								version: 3,
								file: "Ctl.find.d.ts",
								sources: ["../../Ctl.cls"],
								names: [],
								// Column 24 of the declaration to line 2, column 15.
								mappings: "wBACeA,I".replace("A,I", ",IAAI"),
							}),
						},
					},
				],
			},
		});
	};

	const open = () => {
		write("w/more/lwc/btn/btn.js", "export const a = 1;");
		write("w/Ctl.cls", "class Ctl {\n  static void find() {}\n}\n");
		const file = write("w/app/lwc/main/main.js", source);
		server.send("open", { file });
		return file;
	};
	const definition = async (file: string, line: number) =>
		(await server.ask("definition", { file, line, offset: 1 })).body.map(
			(d: { file: string; start: { line: number; offset: number } }) =>
				`${path.basename(d.file)}:${d.start.line}:${d.start.offset}`,
		);

	it("resolves pushed modules over sfdx stubs, without files on disk", async () => {
		const file = open();
		expect(UNRESOLVED).toContain((await errors(file))[0]);
		await push("string");
		expect(await errors(file)).toEqual([2322]);
		expect(await definition(file, 3)).toEqual(["Ctl.cls:2:16"]);
		expect(await definition(file, 4)).toEqual(["btn.js:1:14"]);
		expect(fs.existsSync(at("w/.tatzeroko-virtual"))).toBe(false);
	}, 30000);

	it("applies type changes and later modules to open files", async () => {
		const file = open();
		await push("string");
		expect(await errors(file)).toEqual([2322]);
		await push("number");
		expect(await errors(file)).toEqual([]);
		const other = write(
			"w/app/lwc/other/other.js",
			'import { b } from "c/late"; b;',
		);
		write("w/more/lwc/late/late.js", "export const b = 1;");
		server.send("open", { file: other });
		expect(UNRESOLVED).toContain((await errors(other))[0]);
		const late = `${at("w").replace(/\\/g, "/")}/more/lwc/late/late.js`;
		await push("number", { "c/late": late });
		expect(await errors(other)).toEqual([]);
	}, 30000);

	// Editors check open files again only when told to; tsserver's own
	// reloadProjects() tells nobody.
	it("tells the editor to check open files again when declarations change", async () => {
		const file = open();
		expect(UNRESOLVED).toContain((await errors(file))[0]);
		const told = async (count: number) => {
			const end = Date.now() + 10000;
			const seen = () =>
				server.updates.filter((files) => files.includes(file)).length;
			while (seen() < count && Date.now() < end)
				await new Promise((resolve) => setTimeout(resolve, 100));
			return seen();
		};
		await push("string");
		expect(await told(1)).toBe(1);
		await push("number");
		expect(await told(2)).toBe(2);
		expect(await errors(file)).toEqual([]);
	}, 30000);

	it("resolves shared shapes next to the declarations", async () => {
		const w = at("w").replace(/\\/g, "/");
		const folder = `${w}/.tatzeroko-virtual`;
		const file = write(
			"w/app/lwc/main/main.js",
			'import find from "@salesforce/apex/Ctl.find";\nfind().then((r) => { r.name; r.gone; });\n',
		);
		server.send("open", { file });
		await server.ask("configurePlugin", {
			pluginName: "@tatzeroko/typescript-plugin",
			configuration: {
				projects: [
					{
						root: w,
						modules: {
							"@salesforce/apex/Ctl.find": `${folder}/apex/Ctl.find.d.ts`,
						},
						files: {
							[`${folder}/apex/Ctl.find.d.ts`]:
								'import type * as _ from "../shapes";\ndeclare const find: { (): Promise<_.Row> };\nexport default find;\n',
							[`${folder}/shapes.d.ts`]:
								"export interface Row { name: string }\n",
						},
					},
				],
			},
		});
		// `any` would report nothing for `gone`.
		expect(await errors(file)).toEqual([2339]);
	}, 30000);

	it("goes from a generated declaration to Apex only", async () => {
		const w = at("w").replace(/\\/g, "/");
		const apex =
			"public class Ctl {\n\t/**\n\t * Doc.\n\t */\n\t@AuraEnabled public static List<Row> find(String q) { return null; }\n\tpublic class Row { @AuraEnabled public String name; }\n}\n";
		write("w/Ctl.cls", apex);
		const ws = createWorkspace();
		const manifest = '{"packageDirectories":[{"path":"."}]}';
		ws.setModel(
			new WorkspaceModel([parseProject(`${w}/sfdx-project.json`, manifest)]),
		);
		ws.update(`${w}/Ctl.cls`, apex);
		const typings = generateTypings(
			{ model: ws.model, apex: ws.apex, sobjects: ws.sobjects, lwc: ws.lwc },
			ws.model.projects[0],
		);
		const file = write(
			"w/app/lwc/main/main.js",
			'import find from "@salesforce/apex/Ctl.find";\nfind({ q: "" }).then((r) => {\nr[0].name;\n});\nconst f = find;\n',
		);
		server.send("open", { file });
		await server.ask("configurePlugin", {
			pluginName: "@tatzeroko/typescript-plugin",
			configuration: { projects: [typings] },
		});
		expect(await errors(file)).toEqual([]);
		// A declaration with errors of its own silently becomes `any`.
		for (const path_ of Object.keys(typings.files))
			if (path_.endsWith(".d.ts")) expect(await errors(path_)).toEqual([]);
		const wrong = write(
			"w/app/lwc/wrong/wrong.js",
			'import find from "@salesforce/apex/Ctl.find";\nfind({ q: "" }).then((r) => { r[0].gone; r[0].name.gone; });\n',
		);
		server.send("open", { file: wrong });
		expect(await errors(wrong)).toEqual([2339, 2339]);
		const go = async (line: number, offset: number) =>
			(await server.ask("definition", { file, line, offset })).body.map(
				(d: { file: string; start: { line: number; offset: number } }) =>
					`${path.basename(d.file)}:${d.start.line}:${d.start.offset}`,
			);
		expect(await go(1, 8)).toEqual(["Ctl.cls:5:39"]);
		expect(await go(2, 1)).toEqual(["Ctl.cls:5:39"]);
		expect(await go(5, 11)).toEqual(["Ctl.cls:5:39"]);
		expect(await go(3, 6)).toEqual(["Ctl.cls:6:48"]);
	}, 30000);

	// TypeScript 5.9 takes an import of a locally declared default export for a
	// whole module, and "move to a new file" threw, failing every code action.
	it("moves a function that calls an Apex method to a new file", async () => {
		const w = at("w").replace(/\\/g, "/");
		const apex =
			"public class Ctl {\n\t@AuraEnabled public static void save() {}\n}\n";
		write("w/Ctl.cls", apex);
		const ws = createWorkspace();
		ws.setModel(
			new WorkspaceModel([
				parseProject(
					`${w}/sfdx-project.json`,
					'{"packageDirectories":[{"path":"."}]}',
				),
			]),
		);
		ws.update(`${w}/Ctl.cls`, apex);
		const typings = generateTypings(
			{ model: ws.model, apex: ws.apex, sobjects: ws.sobjects, lwc: ws.lwc },
			ws.model.projects[0],
		);
		const file = write(
			"w/app/lwc/main/main.js",
			'import save from "@salesforce/apex/Ctl.save";\n\nexport function probe() {\n\treturn save(), "see .tatzeroko-virtual/apex/Ctl.save";\n}\nexport const held = save;\n',
		);
		server.send("open", { file });
		await server.ask("configurePlugin", {
			pluginName: "@tatzeroko/typescript-plugin",
			configuration: { projects: [typings] },
		});
		await server.ask("configure", {
			preferences: { allowTextChangesInNewFiles: true },
		});
		// The namespace that keeps the refactor working is not shown.
		const binding = { file, line: 1, offset: 9 };
		for (const place of [binding, { file, line: 4, offset: 10 }]) {
			const info = await server.ask("quickinfo", place);
			expect(info.body.displayString).not.toContain("namespace");
		}
		const hover = await server.ask("quickinfo", binding);
		expect(hover.body.displayString).toContain("const save");
		expect(hover.body.displayString).not.toContain("namespace");
		const details = await server.ask("completionEntryDetails", {
			file,
			line: 6,
			offset: 21,
			entryNames: ["save"],
		});
		const shown = details.body[0].displayParts
			.map((part: { text: string }) => part.text)
			.join("");
		expect(shown).toContain("const save");
		expect(shown).not.toContain("namespace");
		const response = await server.ask("getEditsForRefactor", {
			file,
			startLine: 3,
			startOffset: 17,
			endLine: 3,
			endOffset: 17,
			refactor: "Move to a new file",
			action: "Move to a new file",
		});
		expect(response.success).toBe(true);
		const moved = response.body.edits
			.flatMap((edit: { textChanges: { newText: string }[] }) =>
				edit.textChanges.map((change) => change.newText),
			)
			.join("");
		// Still the default import; the module has no named export.
		expect(moved).toContain('import save from "@salesforce/apex/Ctl.save";');
		// A string that only mentions the folder is the user's own.
		expect(moved).toContain('"see .tatzeroko-virtual/apex/Ctl.save"');
		const named = write(
			"w/app/lwc/named/named.js",
			'import { save } from "@salesforce/apex/Ctl.save";\nsave();\n',
		);
		server.send("open", { file: named });
		expect(await errors(named)).toEqual([2614]);
	}, 30000);

	it("replaces Salesforce's label stubs with labels that lead to their XML", async () => {
		const w = at("w").replace(/\\/g, "/");
		const labels =
			"<CustomLabels>\n  <labels>\n    <fullName>Hi</fullName>\n    <value>Hello there</value>\n  </labels>\n</CustomLabels>\n";
		const labelFile = write("w/labels/CustomLabels.labels-meta.xml", labels);
		// What Salesforce's LWC extension writes: ambient, typed, but leading nowhere.
		write(
			"w/.sfdx/typings/lwc/customlabels.d.ts",
			'declare module "@salesforce/label/c.Hi" { var Hi: string; export default Hi; }\ndeclare module "@salesforce/label/c.Gone" { var Gone: string; export default Gone; }',
		);
		const ws = createWorkspace();
		ws.setModel(
			new WorkspaceModel([
				parseProject(
					`${w}/sfdx-project.json`,
					'{"packageDirectories":[{"path":"."}]}',
				),
			]),
		);
		ws.update(labelFile.replace(/\\/g, "/"), labels);
		const typings = generateTypings(
			{
				model: ws.model,
				apex: ws.apex,
				sobjects: ws.sobjects,
				lwc: ws.lwc,
				named: ws.named,
			},
			ws.model.projects[0],
		);
		const file = write(
			"w/app/lwc/main/main.js",
			'import HI from "@salesforce/label/c.Hi";\nconst n = HI.length;\nconst x = HI.gone;\n',
		);
		server.send("open", { file });
		await server.ask("configurePlugin", {
			pluginName: "@tatzeroko/typescript-plugin",
			configuration: { projects: [typings] },
		});
		// `string`, not `any`: a property strings lack is an error.
		expect(await errors(file)).toEqual([2339]);
		const quick = await server.ask("quickinfo", { file, line: 1, offset: 9 });
		expect(quick.body.documentation).toContain("Hello there");
		const go = (await server.ask("definition", { file, line: 1, offset: 9 }))
			.body as Array<{ file: string; start: { line: number; offset: number } }>;
		expect(
			go.map(
				(d) => `${path.basename(d.file)}:${d.start.line}:${d.start.offset}`,
			),
		).toEqual(["CustomLabels.labels-meta.xml:3:15"]);
	}, 30000);

	it("types imported fields and leads to their metadata", async () => {
		const w = at("w").replace(/\\/g, "/");
		const field =
			"<CustomField>\n  <fullName>Total__c</fullName>\n  <type>Currency</type>\n</CustomField>\n";
		const fieldFile = write(
			"w/objects/Order__c/fields/Total__c.field-meta.xml",
			field,
		);
		// A pattern declaration, as stubs may have: resolution comes first.
		write(
			"w/.sfdx/typings/lwc/schema.d.ts",
			'declare module "@salesforce/schema/*" { const any: any; export default any; }',
		);
		const objectFile = write(
			"w/objects/Order__c/Order__c.object-meta.xml",
			"<CustomObject/>\n",
		);
		const source =
			'import TOTAL from "@salesforce/schema/Order__c.Total__c";\nTOTAL.fieldApiName.length;\nTOTAL.gone;\nimport ORDER from "@salesforce/schema/Order__c";\nORDER.objectApiName.length;\n';
		const file = write("w/app/lwc/main/main.js", source);
		const ws = createWorkspace();
		ws.setModel(
			new WorkspaceModel([
				parseProject(
					`${w}/sfdx-project.json`,
					'{"packageDirectories":[{"path":"."}]}',
				),
			]),
		);
		ws.update(fieldFile.replace(/\\/g, "/"), field);
		ws.update(objectFile.replace(/\\/g, "/"), "<CustomObject/>\n");
		ws.update(file.replace(/\\/g, "/"), source);
		const typings = generateTypings(
			{ model: ws.model, apex: ws.apex, sobjects: ws.sobjects, lwc: ws.lwc },
			ws.model.projects[0],
		);
		server.send("open", { file });
		await server.ask("configurePlugin", {
			pluginName: "@tatzeroko/typescript-plugin",
			configuration: { projects: [typings] },
		});
		expect(await errors(file)).toEqual([2339]);
		const go = (await server.ask("definition", { file, line: 1, offset: 9 }))
			.body as Array<{ file: string; start: { line: number; offset: number } }>;
		expect(
			go.map(
				(d) => `${path.basename(d.file)}:${d.start.line}:${d.start.offset}`,
			),
		).toEqual(["Total__c.field-meta.xml:2:13"]);
		// From the module name too, which TypeScript answers with the module's file.
		const fromString = (
			await server.ask("definition", { file, line: 1, offset: 30 })
		).body as Array<{ file: string; start: { line: number; offset: number } }>;
		expect(
			fromString.map(
				(d) => `${path.basename(d.file)}:${d.start.line}:${d.start.offset}`,
			),
		).toEqual(["Total__c.field-meta.xml:2:13"]);
		// An object alone leads to its own metadata file.
		for (const offset of [10, 35]) {
			const toObject = (
				await server.ask("definition", { file, line: 4, offset })
			).body as Array<{ file: string }>;
			expect(toObject.map((d) => path.basename(d.file))).toEqual([
				"Order__c.object-meta.xml",
			]);
		}
	}, 30000);

	it("completes the modules it declares in import strings", async () => {
		const w = at("w").replace(/\\/g, "/");
		const labels =
			"<CustomLabels><labels><fullName>Hello</fullName><value>Hi</value></labels><labels><fullName>Bye</fullName><value>Bye</value></labels></CustomLabels>";
		const labelFile = write("w/labels/CustomLabels.labels-meta.xml", labels);
		write(
			"w/.sfdx/typings/lwc/customlabels.d.ts",
			'declare module "@salesforce/label/c.Hello" { var Hello: string; export default Hello; }',
		);
		const ws = createWorkspace();
		ws.setModel(
			new WorkspaceModel([
				parseProject(
					`${w}/sfdx-project.json`,
					'{"packageDirectories":[{"path":"."}]}',
				),
			]),
		);
		ws.update(labelFile.replace(/\\/g, "/"), labels);
		const typings = generateTypings(
			{
				model: ws.model,
				apex: ws.apex,
				sobjects: ws.sobjects,
				lwc: ws.lwc,
				named: ws.named,
			},
			ws.model.projects[0],
		);
		const source =
			'import A from "@salesforce/label/c.";\nimport B from "./x";\nimport H from "@salesforce/label/c.Hello";\nlabel\n';
		const file = write("w/app/lwc/main/main.js", source);
		server.send("open", { file });
		await server.ask("configurePlugin", {
			pluginName: "@tatzeroko/typescript-plugin",
			configuration: { projects: [typings] },
		});
		const names = async (line: number, offset: number) =>
			(
				(await server.ask("completionInfo", { file, line, offset })).body
					?.entries ?? []
			).map((e: { name: string }) => e.name);
		const inside = source.indexOf("c.") + 3;
		expect(await names(1, inside)).toEqual(
			expect.arrayContaining([
				"@salesforce/label/c.Bye",
				"@salesforce/label/c.Hello",
			]),
		);
		// Only where the string starts like one of them.
		expect(await names(2, 17)).not.toContain("@salesforce/label/c.Bye");
		// Never an auto-import of a virtual file, which is not on disk.
		await server.ask("configure", {
			preferences: { includeCompletionsForModuleExports: true },
		});
		const sources = (
			(await server.ask("completionInfo", { file, line: 4, offset: 6 })).body
				?.entries ?? []
		).flatMap((e: { source?: string }) => (e.source ? [e.source] : []));
		expect(
			sources.filter((s: string) => s.includes(".tatzeroko-virtual")),
		).toEqual([]);
	}, 30000);

	it("writes no virtual path into a script from a refactor, paste or rename", async () => {
		const w = at("w").replace(/\\/g, "/");
		const virtual = `${w}/.tatzeroko-virtual`;
		await server.ask("configurePlugin", {
			pluginName: "@tatzeroko/typescript-plugin",
			configuration: {
				projects: [
					{
						root: w,
						modules: {
							"@salesforce/apex/Ctl.find": `${virtual}/apex/Ctl.find.d.ts`,
							"@salesforce/label/c.Hi": `${virtual}/named/label$c$$Hi.d.ts`,
						},
						files: {
							[`${virtual}/apex/Ctl.find.d.ts`]:
								'import type * as _ from "../shapes";\ndeclare const find: () => Promise<_.Row>;\ndeclare namespace find {}\nexport default find;\n',
							[`${virtual}/shapes.d.ts`]:
								"export interface Row { title: string }\n",
							[`${virtual}/named.d.ts`]:
								"export declare const label$c$$Hi: string;\n",
						},
					},
				],
			},
		});
		const script = [
			'import find from "@salesforce/apex/Ctl.find";',
			'import Hi from "@salesforce/label/c.Hi";',
			"export function f() {",
			"\treturn [find, Hi];",
			"}",
			"find().then((row) => row.title);",
			"",
		].join("\n");
		const file = write("w/app/lwc/main/main.js", script);
		const target = write("w/app/lwc/other/other.js", "export const two = 2;\n");
		server.send("open", { file });
		server.send("open", { file: target });
		await server.ask("configure", {
			preferences: { allowTextChangesInNewFiles: true },
		});
		const moved = await server.ask("getEditsForRefactor", {
			file,
			startLine: 3,
			startOffset: 1,
			endLine: 5,
			endOffset: 2,
			refactor: "Move to a new file",
			action: "Move to a new file",
		});
		const end = { line: 2, offset: 1 };
		const pasted = await server.ask("getPasteEdits", {
			file: target,
			pastedText: [script.split("\n").slice(2, 5).join("\n")],
			pasteLocations: [{ start: end, end }],
			copiedFrom: {
				file,
				spans: [{ start: { line: 3, offset: 1 }, end: { line: 5, offset: 2 } }],
			},
		});
		const renamed = await server.ask("rename", {
			file,
			line: 6,
			offset: 28,
		});
		expect(JSON.stringify([moved.body, pasted.body])).not.toContain(
			".tatzeroko-virtual",
		);
		expect(JSON.stringify(renamed.body?.locs ?? [])).not.toContain(
			".tatzeroko-virtual",
		);
		// The project's folder is renamed, its virtual folder with it.
		const relocated = await server.ask("getEditsForFileRename", {
			oldFilePath: at("w"),
			newFilePath: at("w2"),
		});
		expect(relocated.success).toBe(true);
		expect(JSON.stringify(relocated.body)).not.toContain(".tatzeroko-virtual");
	}, 30000);

	// getPasteEdits builds TypeScript's list of exports, which completion then
	// reads: a list that holds virtual files offers an import of one, and one
	// that lacks them must not be read as if it held them.
	it.each([
		"before",
		"after",
	])("keeps virtual files out of auto-imports with a paste %s completion", async (order) => {
		const w = at("w").replace(/\\/g, "/");
		const virtual = `${w}/.tatzeroko-virtual`;
		await server.ask("configurePlugin", {
			pluginName: "@tatzeroko/typescript-plugin",
			configuration: {
				projects: [
					{
						root: w,
						modules: {
							"@salesforce/apex/Greeter.greet": `${virtual}/apex/Greeter.greet.d.ts`,
							"@salesforce/label/c.Welcome": `${virtual}/named/label$c$$Welcome.d.ts`,
						},
						files: {
							[`${virtual}/apex/Greeter.greet.d.ts`]:
								"declare const greet: (name: string) => Promise<string>;\ndeclare namespace greet {}\nexport default greet;\n",
							[`${virtual}/named.d.ts`]:
								"export declare const label$c$$Welcome: string;\n",
						},
					},
				],
			},
		});
		const source = write(
			"w/app/lwc/main/main.js",
			'import greet from "@salesforce/apex/Greeter.greet";\nimport welcome from "@salesforce/label/c.Welcome";\ngreet(welcome);\n',
		);
		const target = write("w/app/lwc/other/other.js", "gree\n\n");
		server.send("open", { file: source });
		server.send("open", { file: target });
		const offered = async () => {
			const answer = await server.ask("completionInfo", {
				file: target,
				line: 1,
				offset: 5,
				includeExternalModuleExports: true,
				includeInsertTextCompletions: true,
			});
			expect(answer.success).toBe(true);
			return JSON.stringify(answer.body.entries);
		};
		const paste = async () => {
			const end = { line: 2, offset: 1 };
			const answer = await server.ask("getPasteEdits", {
				file: target,
				pastedText: ["greet(welcome)"],
				pasteLocations: [{ start: end, end }],
				copiedFrom: {
					file: source,
					spans: [
						{
							start: { line: 3, offset: 1 },
							end: { line: 3, offset: 15 },
						},
					],
				},
			});
			expect(answer.message).toBeUndefined();
			expect(JSON.stringify(answer.body)).not.toContain(".tatzeroko-virtual");
		};

		if (order === "before") {
			await paste();
			expect(await offered()).not.toContain(".tatzeroko-virtual");
		} else {
			expect(await offered()).not.toContain(".tatzeroko-virtual");
			await paste();
		}
	}, 30000);

	it("uses a configuration sent before any project exists", async () => {
		await push("string");
		expect(await errors(open())).toEqual([2322]);
	}, 30000);

	// An editor's own wrapper around this module, listed beside the package.
	it("follows configurations under every name it is loaded by", async () => {
		write(
			"probe/node_modules/tz-alias/index.js",
			`module.exports = require(${JSON.stringify(path.join(packageRoot, "dist/index.js"))});`,
		);
		server.dispose();
		server = new TsServer(at("probe"), "tz-alias,@tatzeroko/typescript-plugin");
		// An inferred project, which tsserver does not notify once it is empty.
		fs.rmSync(at("w/app/lwc/jsconfig.json"));
		const file = open();
		fs.writeFileSync(file, `// @ts-check\n${source}`);
		await push("string");
		expect(await errors(file)).toEqual([2322]);
		server.send("close", { file });
		await push("number");
		server.send("open", { file });
		expect(await errors(file)).toEqual([]);
	}, 30000);

	it("leaves files outside Salesforce projects alone", async () => {
		await push("string");
		const file = write("other/a.ts", 'import { a } from "c/btn"; a;\n');
		server.send("open", { file });
		expect(UNRESOLVED).toContain((await errors(file))[0]);
	}, 30000);
});
