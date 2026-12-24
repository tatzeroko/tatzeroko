import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ProjectTypings } from "@tatzeroko/core";
import type { ApexDocuments, SemanticWorkspace } from "@tatzeroko/native";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApexBackend, ApexBackendKind } from "../src/apex-backend";
import {
	createWorkspaceService,
	type WorkspaceService,
} from "../src/workspace";
import { loadApex } from "./apex";

/** `find` in a package others may depend on, and exposed to scripts. */
const CTL = `public with sharing class Ctl {
	/** Finds records. */
	@AuraEnabled public static String find(Integer id) { return ''; }
}`;
const CALLER = "public class Caller { void go() { Ctl.find(null); } }";
const SCRIPT =
	"import find from '@salesforce/apex/Ctl.find';\nexport { find };\n";
const CTL_FILE = "base/src/classes/Ctl.cls";
const CALLER_FILE = "user/src/classes/Caller.cls";
const SCRIPT_FILE = "base/src/lwc/btn/btn.js";

const FILES: Readonly<Record<string, string>> = {
	"base/sfdx-project.json":
		'{"packageDirectories":[{"path":"src","package":"base"}]}',
	[CTL_FILE]: CTL,
	[SCRIPT_FILE]: SCRIPT,
	"base/src/objects/Probe__c/fields/Score__c.field-meta.xml":
		"<CustomField><fullName>Score__c</fullName><type>Number</type><label>Score</label></CustomField>",
	"user/sfdx-project.json":
		'{"packageDirectories":[{"path":"src","package":"user","dependencies":[{"package":"base"}]}]}',
	[CALLER_FILE]: CALLER,
};

/**
 * The service over each build of the engine: how the engine is fed, kept in
 * step with editors and disk, stopped when it fails and disposed. What it
 * answers is tested in the native package.
 */
