import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeMessage, openChannelFolder } from "../src/channel/protocol";
import { TsServer } from "./tsserver-process";

const packageRoot = path.resolve(__dirname, "..");

/**
 * The built plugin's standalone entry in tsserver, given declarations over the
 * channel. An editor without VS Code's virtual documents opens only files on
 * disk, so no answer may lead to, or edit, a virtual one.
 */
describe.skipIf(process.platform === "win32")("standalone plugin", () => {
	let root: string;
	let directory: string;
	let server: TsServer;
	let channel: net.Server;
	const clients: net.Socket[] = [];
	let file: string;
	/** A script and a TypeScript file that use declarations in ways that move. */
	let uses: string[];
	/** The same, in a project whose `baseUrl` shortens paths. */
	let based: string;
	/** Documentation links and destructured properties. */
	let linked: string;

	const usesScript = [
		'import find from "@salesforce/apex/Ctl.find";',
		'import old from "@salesforce/apex/Ctl.old";',
		'import Hi from "@salesforce/label/c.Hi";',
		"function show(row) {",
		"\treturn row.title;",
		"}",
		"export function load() {",
		'\treturn find({ name: "x" }).then((row) => show(row));',
		"}",
		"export function greet() {",
		"\told();",
		"\treturn Hi;",
		"}",
		"",
	].join("\n");

	const source = [
		'import find from "@salesforce/apex/Ctl.find";',
		'import Hi from "@salesforce/label/c.Hi";',
		"export function probe() {",
		'\tfind({ name: "x" }).then((row) => {',
		"\t\trow.title;",
		"\t\trow.missing;",
		"\t});",
		'\tfind({ name: 1, extra: "" });',
		"\treturn [find, Hi];",
		"}",
		"",
	].join("\n");

	/** Line and offset of a place in the script, as tsserver counts them. */
	const at = (needle: string, into = 1) => {
		const before = source.slice(0, source.indexOf(needle) + into).split("\n");
		return {
			file,
			line: before.length,
			offset: (before.at(-1)?.length ?? 0) + 1,
		};
	};

	beforeAll(async () => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz sa ")));
		directory = fs.mkdtempSync("/tmp/tz-sa-");
		const write = (name: string, text: string) => {
			const target = path.join(root, name);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.writeFileSync(target, text);
			return target;
		};
		const session = "test:standalone";
		write(
			"probe/node_modules/tz-standalone/index.js",
			`module.exports = require(${JSON.stringify(path.join(packageRoot, "dist/standalone.js"))})(${JSON.stringify({ session, directory })});`,
		);
		write(
			"w/based/tsconfig.json",
			'{"compilerOptions":{"allowJs":true,"baseUrl":"..","types":[]},"include":["**/*"]}',
		);
		based = write("w/based/based.js", usesScript);
		linked = write(
			"w/lwc/linked/linked.js",
			[
				'import find from "@salesforce/apex/Ctl.find";',
				'import Hi from "@salesforce/label/c.Hi";',
				"/** Uses {@link find} and {@link Hi}. */",
				"export function probe(row) {",
				"\tconst { title } = row;",
				"\treturn [find, Hi, title, row];",
				"}",
				'find({ name: "x" }).then((found) => {',
				"\tconst { title } = found;",
				"\treturn title;",
				"});",
				"",
			].join("\n"),
		);
		write(
			"w/lwc/jsconfig.json",
			'{"compilerOptions":{"checkJs":true,"target":"es2022","module":"esnext","types":[]},"include":["**/*"]}',
		);
		file = write("w/lwc/main/main.js", source);
		uses = [
			write("w/lwc/uses/uses.js", usesScript),
			write("w/lwc/typed/typed.ts", usesScript),
		];

		const w = path.join(root, "w").replace(/\\/g, "/");
		const virtual = `${w}/.tatzeroko-virtual`;
		const typings = {
			root: w,
			modules: {
				"@salesforce/apex/Ctl.find": `${virtual}/apex/Ctl.find.d.ts`,
				"@salesforce/apex/Ctl.old": `${virtual}/apex/Ctl.old.d.ts`,
				"@salesforce/label/c.Hi": `${virtual}/named/label$c$$Hi.d.ts`,
			},
			files: {
				[`${virtual}/apex/Ctl.find.d.ts`]:
					'import type * as _ from "../shapes";\ndeclare const find: (params: { name: string }) => Promise<_.Row>;\ndeclare namespace find {}\nexport default find;\n',
				[`${virtual}/apex/Ctl.old.d.ts`]:
					"/** @deprecated */\ndeclare const old: () => Promise<void>;\ndeclare namespace old {}\nexport default old;\n",
				[`${virtual}/shapes.d.ts`]: "export interface Row { title: string }\n",
				[`${virtual}/named.d.ts`]:
					"export declare const label$c$$Hi: string;\n",
			},
		};
		const folder = openChannelFolder({ session, directory });
		channel = net.createServer((client) => {
			clients.push(client);
			client.on("error", () => {});
			client.write(encodeMessage([typings]));
		});
		await new Promise<void>((resolve) =>
			channel.listen(folder?.socketOf(process.pid), resolve),
		);

		server = new TsServer(path.join(root, "probe"), "tz-standalone");
		server.send("open", { file });
		await server.ask("configure", {
			preferences: { allowTextChangesInNewFiles: true },
		});
		// The subscription connects after the first project is created.
		const end = Date.now() + 10_000;
		for (;;) {
			const { body } = await server.ask("quickinfo", at("find({"));
			if (body?.displayString.includes("Promise")) {
				break;
			}
			if (Date.now() > end) {
				throw new Error("no typings");
			}
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}, 30_000);

	afterAll(() => {
		server.dispose();
		for (const client of clients) {
			client.destroy();
		}
		channel.close();
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(directory, { recursive: true, force: true });
	});

	it("subscribes once for all of a tsserver's projects", async () => {
		const second = path.join(root, "w/other/main.js");
		fs.mkdirSync(path.dirname(second), { recursive: true });
		fs.writeFileSync(path.join(root, "w/other/jsconfig.json"), "{}");
		fs.writeFileSync(second, "export const two = 2;\n");
		server.send("open", { file: second });
		const { body } = await server.ask("projectInfo", {
			file: second,
			needFileNameList: false,
		});
		expect(body.configFileName).toContain("other/jsconfig.json");
		// Long enough for another subscriber to have found the server.
		await new Promise((resolve) => setTimeout(resolve, 1500));
		expect(clients).toHaveLength(1);
	});

	it("writes no path to a virtual file into a script", async () => {
		const written: unknown[] = [];
		let moved = "";
		for (const target of uses) {
			server.send("open", { file: target });
			// Every function by itself, and the returned expressions.
			const selections = [
				[4, 1, 6, 2],
				[7, 1, 9, 2],
				[10, 1, 13, 2],
				[8, 2, 8, 100],
				[7, 17, 7, 17],
				[4, 15, 4, 18],
			];
			for (const [line, offset, endLine, endOffset] of selections) {
				const range = {
					file: target,
					startLine: line,
					startOffset: offset,
					endLine,
					endOffset,
				};
				const { body } = await server.ask("getApplicableRefactors", range);
				for (const refactor of body ?? []) {
					for (const action of refactor.actions) {
						const edits = await server.ask("getEditsForRefactor", {
							...range,
							refactor: refactor.name,
							action: action.name,
						});
						written.push(edits.body?.edits);
						if (action.name === "Move to a new file" && line === 7) {
							moved += JSON.stringify(edits.body?.edits);
						}
					}
				}
			}
			for (const command of [
				"semanticDiagnosticsSync",
				"suggestionDiagnosticsSync",
			]) {
				const { body } = await server.ask(command, { file: target });
				for (const diagnostic of body) {
					const fixes = await server.ask("getCodeFixes", {
						file: target,
						startLine: diagnostic.start.line,
						startOffset: diagnostic.start.offset,
						endLine: diagnostic.end.line,
						endOffset: diagnostic.end.offset,
						errorCodes: [diagnostic.code],
					});
					written.push(fixes.body);
					for (const { fixId } of fixes.body ?? []) {
						if (fixId) {
							const all = await server.ask("getCombinedCodeFix", {
								scope: { type: "file", args: { file: target } },
								fixId,
							});
							written.push(all.body?.changes);
						}
					}
				}
			}
			const pasted = await server.ask("getPasteEdits", {
				file: target,
				pastedText: [usesScript.split("\n").slice(9, 13).join("\n")],
				pasteLocations: [
					{ start: { line: 14, offset: 1 }, end: { line: 14, offset: 1 } },
				],
				copiedFrom: {
					file: uses[0],
					spans: [
						{ start: { line: 10, offset: 1 }, end: { line: 13, offset: 2 } },
					],
				},
			});
			written.push(pasted.body?.edits);
		}
		expect(virtualIn(written)).toEqual([]);
		// What can be written by its module name is still offered.
		expect(moved).toContain('from \\"@salesforce/apex/Ctl.find\\"');
	}, 30_000);

	it("names no virtual file in hints, notes, hierarchies or symbols", async () => {
		server.send("open", { file: uses[1] });
		await server.ask("configure", {
			preferences: {
				includeInlayVariableTypeHints: true,
				includeInlayFunctionParameterTypeHints: true,
				includeInlayFunctionLikeReturnTypeHints: true,
				interactiveInlayHints: true,
			},
		});
		const answers: unknown[] = [];
		const hints = await server.ask("provideInlayHints", {
			file: uses[1],
			start: 0,
			length: usesScript.length,
		});
		expect(hints.body.length).toBeGreaterThan(0);
		answers.push(hints.body);
		const notes = await server.ask("suggestionDiagnosticsSync", {
			file: uses[1],
		});
		expect(JSON.stringify(notes.body)).toContain("deprecated");
		answers.push(notes.body);
		for (const [line, offset] of [
			[1, 20],
			[1, 8],
			[8, 10],
			[7, 17],
		]) {
			const place = { file: uses[1], line, offset };
			for (const command of [
				"prepareCallHierarchy",
				"provideCallHierarchyIncomingCalls",
				"provideCallHierarchyOutgoingCalls",
			]) {
				answers.push((await server.ask(command, place)).body);
			}
		}
		for (const searchValue of ["find", "old", "Row", "Hi"]) {
			answers.push((await server.ask("navto", { searchValue })).body);
		}
		answers.push((await server.ask("fileReferences", { file: uses[1] })).body);
		expect(virtualIn(answers)).toEqual([]);
	});

	it("writes no virtual path where a baseUrl shortens it", async () => {
		server.send("open", { file: based });
		const range = {
			file: based,
			startLine: 7,
			startOffset: 1,
			endLine: 9,
			endOffset: 2,
		};
		const moved = await server.ask("getEditsForRefactor", {
			...range,
			refactor: "Move to a new file",
			action: "Move to a new file",
		});
		const written = JSON.stringify(moved.body?.edits);
		expect(written).not.toContain(".tatzeroko-virtual");
		expect(written).toContain('from \\"@salesforce/apex/Ctl.find\\"');
	});

	it("links no documentation to a virtual file", async () => {
		server.send("open", { file: linked });
		await server.ask("configure", {
			preferences: { displayPartsForJSDoc: true },
		});
		const answers = [
			await server.ask("quickinfo", {
				file: linked,
				line: 4,
				offset: 17,
			}),
			await server.ask("completionEntryDetails", {
				file: linked,
				line: 6,
				offset: 2,
				entryNames: ["probe"],
			}),
		];
		const shown = JSON.stringify(answers.map(({ body }) => body));
		expect(shown).toContain("Uses ");
		// A link without a place to go: editors show its own text, if it has
		// one, instead of the name.
		expect(shown).toContain('"kind":"linkText"');
		expect(
			virtualIn(
				answers.map(
					({ body }) => body?.documentation ?? body?.[0]?.documentation,
				),
			),
		).toEqual([]);
	});

	it("renames a destructured name in the script alone", async () => {
		server.send("open", { file: linked });
		await server.ask("configure", {
			preferences: { providePrefixAndSuffixTextForRename: true },
		});
		const { body } = await server.ask("rename", {
			file: linked,
			line: 9,
			offset: 10,
			findInStrings: false,
			findInComments: false,
		});
		expect(body.info.canRename).toBe(true);
		expect(virtualIn(body.locs)).toEqual([]);
		expect(JSON.stringify(body.locs)).toContain("title: ");
	});

	/** Every file an answer names that is not on disk. */
	const virtualIn = (body: unknown) =>
		JSON.stringify(body ?? null).match(/[^"]*\.tatzeroko-virtual[^"]*/g) ?? [];

	const places = () => [
		at("find from"),
		at("find({"),
		at("Hi from"),
		at("name:"),
		at("title"),
		at("row)"),
		at("row.title"),
		at("find, Hi"),
		at("probe"),
	];

	// Definitions are not here: tsserver maps them through a declaration's
	// source map, which these hand-written declarations lack. The language
	// server's typings-channel tests follow generated ones to disk.
	it.each([
		"references",
		"implementation",
		"documentHighlights",
	])("answers %s with files on disk only", async (command) => {
		for (const place of places()) {
			const { body } = await server.ask(command, {
				...place,
				filesToSearch: [file],
			});
			expect(virtualIn(body), `${command} ${place.line}`).toEqual([]);
		}
	});

	it("refuses a rename that would edit a declaration, and allows the script's own", async () => {
		const parameter = await server.ask("rename", {
			...at("name:"),
			findInStrings: false,
			findInComments: false,
		});
		expect(parameter.body.info.canRename).toBe(false);
		expect(virtualIn(parameter.body)).toEqual([]);
		const local = await server.ask("rename", {
			...at("find from"),
			findInStrings: false,
			findInComments: false,
		});
		expect(local.body.info.canRename).toBe(true);
		expect(local.body.locs.length).toBeGreaterThan(0);
		expect(virtualIn(local.body.locs)).toEqual([]);
	});

	it("offers no quick fix or note that leads into a declaration", async () => {
		const { body } = await server.ask("semanticDiagnosticsSync", {
			file,
			includeLinePosition: false,
		});
		// The wrong call and the missing property are still reported.
		expect(body.length).toBeGreaterThan(1);
		expect(virtualIn(body)).toEqual([]);
		for (const diagnostic of body) {
			const fixes = await server.ask("getCodeFixes", {
				file,
				startLine: diagnostic.start.line,
				startOffset: diagnostic.start.offset,
				endLine: diagnostic.end.line,
				endOffset: diagnostic.end.offset,
				errorCodes: [diagnostic.code],
			});
			expect(virtualIn(fixes.body)).toEqual([]);
		}
		expect(fs.existsSync(path.join(root, "w/.tatzeroko-virtual"))).toBe(false);
	});
});
