import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { normalizePath, type ProjectTypings } from "@tatzeroko/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createWorkspaceService,
	type WorkspaceService,
} from "../src/workspace";
import { loadApex } from "./apex";

const CLASS = `public with sharing class Ctl implements Schedulable {
	/**
	 * Finds contacts.
	 * @param query - The search term.
	 */
	@auraenabled(cacheable=true)
	public static List<Contact> search(string query) { return null; }
}`;

describe("WorkspaceService", () => {
	let root: string;
	let published: ReadonlyArray<ProjectTypings>[];
	let service: WorkspaceService;

	const at = (file: string) => path.join(root, file);
	const write = (file: string, text: string) => {
		fs.mkdirSync(path.dirname(at(file)), { recursive: true });
		fs.writeFileSync(at(file), text);
	};
	const listing = () =>
		fs.readdirSync(root, { recursive: true }).map(String).sort();
	const project = (suffix = "") =>
		published.at(-1)?.find(({ root: r }) => r.endsWith(`/${suffix || "tz"}`));
	const declaration = (module: string, from = project()) =>
		from?.files[from.modules[module]] ?? "";
	const changed = async (...files: string[]) => {
		service.filesChanged(files.map(at));
		await service.idle();
	};

	beforeEach(async () => {
		// The space matters: URIs used to be handled without decoding.
		const base = fs.mkdtempSync(path.join(os.tmpdir(), "tz ls "));
		root = path.join(fs.realpathSync(base), "tz");
		published = [];
		write("sfdx-project.json", '{"packageDirectories":[{"path":"app"}]}');
		write("app/classes/Ctl.cls", CLASS);
		write("app/lwc/btn/btn.js", "export const a = 1;");
		service = createWorkspaceService({
			apex: loadApex(),
			roots: [root],
			onTypings: (projects) => published.push(projects),
		});
		await service.initialize();
	});

	afterEach(async () => {
		await service.dispose();
		fs.rmSync(path.dirname(root), { recursive: true, force: true });
	});

	it("publishes documented, typed declarations", () => {
		const text = declaration("@salesforce/apex/Ctl.search");
		expect(text).toContain("search: { (params: { query?: string | null })");
		// Contact is a standard object even without project metadata.
		expect(text).toContain("Promise<_.SObjectRecord[]>");
		expect(text).toContain("@param params.query - The search term.");
		expect(project()?.modules["c/btn"]).toMatch(/lwc\/btn\/btn\.js$/);
	});

	it("describes label and schema imports for TypeScript 7's hover", async () => {
		write(
			"app/labels/CustomLabels.labels-meta.xml",
			"<CustomLabels><labels><fullName>Hi</fullName><value>Hello */ there</value></labels></CustomLabels>",
		);
		const script =
			'import greeting from "@salesforce/label/c.Hi";\nconst x = greeting;\n';
		write("app/lwc/btn/btn.js", script);
		await changed(
			"app/labels/CustomLabels.labels-meta.xml",
			"app/lwc/btn/btn.js",
		);
		const answer = service.signature(
			at("app/lwc/btn/btn.js"),
			script,
			script.lastIndexOf("greeting"),
		);
		expect(answer).toEqual({
			signature: "const greeting: string",
			documentation: "Hello */ there",
		});
		expect(
			service.signature(at("app/lwc/btn/btn.js"), script, script.length - 1),
		).toBeUndefined();
	});

	it("keeps a label's text that spans lines in the hover", async () => {
		write(
			"app/labels/CustomLabels.labels-meta.xml",
			"<CustomLabels><labels><fullName>Hi</fullName><value>Hello\r\nworld</value></labels></CustomLabels>",
		);
		const script =
			'import greeting from "@salesforce/label/c.Hi";\nconst x = greeting;\n';
		write("app/lwc/btn/btn.js", script);
		await changed(
			"app/labels/CustomLabels.labels-meta.xml",
			"app/lwc/btn/btn.js",
		);
		expect(
			service.signature(
				at("app/lwc/btn/btn.js"),
				script,
				script.indexOf("greeting"),
			),
		).toEqual({
			signature: "const greeting: string",
			documentation: "Hello\r\nworld",
		});
	});

	it("describes an Apex import by the signature of the method it names", async () => {
		const script =
			'import search from "@salesforce/apex/Ctl.search";\nconst x = search({ query: "" });\n';
		write("app/lwc/btn/btn.js", script);
		await changed("app/lwc/btn/btn.js");
		expect(
			service.signature(
				at("app/lwc/btn/btn.js"),
				script,
				script.indexOf("search"),
			),
		).toEqual({
			signature:
				"search(params: { query?: string | null }): Promise<SObjectRecord[]>",
		});
	});

	it("resolves Apex imports in nested LWC modules and follows file changes", async () => {
		const file = "app/lwc/btn/utils/format.js";
		const script = 'import search from "@salesforce/apex/Ctl.search";\n';
		write(file, script);
		await changed(file);

		expect(
			service.definitions(at(file), script, script.indexOf("Ctl.search")),
		).toEqual([expect.objectContaining({ file: at("app/classes/Ctl.cls") })]);

		const changedScript = "export const format = (value) => value;\n";
		write(file, changedScript);
		await changed(file);
		expect(
			service.definitions(at(file), changedScript, changedScript.length),
		).toEqual([]);
	});

	it("finds references to Apex imports at the component root and in nested modules", async () => {
		const apexFile = "app/classes/IssueCtl.cls";
		const apexText =
			"public class IssueCtl { @AuraEnabled public static void search() {} }";
		write(apexFile, apexText);
		const rootScript =
			'import search from "@salesforce/apex/IssueCtl.search";\n';
		const nestedScript =
			'import search from "@salesforce/apex/IssueCtl.search";\n';
		const rootFile = "app/lwc/btn/btn.js";
		const nestedFile = "app/lwc/btn/utils/search.js";
		write(rootFile, rootScript);
		write(nestedFile, nestedScript);
		await changed(apexFile, rootFile, nestedFile);
		for (const file of [rootFile, nestedFile]) {
			expect(
				service.definitions(
					at(file),
					rootScript,
					rootScript.indexOf("IssueCtl.search"),
				),
			).toEqual([expect.objectContaining({ file: at(apexFile) })]);
		}

		const references = await service.references(
			at(apexFile),
			apexText,
			apexText.lastIndexOf("search"),
		);
		const imports = references
			.filter(({ file }) => [at(rootFile), at(nestedFile)].includes(file))
			.map(({ file, offset, length }) => ({
				file,
				module: fs.readFileSync(file, "utf8").slice(offset, offset + length),
			}));

		expect(imports).toEqual([
			{ file: at(rootFile), module: "@salesforce/apex/IssueCtl.search" },
			{ file: at(nestedFile), module: "@salesforce/apex/IssueCtl.search" },
		]);
	});

	it("describes a schema field import by its type and its place in the schema", async () => {
		write(
			"app/objects/Thing__c/fields/Total__c.field-meta.xml",
			"<CustomField><fullName>Total__c</fullName><type>Currency</type></CustomField>",
		);
		const script =
			'import total from "@salesforce/schema/Thing__c.Total__c";\nconst x = total;\n';
		write("app/lwc/btn/btn.js", script);
		await changed(
			"app/objects/Thing__c/fields/Total__c.field-meta.xml",
			"app/lwc/btn/btn.js",
		);
		expect(
			service.signature(
				at("app/lwc/btn/btn.js"),
				script,
				script.indexOf("total"),
			),
		).toEqual({
			signature:
				"const total: { readonly fieldApiName: string; readonly objectApiName: string }",
			documentation: "`Thing__c.Total__c`: Currency",
		});
	});

	it("tells declared package dependencies between projects from guesses", async () => {
		write(
			"base/sfdx-project.json",
			'{"packageDirectories":[{"path":"src","package":"base","versionNumber":"1.0.0.NEXT"}]}',
		);
		write("base/src/classes/Util.cls", "public class Util {}");
		write(
			"user/sfdx-project.json",
			'{"packageDirectories":[{"path":"src","package":"user","versionNumber":"1.0.0.NEXT","dependencies":[{"package":"base"}]}]}',
		);
		write("user/src/classes/Use.cls", "public class Use { Util u; }");
		write(
			"other/sfdx-project.json",
			'{"packageDirectories":[{"path":"src","package":"other","versionNumber":"1.0.0.NEXT"}]}',
		);
		write("other/src/classes/Guess.cls", "public class Guess { Util u; }");
		const start = async (crossProjectApex: boolean) => {
			const started = createWorkspaceService({
				apex: loadApex(),
				roots: [root],
				onTypings: () => {},
				crossProjectApex,
			});
			await started.initialize();
			return started;
		};
		const again = await start(false);
		const open = await start(true);
		const util = at("base/src/classes/Util.cls");
		const defined = (service: WorkspaceService, file: string) => {
			const text = fs.readFileSync(at(file), "utf8");
			return service
				.definitions(at(file), text, text.indexOf("Util u") + 1)
				.map((span) => span.file);
		};
		const declared = (file: string) => again.declaresDependency(at(file), util);
		const results = {
			use: defined(again, "user/src/classes/Use.cls"),
			guess: defined(again, "other/src/classes/Guess.cls"),
			openGuess: defined(open, "other/src/classes/Guess.cls"),
			useDeclared: declared("user/src/classes/Use.cls"),
			guessDeclared: declared("other/src/classes/Guess.cls"),
		};
		again.dispose();
		open.dispose();
		expect(results).toEqual({
			use: [util],
			// Another project, not declared: the engine does not resolve it
			// unless crossProjectApex is on (#292).
			guess: [],
			openGuess: [util],
			useDeclared: true,
			guessDeclared: false,
		});
	});

	it("reports each dependency's pin and the workspace source standing in for it", async () => {
		write(
			"base/sfdx-project.json",
			'{"packageDirectories":[{"path":"src","package":"base","versionNumber":"1.3.0.NEXT"}]}',
		);
		write(
			"user/sfdx-project.json",
			'{"packageDirectories":[{"path":"src","package":"user","dependencies":[{"package":"base","versionNumber":"1.2.0.LATEST"},{"package":"absent@2.0.0-1"}]}],"packageAliases":{"absent@2.0.0-1":"04t000000000001AAA"}}',
		);
		const again = createWorkspaceService({
			apex: loadApex(),
			roots: [root],
			onTypings: () => {},
		});
		await again.initialize();
		const status = again.status();
		again.dispose();
		expect(
			status.manifests.find((m) => m.root.endsWith("/user"))?.dependencies,
		).toEqual([
			{
				from: "user",
				name: "base",
				pinned: "1.2.0.LATEST",
				sources: [{ root: at("base/src"), versionNumber: "1.3.0.NEXT" }],
				compatibility: "unknown",
			},
			{
				from: "user",
				name: "absent",
				pinned: "2.0.0-1",
				sources: [],
				compatibility: "unknown",
			},
		]);
	});

	it("reports counts, timings and manifest problems", async () => {
		write("other/sfdx-project.json", '{"packageAliases":{"X":"nope"}}');
		write(
			"app/labels/CustomLabels.labels-meta.xml",
			"<CustomLabels><labels><fullName>Hi</fullName></labels></CustomLabels>",
		);
		const states: boolean[] = [];
		const again = createWorkspaceService({
			apex: loadApex(),
			roots: [root],
			onTypings: () => {},
			onState: ({ indexing }) => states.push(indexing),
		});
		await again.initialize();
		const status = again.status();
		again.dispose();
		expect(states).toEqual([true, false]);
		expect(status).toMatchObject({
			indexing: false,
			projects: 2,
			files: { apex: 1, lwc: 1, metadata: 1 },
			named: { label: 1 },
		});
		expect(status.modules).toBeGreaterThanOrEqual(3);
		expect(status.lastScan?.files).toBe(3);
		expect(
			status.manifests.find((m) => m.root.endsWith("/other"))?.problems,
		).toEqual([
			"packageAliases X is not a package ID",
			"No packageDirectories",
		]);
	});

	it("never writes to the workspace", async () => {
		const before = listing();
		service.documentChanged(
			at("app/classes/Ctl.cls"),
			CLASS.replace("string query", "Integer query"),
		);
		await service.idle();
		service.documentClosed(at("app/classes/Ctl.cls"));
		await service.idle();
		expect(published.length).toBeGreaterThan(2);
		expect(listing()).toEqual(before);
	});

	it("follows unsaved edits and returns to the saved text on close", async () => {
		const file = at("app/classes/Ctl.cls");
		service.documentChanged(file, CLASS.replace("string query", "Id[] query"));
		await service.idle();
		expect(declaration("@salesforce/apex/Ctl.search")).toContain(
			"query?: string[]",
		);
		service.documentClosed(file);
		await service.idle();
		expect(declaration("@salesforce/apex/Ctl.search")).toContain(
			"query?: string | null }",
		);
	});

	describe("references while a change on disk is not indexed yet", () => {
		const SVC =
			"public class Svc { public static void foo() {} void run() { foo(); } }";
		// One method more above foo: every later offset moves (#257).
		const MOVED =
			"public class Svc { public static void bar() {} public static void foo() {} void run() { foo(); } }";
		const USE = "public class Use { void go() { Svc.foo(); } }";
		const svc = () => normalizePath(at("app/classes/Svc.cls"));

		/** Offsets of the uses of `Svc.foo` found in Svc.cls, asked from Use.cls. */
		const usesInSvc = async () => {
			const found = await service.references(
				at("app/classes/Use.cls"),
				USE,
				USE.indexOf("foo"),
			);
			return found
				.filter(({ file }) => normalizePath(file) === svc())
				.map(({ offset }) => offset);
		};
		const callIn = (text: string) => text.lastIndexOf("foo()");

		beforeEach(async () => {
			write("app/classes/Svc.cls", SVC);
			write("app/classes/Use.cls", USE);
			await changed("app/classes/Svc.cls", "app/classes/Use.cls");
			expect(await usesInSvc()).toEqual([callIn(SVC)]);
		});

		it("leaves out a file changed on disk, and answers for it once it is indexed again", async () => {
			// No watcher event: the search reads the new text first.
			write("app/classes/Svc.cls", MOVED);
			// Before, MOVED's own declaration of foo came back as a use.
			expect(await usesInSvc()).toEqual([]);

			// The search queued the file to be indexed again.
			await service.idle();
			expect(await usesInSvc()).toEqual([callIn(MOVED)]);
		});

		it("answers from an open file's unsaved text whatever the disk holds", async () => {
			service.documentChanged(at("app/classes/Svc.cls"), MOVED);
			expect(await usesInSvc()).toEqual([callIn(MOVED)]);
			write("app/classes/Svc.cls", SVC);
			expect(await usesInSvc()).toEqual([callIn(MOVED)]);
			await changed("app/classes/Svc.cls");
			expect(await usesInSvc()).toEqual([callIn(MOVED)]);
		});

		it("follows a file deleted and recreated before either is indexed", async () => {
			fs.rmSync(at("app/classes/Svc.cls"));
			expect(await usesInSvc()).toEqual([]);
			write("app/classes/Svc.cls", MOVED);
			expect(await usesInSvc()).toEqual([]);
			await service.idle();
			expect(await usesInSvc()).toEqual([callIn(MOVED)]);

			// Later edits are followed as usual.
			write("app/classes/Svc.cls", SVC);
			await changed("app/classes/Svc.cls");
			expect(await usesInSvc()).toEqual([callIn(SVC)]);
		});
	});

	it("adds and removes modules", async () => {
		const file = "app/classes/Added.cls";
		write(file, "class Added { @AuraEnabled public static void go() {} }");
		await changed(file);
		expect(declaration("@salesforce/apex/Added.go")).toContain(
			"go: { (params?: {}): Promise<void>",
		);
		fs.rmSync(at(file));
		await changed(file);
		expect(project()?.modules).not.toHaveProperty("@salesforce/apex/Added.go");
	});

	it("forgets everything below a deleted folder", async () => {
		fs.rmSync(at("app"), { recursive: true });
		await changed("app");
		expect(project()?.modules).toEqual({});
	});

	it("does not publish for irrelevant files or unchanged results", async () => {
		await changed("node_modules/x/A.cls", ".sfdx/A.cls", "README.md");
		await changed("app/classes/Ctl.cls");
		expect(published).toHaveLength(1);
	});

	describe("folders changed on disk", () => {
		const apexFiles = () => service.status().files.apex ?? 0;

		it("follows a folder moved or renamed as one event", async () => {
			const CALLER = "class Caller { void go() { Ctl.search(null); } }";
			write("app/other/Caller.cls", CALLER);
			await changed("app/other/Caller.cls");
			const definedAt = () =>
				service
					.definitions(
						at("app/other/Caller.cls"),
						CALLER,
						CALLER.indexOf("Ctl."),
					)
					.map((span) => path.relative(root, span.file));
			expect(definedAt()).toEqual(["app/classes/Ctl.cls"]);

			fs.renameSync(at("app/classes"), at("app/moved"));
			await changed("app/classes", "app/moved");
			expect(definedAt()).toEqual(["app/moved/Ctl.cls"]);
			expect(apexFiles()).toBe(2);
			expect(project()?.modules).toHaveProperty("@salesforce/apex/Ctl.search");

			fs.mkdirSync(at("app/ui"));
			fs.renameSync(at("app/lwc"), at("app/ui/lwc"));
			await changed("app/lwc", "app/ui/lwc");
			expect(project()?.modules["c/btn"]).toMatch(
				/\/app\/ui\/lwc\/btn\/btn\.js$/,
			);
		});

		it("forgets a folder's earlier place when only its arrival is reported", async () => {
			const lwcFiles = () => service.status().files.lwc ?? 0;
			fs.mkdirSync(at("app/moved/lwc"), { recursive: true });
			fs.renameSync(at("app/lwc/btn"), at("app/moved/lwc/btn"));
			await changed("app/lwc/btn", "app/moved");
			expect(project()?.modules["c/btn"]).toMatch(
				/\/app\/moved\/lwc\/btn\/btn\.js$/,
			);

			// As VS Code on Linux reported moving it back (#125): the creation at
			// the new place, but not the deletion at the old one.
			fs.renameSync(at("app/moved/lwc/btn"), at("app/lwc/btn"));
			await changed("app/lwc/btn");
			expect(project()?.modules["c/btn"]).toMatch(/\/app\/lwc\/btn\/btn\.js$/);
			expect(lwcFiles()).toBe(1);
		});

		it("keeps a namesake elsewhere that still exists, or is open", async () => {
			write("app/other/Ctl.cls", CLASS);
			await changed("app/other");
			expect(apexFiles()).toBe(2);

			write("app/third/Ctl.cls", CLASS);
			await changed("app/third");
			expect(apexFiles()).toBe(3);

			// Gone from disk, unreported, but open in the editor.
			service.documentChanged(at("app/other/Ctl.cls"), CLASS);
			fs.rmSync(at("app/other"), { recursive: true });
			write("app/fourth/Ctl.cls", CLASS);
			await changed("app/fourth");
			expect(apexFiles()).toBe(4);
		});

		it("forgets a deleted folder named like a file", async () => {
			write(
				"app/classes.bak/Old.cls",
				"class Old { @AuraEnabled public static void go() {} }",
			);
			await changed("app/classes.bak");
			expect(project()?.modules).toHaveProperty("@salesforce/apex/Old.go");

			fs.rmSync(at("app/classes.bak"), { recursive: true });
			await changed("app/classes.bak");
			expect(project()?.modules).not.toHaveProperty("@salesforce/apex/Old.go");
			expect(apexFiles()).toBe(1);
		});

		it("sees new files of a folder replaced in one batch", async () => {
			fs.rmSync(at("app/classes"), { recursive: true });
			write(
				"app/classes/Other.cls",
				"class Other { @AuraEnabled public static void go() {} }",
			);
			await changed("app/classes", "app/classes");
			expect(project()?.modules).toHaveProperty("@salesforce/apex/Other.go");
			expect(project()?.modules).not.toHaveProperty(
				"@salesforce/apex/Ctl.search",
			);
		});

		it("walks no folder a scan skips, and reads no file as a folder", async () => {
			write("node_modules/x/B.cls", "class B {}");
			write("app/.hidden/C.cls", "class C {}");
			write("notes.cls.txt", "not a folder");
			await changed("node_modules/x", "app/.hidden", "notes.cls.txt");
			expect(apexFiles()).toBe(1);
			expect(published).toHaveLength(1);
		});

		it("scans everything for a folder that brings a project", async () => {
			write("pkg/sfdx-project.json", '{"packageDirectories":[{"path":"src"}]}');
			write("pkg/src/Ctl.cls", CLASS);
			await changed("pkg");
			expect(service.status().projects).toBe(2);
			expect(project("pkg")?.modules).toHaveProperty(
				"@salesforce/apex/Ctl.search",
			);
		});

		it("keeps an open file's unsaved text in a folder moved in", async () => {
			const moved = "app/moved/Ctl.cls";
			fs.renameSync(at("app/classes"), at("app/moved"));
			service.documentChanged(
				at(moved),
				CLASS.replace("string query", "Integer size"),
			);
			await changed("app/classes", "app/moved");
			expect(declaration("@salesforce/apex/Ctl.search")).toContain(
				"size?: number",
			);
		});
	});

	describe("workspace folders added and removed", () => {
		let second: string;
		const inSecond = (file: string) => path.join(second, file);

		beforeEach(() => {
			second = `${root}-second`;
			fs.mkdirSync(path.join(second, "src/classes"), { recursive: true });
			fs.writeFileSync(
				inSecond("sfdx-project.json"),
				'{"packageDirectories":[{"path":"src"}]}',
			);
			fs.writeFileSync(
				inSecond("src/classes/Far.cls"),
				"class Far { @AuraEnabled public static void go() {} }",
			);
		});

		afterEach(() => {
			fs.rmSync(second, { recursive: true, force: true });
		});

		it("indexes a folder added after start, and forgets it when removed", async () => {
			service.workspaceFoldersChanged([second], []);
			await service.idle();
			expect(service.status().projects).toBe(2);
			expect(project("tz-second")?.modules).toHaveProperty(
				"@salesforce/apex/Far.go",
			);
			expect(project()?.modules).toHaveProperty("@salesforce/apex/Ctl.search");

			// Files of the added folder now follow changes on disk.
			fs.writeFileSync(
				inSecond("src/classes/Near.cls"),
				"class Near { @AuraEnabled public static void go() {} }",
			);
			service.filesChanged([inSecond("src/classes/Near.cls")]);
			await service.idle();
			expect(project("tz-second")?.modules).toHaveProperty(
				"@salesforce/apex/Near.go",
			);

			service.workspaceFoldersChanged([], [second]);
			await service.idle();
			expect(service.status().projects).toBe(1);
			expect(project("tz-second")).toBeUndefined();
			expect(service.status().files.apex).toBe(1);
			expect(project()?.modules).toHaveProperty("@salesforce/apex/Ctl.search");
		});

		it("scans only the added folder", async () => {
			// A file added to the first folder without an event stays unknown.
			write(
				"app/classes/Unreported.cls",
				"class Unreported { @AuraEnabled public static void go() {} }",
			);
			service.workspaceFoldersChanged([second], []);
			await service.idle();
			expect(project("tz-second")?.modules).toHaveProperty(
				"@salesforce/apex/Far.go",
			);
			expect(project()?.modules).not.toHaveProperty(
				"@salesforce/apex/Unreported.go",
			);
		});

		it("keeps what a remaining folder still holds", async () => {
			const nested = at("app");
			service.workspaceFoldersChanged([nested], []);
			await service.idle();
			service.workspaceFoldersChanged([], [nested]);
			await service.idle();
			expect(service.status().projects).toBe(1);
			expect(project()?.modules).toHaveProperty("@salesforce/apex/Ctl.search");
			expect(project()?.modules).toHaveProperty("c/btn");
		});
	});

	it("keeps same-named classes in different projects apart", async () => {
		write(
			"pkg/sfdx-project.json",
			'{"namespace":"ns","packageDirectories":[{"path":"src"}]}',
		);
		write("pkg/src/Ctl.cls", CLASS.replace("string query", "Boolean other"));
		await changed("pkg/sfdx-project.json");
		const module = "@salesforce/apex/Ctl.search";
		expect(declaration(module)).toContain("query?: string");
		expect(declaration(module, project("pkg"))).toContain("other?: boolean");
		fs.rmSync(at("pkg"), { recursive: true });
		await changed("pkg");
		expect(project("pkg")).toBeUndefined();
	});

	// Root can read a file without permission, so the failure cannot be made.
	it.skipIf(process.getuid?.() === 0)(
		"logs an unreadable file once, and not a missing one",
		async () => {
			const logs: string[] = [];
			const logged = createWorkspaceService({
				apex: loadApex(),
				roots: [root],
				onTypings: () => {},
				log: (message) => logs.push(message),
			});
			const file = at("app/classes/Ctl.cls");

			try {
				expect(
					await logged.readText(at("app/classes/Gone.cls")),
				).toBeUndefined();
				expect(await logged.readText(at("app/classes"))).toBeUndefined();
				expect(
					await logged.readText(at("app/classes/Ctl.cls/x")),
				).toBeUndefined();
				expect(logs).toEqual([]);

				fs.chmodSync(file, 0o000);
				expect(await logged.readText(file)).toBeUndefined();
				expect(await logged.readText(file)).toBeUndefined();
				expect(logs).toEqual([`[tatzeroko] cannot read ${file}: EACCES`]);

				// Readable again, then unreadable again: a new failure, logged again.
				fs.chmodSync(file, 0o644);
				expect(await logged.readText(file)).toBe(CLASS);
				fs.chmodSync(file, 0o000);
				expect(await logged.readText(file)).toBeUndefined();
				expect(logs).toHaveLength(2);
			} finally {
				fs.chmodSync(file, 0o644);
				logged.dispose();
			}
		},
	);

	it.skipIf(process.getuid?.() === 0)(
		"forgets read failures of deleted paths and on a rescan",
		async () => {
			const logs: string[] = [];
			const logged = createWorkspaceService({
				apex: loadApex(),
				roots: [root],
				onTypings: () => {},
				log: (message) => logs.push(message),
			});
			const unreadable = (file: string) => {
				write(file, CLASS);
				fs.chmodSync(at(file), 0o000);
			};
			const failsAndLogs = async (file: string) => {
				const before = logs.length;
				expect(await logged.readText(at(file))).toBeUndefined();
				return logs.length - before;
			};

			try {
				await logged.initialize();

				// A deleted file, never indexed because it could not be read.
				unreadable("app/classes/Locked.cls");
				expect(await failsAndLogs("app/classes/Locked.cls")).toBe(1);
				expect(await failsAndLogs("app/classes/Locked.cls")).toBe(0);
				fs.rmSync(at("app/classes/Locked.cls"));
				logged.filesChanged([at("app/classes/Locked.cls")]);
				await logged.idle();
				unreadable("app/classes/Locked.cls");
				expect(await failsAndLogs("app/classes/Locked.cls")).toBe(1);

				// A deleted folder that held no known file.
				unreadable("app/extra/Locked.cls");
				expect(await failsAndLogs("app/extra/Locked.cls")).toBe(1);
				fs.rmSync(at("app/extra"), { recursive: true });
				logged.filesChanged([at("app/extra")]);
				await logged.idle();
				unreadable("app/extra/Locked.cls");
				expect(await failsAndLogs("app/extra/Locked.cls")).toBe(1);

				// A rescan reads everything again, and logs each failure once.
				const before = logs.length;
				await logged.initialize();
				expect(logs.slice(before).sort()).toEqual([
					`[tatzeroko] cannot read ${at("app/classes/Locked.cls")}: EACCES`,
					`[tatzeroko] cannot read ${at("app/extra/Locked.cls")}: EACCES`,
				]);
				expect(await failsAndLogs("app/classes/Locked.cls")).toBe(0);
			} finally {
				for (const file of ["app/classes/Locked.cls", "app/extra/Locked.cls"]) {
					fs.chmodSync(at(file), 0o644);
				}
				logged.dispose();
			}
		},
	);
});