describe.each<ApexBackendKind>([
	"native",
	"wasm",
])("WorkspaceService with the %s Apex engine", (kind) => {
	let root: string;
	let service: WorkspaceService | undefined;
	let published: ReadonlyArray<ProjectTypings>[];
	let logged: string[];

	const at = (file: string) => `${root}/${file}`;
	const write = (file: string, text: string) => {
		fs.mkdirSync(path.dirname(at(file)), { recursive: true });
		fs.writeFileSync(at(file), text);
	};

	beforeEach(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz apex ")));
		for (const [file, text] of Object.entries(FILES)) {
			write(file, text);
		}
		published = [];
		logged = [];
	});

	afterEach(async () => {
		await service?.dispose();
		service = undefined;
		fs.rmSync(root, { recursive: true, force: true });
	});

	const start = async (apex: ApexBackend = loadApex(kind)) => {
		service = createWorkspaceService({
			roots: [root],
			onTypings: (projects) => published.push(projects),
			log: (message) => logged.push(message),
			delayMs: 0,
			apex,
		});
		await service.initialize();
		return service;
	};

	/** The build with some of a workspace's methods replaced. */
	const withWorkspace = (
		replace: (workspace: SemanticWorkspace) => Partial<SemanticWorkspace>,
	) => {
		const apex = loadApex(kind);
		return {
			...apex,
			runtime: {
				...apex.runtime,
				createSemanticWorkspace: (
					schema: Parameters<typeof apex.runtime.createSemanticWorkspace>[0],
				) => {
					const workspace = apex.runtime.createSemanticWorkspace(schema);
					return { ...workspace, ...replace(workspace) };
				},
			},
		};
	};

	/** The build with its document store's calls recorded, and some replaced. */
	const withDocuments = (
		calls: string[],
		replace: Partial<ApexDocuments> = {},
	) => {
		const apex = loadApex(kind);
		const { documents } = apex;
		const { open, change, close } = documents;
		const recorded: Partial<ApexDocuments> = {
			open: (name, version, text) => {
				calls.push(`open ${version}`);
				open(name, version, text);
			},
			change: (name, version, changes) => {
				calls.push(`change ${version}`);
				return change(name, version, changes);
			},
			close: (name) => {
				calls.push("close");
				return close(name);
			},
			...replace,
		};
		// The store itself, so that the engine still knows it as its own.
		return {
			...apex,
			documents: Object.assign(documents, recorded),
		};
	};

	const targets = (from: WorkspaceService, text = CALLER) =>
		from
			.definitions(at(CALLER_FILE), text, text.indexOf("find"))
			.map(({ file, offset }) => ({ file, offset }));
	const found = [{ file: "", offset: CTL.indexOf("find") }];
	beforeEach(() => {
		found[0].file = at(CTL_FILE);
	});
	const declaration = () => {
		const project = published
			.at(-1)
			?.find(({ modules }) => "@salesforce/apex/Ctl.find" in modules);
		return project?.files[project.modules["@salesforce/apex/Ctl.find"]] ?? "";
	};
	/** The change that gives `find` another parameter type, as offsets. */
	const typeAt = CTL.indexOf("Integer");
	const RETYPED = CTL.replace("Integer", "Boolean");
	const retype = [
		{
			range: [typeAt, typeAt + "Integer".length] as const,
			text: "Boolean",
		},
	];

	it("answers across packages and languages, and reports its build", async () => {
		const running = await start();

		expect(targets(running)).toEqual(found);
		expect(
			running.signatureHelp(
				at(CALLER_FILE),
				CALLER,
				CALLER.indexOf("(null") + 1,
			)?.signatures,
		).toMatchObject([{ label: "String find(Integer id)" }]);
		const inScript = {
			file: at(SCRIPT_FILE),
			offset: SCRIPT.indexOf("@salesforce"),
			length: "@salesforce/apex/Ctl.find".length,
		};
		for (const [file, text] of [
			[CTL_FILE, CTL],
			[CALLER_FILE, CALLER],
		]) {
			expect(
				await running.references(at(file), text, text.indexOf("find")),
			).toContainEqual(expect.objectContaining(inScript));
		}
		const query = "class Query { void run() { [SELECT Id FROM ]; } }";
		expect(
			running
				.apexCompletion(
					at("base/src/classes/Query.cls"),
					query,
					query.indexOf("FROM ") + 5,
				)
				?.items.map(({ label }) => label),
		).toContain("Probe__c");
		expect(declaration()).toContain("id?: number | null");
		expect(declaration()).toContain("Promise<string>");

		const { apexEngine } = running.status();
		expect(apexEngine?.backend).toMatch(new RegExp(`^${kind} \\(`));
		expect(apexEngine).toMatchObject({ requested: kind, openDocuments: 0 });
		expect(apexEngine).not.toHaveProperty("failure");
		expect(apexEngine).not.toHaveProperty("fallbacks");
		expect(logged).toEqual([]);
	});

	it("lists and navigates to a use whose only candidate is unfinished", async () => {
		// The engine reports the use as incomplete; an editor still finds it.
		const only = "public class Only { public static void solo(Integer count, }";
		const use = "public class Use { void go() { Only.solo(1); } }";
		write("base/src/classes/Only.cls", only);
		write("base/src/classes/Use.cls", use);
		const running = await start();

		const call = {
			file: at("base/src/classes/Use.cls"),
			offset: use.indexOf("solo"),
		};
		expect(
			await running.references(
				at("base/src/classes/Only.cls"),
				only,
				only.indexOf("solo"),
			),
		).toContainEqual(expect.objectContaining(call));
		expect(
			running
				.definitions(call.file, use, call.offset)
				.map(({ file, offset }) => ({ file, offset })),
		).toEqual([
			{ file: at("base/src/classes/Only.cls"), offset: only.indexOf("solo") },
		]);
	});

	it("reads the files of a scan in batches", async () => {
		const batches: number[] = [];
		await start(
			withWorkspace((workspace) => ({
				indexFiles: (files) => {
					batches.push(files.length);
					workspace.indexFiles(files);
				},
			})),
		);
		expect(batches).toEqual([2]);
	});

	it("follows unsaved edits through the store, whose changes it applies", async () => {
		const calls: string[] = [];
		const running = await start(withDocuments(calls));

		running.documentChanged(at(CTL_FILE), CTL, { version: 1 });
		running.documentChanged(at(CTL_FILE), RETYPED, {
			version: 2,
			changes: retype,
		});
		await running.idle();
		expect(calls).toEqual(["open 1", "change 2"]);
		expect(declaration()).toContain("id?: boolean | null");
		expect(targets(running)).toEqual(found);
		expect(running.status().apexEngine?.openDocuments).toBe(1);

		running.documentClosed(at(CTL_FILE));
		await running.idle();
		expect(calls.slice(2)).toEqual(["close"]);
		expect(declaration()).toContain("id?: number | null");
		expect(running.status().apexEngine?.openDocuments).toBe(0);
	});

	it("generates declarations again only when an edit changes them", async () => {
		const running = await start();
		running.documentChanged(at(CTL_FILE), CTL, { version: 1 });
		await running.idle();
		const before = published.length;

		const body = CTL.indexOf("''") + 1;
		const edited = `${CTL.slice(0, body)}more${CTL.slice(body)}`;
		running.documentChanged(at(CTL_FILE), edited, {
			version: 2,
			changes: [{ range: [body, body], text: "more" }],
		});
		await running.idle();
		expect(published).toHaveLength(before);

		running.documentChanged(at(CTL_FILE), RETYPED, { version: 3 });
		await running.idle();
		expect(published).toHaveLength(before + 1);
		expect(declaration()).toContain("id?: boolean | null");
	});

	it("opens a document again with its whole text when the store refuses a change", async () => {
		const calls: string[] = [];
		const running = await start(withDocuments(calls));

		running.documentChanged(at(CTL_FILE), CTL, { version: 5 });
		running.documentChanged(at(CTL_FILE), RETYPED, {
			version: 3,
			changes: retype,
		});
		await running.idle();

		expect(calls).toEqual(["open 5", "change 3", "open 3"]);
		expect(logged).toHaveLength(1);
		expect(logged[0]).toMatch(
			/^\[tatzeroko\] reopening .*Ctl\.cls in the Apex document store: .*version/,
		);
		expect(running.status().apexEngine).not.toHaveProperty("failure");
		expect(declaration()).toContain("id?: boolean | null");
	});

	it("closes a document that is not its own in the store", async () => {
		const calls: string[] = [];
		const running = await start(withDocuments(calls));
		const outside = path.join(os.tmpdir(), "elsewhere", "Ctl.cls");
		running.documentChanged(outside, CTL, { version: 1 });
		await running.idle();
		expect(calls).toEqual(["close"]);
	});

	it("answers a request whose path is spelled as an editor on Windows does", async () => {
		const running = await start();
		const asEditorPath = at(CALLER_FILE).replaceAll("/", "\\");
		running.documentChanged(at(CALLER_FILE), CALLER, { version: 1 });
		expect(
			running.definitions(asEditorPath, CALLER, CALLER.indexOf("find")),
		).toHaveLength(1);
		expect(
			running.signatureHelp(asEditorPath, CALLER, CALLER.indexOf("(null") + 1)
				?.signatures,
		).toHaveLength(1);
	});

	it("answers nothing for a malformed edit, and follows the repair", async () => {
		const running = await start();
		const malformed = "class Caller { String go() { return missing.make( ;";
		running.documentChanged(at(CALLER_FILE), malformed, { version: 2 });
		expect(
			running.definitions(
				at(CALLER_FILE),
				malformed,
				malformed.indexOf("missing"),
			),
		).toEqual([]);

		write("user/src/classes/Added.cls", "class Added { void make() {} }");
		running.filesChanged([at("user/src/classes/Added.cls")]);
		await running.idle();
		const repaired =
			"class Caller { void go() { Added value; value.make(); } }";
		running.documentChanged(at(CALLER_FILE), repaired, { version: 3 });
		expect(
			running.definitions(at(CALLER_FILE), repaired, repaired.indexOf("Added")),
		).toEqual([
			{ file: at("user/src/classes/Added.cls"), offset: 6, length: 5 },
		]);
	});

	it("forgets a removed folder's classes, and knows an added one's", async () => {
		service = createWorkspaceService({
			roots: [at("user"), at("base")],
			onTypings: () => {},
			apex: loadApex(kind),
		});
		await service.initialize();
		expect(targets(service)).toEqual(found);
		service.workspaceFoldersChanged([], [at("base")]);
		await service.idle();
		expect(targets(service)).toEqual([]);
		service.workspaceFoldersChanged([at("base")], []);
		await service.idle();
		expect(targets(service)).toEqual(found);
	});

	it("stops answering Apex when the engine fails on an open document, and says so", async () => {
		const running = await start(
			withWorkspace(() => ({
				updateFileFromDocument: () => {
					throw new Error("injected update failure");
				},
			})),
		);
		expect(targets(running)).toEqual(found);

		running.documentChanged(at(CALLER_FILE), CALLER, { version: 1 });
		await running.idle();
		expect(targets(running)).toEqual([]);
		expect(running.status().apexEngine).toMatchObject({
			requested: kind,
			failure: "injected update failure",
		});
		expect(logged).toHaveLength(1);
		expect(logged[0]).toMatch(
			/Apex engine failed; Apex is not answered: injected update failure$/,
		);

		// What needs no Apex is still answered, and a scan starts a new engine.
		expect(running.status().files.lwc).toBe(1);
		running.filesChanged([at("base/sfdx-project.json")]);
		await running.idle();
		expect(targets(running)).toEqual(found);
		expect(running.status().apexEngine).not.toHaveProperty("failure");
	});

	it("starts a new engine when one fails on a file changed on disk", async () => {
		let failures = 0;
		let isFailing = false;
		const running = await start(
			withWorkspace((workspace) => ({
				indexFiles: (files) => {
					if (isFailing) {
						isFailing = false;
						failures++;
						throw new Error("injected indexing failure");
					}
					workspace.indexFiles(files);
				},
			})),
		);
		const moved = `\n${CTL}`;
		write(CTL_FILE, moved);
		isFailing = true;
		running.filesChanged([at(CTL_FILE)]);
		await running.idle();

		expect(failures).toBe(1);
		expect(logged).toHaveLength(1);
		expect(logged[0]).toContain("injected indexing failure");
		expect(targets(running)).toEqual([
			{ file: at(CTL_FILE), offset: moved.indexOf("find") },
		]);
	});

	it("does not try again when the engine fails on every scan", async () => {
		let failures = 0;
		const running = await start(
			withWorkspace(() => ({
				indexFiles: () => {
					failures++;
					throw new Error("injected indexing failure");
				},
			})),
		);
		running.filesChanged([at(CTL_FILE)]);
		await running.idle();
		expect(failures).toBe(1);
		expect(targets(running)).toEqual([]);
		expect(running.status().apexEngine?.failure).toBe(
			"injected indexing failure",
		);
	});

	it("reports an engine that did not start, and answers what needs no Apex", async () => {
		const fallbacks = [
			{ backend: "native", reason: "missing: no build for linux-arm" },
		] as const;
		const failure = "cannot load: missing: no build for linux-arm";
		const running = await start({
			name: "wasm",
			requested: "native",
			fallbacks,
			failure,
		});
		expect(running.status().apexEngine).toEqual({
			backend: "wasm",
			requested: "native",
			fallbacks,
			failure,
		});
		expect(targets(running)).toEqual([]);
		expect(declaration()).toBe("");
		expect(published.at(-1)?.[0]?.modules["c/btn"]).toMatch(/btn\.js$/);
	});

	it("disposes the engine once with the service, and reads nothing after", async () => {
		const events: string[] = [];
		const apex = loadApex(kind);
		const stopping = createWorkspaceService({
			roots: [root],
			onTypings: () => {},
			// Disposed as the first scan starts: the scan still runs to its end.
			onState: ({ indexing }) => {
				if (indexing) {
					void stopping.dispose();
				}
			},
			apex: {
				...apex,
				runtime: {
					...apex.runtime,
					createSemanticWorkspace: (schema) => {
						const workspace = apex.runtime.createSemanticWorkspace(schema);
						return {
							...workspace,
							indexFiles: () => events.push("index"),
						};
					},
				},
				dispose: () => {
					events.push("dispose");
					apex.dispose();
				},
			},
		});
		await stopping.initialize();
		await stopping.dispose();
		await stopping.dispose();
		expect(events).toEqual(["dispose"]);
	});
});