describe("WorkspaceService and editor text changed while a scan reads", () => {
	const flow = (padding: string) => `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">${padding}
    <actionCalls>
        <actionName>Foo</actionName>
        <actionType>apex</actionType>
    </actionCalls>
</Flow>
`;
	const FOO =
		"public class Foo {\n\t@InvocableMethod public static void run() {}\n}\n";
	const SAVED = flow("");
	const EDITED = flow("\n    <!-- a comment the user just typed -->");

	let base: string;
	let service: WorkspaceService | undefined;
	/** Called once, as declarations are published; the second stage follows. */
	let onDeclarations: (() => void) | undefined;

	const at = (file: string) => path.join(base, file);
	const write = (file: string, text: string) => {
		fs.mkdirSync(path.dirname(at(file)), { recursive: true });
		fs.writeFileSync(at(file), text);
	};
	const flowUses = async () => {
		const references = await service?.references(
			at("app/classes/Foo.cls"),
			FOO,
			FOO.indexOf("Foo"),
		);
		return (references ?? [])
			.filter(({ file }) => file === at("app/flows/Ship.flow-meta.xml"))
			.map(({ offset }) => offset);
	};

	beforeEach(() => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz ls ")));
		write("sfdx-project.json", '{"packageDirectories":[{"path":"app"}]}');
		write("app/classes/Foo.cls", FOO);
		write("app/flows/Ship.flow-meta.xml", SAVED);
		// Another file of the same stage, read from disk in the same batch.
		write("app/flows/Other.flow-meta.xml", SAVED);
		onDeclarations = undefined;
		service = createWorkspaceService({
			apex: loadApex(),
			roots: [base],
			onTypings: () => {
				const edit = onDeclarations;
				onDeclarations = undefined;
				// After the first stage; the second reads as this returns.
				if (edit) {
					setImmediate(edit);
				}
			},
		});
	});

	afterEach(() => {
		service?.dispose();
		fs.rmSync(base, { recursive: true, force: true });
	});

	it("keeps an edit made while the first scan reads metadata references", async () => {
		const ship = at("app/flows/Ship.flow-meta.xml");
		service?.documentChanged(ship, SAVED);
		onDeclarations = () => service?.documentChanged(ship, EDITED);
		await service?.initialize();
		await service?.idle();

		expect(service?.openText(ship)).toBe(EDITED);
		expect(await flowUses()).toEqual([EDITED.indexOf("Foo</actionName>")]);
	});

	it("keeps an edit made while a rescan reads metadata references", async () => {
		const ship = at("app/flows/Ship.flow-meta.xml");
		await service?.initialize();
		service?.documentChanged(ship, SAVED);
		onDeclarations = () => service?.documentChanged(ship, EDITED);
		// A new package directory, whose class changes the declarations, so
		// the rescan publishes them between its stages.
		write(
			"more/classes/More.cls",
			"public class More { @AuraEnabled public static String go() { return null; } }",
		);
		write(
			"sfdx-project.json",
			'{"packageDirectories":[{"path":"app"},{"path":"more"}]}',
		);
		service?.filesChanged([at("sfdx-project.json")]);
		await service?.idle();

		expect(onDeclarations).toBeUndefined();
		expect(await flowUses()).toEqual([EDITED.indexOf("Foo</actionName>")]);
	});
});

describe("WorkspaceService and files outside its folders", () => {
	const FOO = "public class Foo {\n\tpublic static void run() {}\n}\n";
	const CALLER =
		"public class Caller {\n\tvoid go() {\n\t\tFoo.run();\n\t}\n}\n";
	// An older copy of the same class, opened from elsewhere to compare.
	const OLD_FOO =
		"public class Foo {\n\tpublic static void run() {}\n\tvoid again() { run(); }\n}\n";

	let base: string;
	let service: WorkspaceService;

	const write = (file: string, text: string) => {
		fs.mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
		fs.writeFileSync(path.join(base, file), text);
		return path.join(base, file);
	};

	beforeEach(async () => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz ls ")));
		// No sfdx-project.json: every class of the folder is one project's.
		write("workspace/force-app/classes/Foo.cls", FOO);
		write("workspace/force-app/classes/Caller.cls", CALLER);
		service = createWorkspaceService({
			apex: loadApex(),
			roots: [path.join(base, "workspace")],
			onTypings: () => {},
		});
		await service.initialize();
	});

	afterEach(() => {
		service.dispose();
		fs.rmSync(base, { recursive: true, force: true });
	});

	it("never index a file opened, edited, changed or closed outside them", async () => {
		const caller = path.join(base, "workspace/force-app/classes/Caller.cls");
		const foo = path.join(base, "workspace/force-app/classes/Foo.cls");
		const ask = () => ({
			foo: service.definitions(caller, CALLER, CALLER.indexOf("Foo.run")),
			run: service.definitions(caller, CALLER, CALLER.indexOf("run();")),
		});
		const before = ask();
		expect(before.foo.map(({ file }) => file)).toEqual([foo]);
		expect(before.run.map(({ file }) => file)).toEqual([foo]);

		const outside = write("elsewhere/old/Foo.cls", OLD_FOO);
		service.documentChanged(outside, OLD_FOO);
		expect(ask()).toEqual(before);
		service.documentChanged(outside, `${OLD_FOO}\n`);
		expect(ask()).toEqual(before);
		service.filesChanged([outside]);
		await service.idle();
		expect(ask()).toEqual(before);
		service.documentClosed(outside);
		await service.idle();
		expect(ask()).toEqual(before);
		expect(service.openText(outside)).toBeUndefined();
	});
});
