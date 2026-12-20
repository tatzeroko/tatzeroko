import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { encodeApexFacts, type ProjectTypings } from "@tatzeroko/core";
import type { ApexDocuments, OffsetChange } from "@tatzeroko/native";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createWorkspaceService,
	type WorkspaceService,
} from "../src/workspace";
import type { ApexFactsBackend } from "../src/workspace/types";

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
		const again = createWorkspaceService({
			roots: [root],
			onTypings: () => {},
		});
		await again.initialize();
		const util = at("base/src/classes/Util.cls");
		const defined = (file: string) => {
			const text = fs.readFileSync(at(file), "utf8");
			return again
				.definitions(at(file), text, text.indexOf("Util u") + 1)
				.map((span) => span.file);
		};
		const use = defined("user/src/classes/Use.cls");
		const guess = defined("other/src/classes/Guess.cls");
		const declared = (file: string) => again.declaresDependency(at(file), util);
		const results = {
			use,
			guess,
			useDeclared: declared("user/src/classes/Use.cls"),
			guessDeclared: declared("other/src/classes/Guess.cls"),
		};
		again.dispose();
		expect(results).toEqual({
			use: [util],
			// Found, but only as an undeclared candidate: routing keeps it back.
			guess: [util],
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
		expect(status.lastScan?.scanMs).toBeGreaterThan(0);
		expect(status.lastScan?.sourceReadMs).toBeGreaterThan(0);
		expect(status.lastScan?.typeScriptIndexMs).toBeGreaterThan(0);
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

	it("adds and removes modules", async () => {
		const file = "app/classes/New.cls";
		write(file, "class New { @AuraEnabled public static void go() {} }");
		await changed(file);
		expect(declaration("@salesforce/apex/New.go")).toContain(
			"go: { (params?: {}): Promise<void>",
		);
		fs.rmSync(at(file));
		await changed(file);
		expect(project()?.modules).not.toHaveProperty("@salesforce/apex/New.go");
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

describe("WorkspaceService with an Apex facts backend", () => {
	const CALLER = "public class Caller { void go() { Ctl.search('x'); } }";
	let root: string;

	beforeEach(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz facts ")));
		const write = (file: string, text: string) => {
			fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
			fs.writeFileSync(path.join(root, file), text);
		};
		write("sfdx-project.json", '{"packageDirectories":[{"path":"app"}]}');
		write("app/classes/Ctl.cls", CLASS);
		write("app/classes/Caller.cls", CALLER);
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	/** What a service answers about the workspace, and its status. */
	const indexWith = async (apexFacts?: ApexFactsBackend) => {
		const logged: string[] = [];
		const published: ReadonlyArray<ProjectTypings>[] = [];
		const service = createWorkspaceService({
			roots: [root],
			onTypings: (projects) => published.push(projects),
			log: (message) => logged.push(message),
			apexFacts,
		});
		await service.initialize();
		const caller = path.join(root, "app/classes/Caller.cls");
		const answers = {
			definitions: service.definitions(
				caller,
				CALLER,
				CALLER.indexOf("search"),
			),
			typings: published.at(-1),
		};
		const status = service.status();
		service.dispose();
		return { answers, status, logged };
	};

	it("answers as TypeScript does, extracting files read in batches", async () => {
		const batches: number[] = [];
		const typescript = await indexWith();
		const batched = await indexWith({
			name: "reference",
			extract: (texts) => {
				batches.push(texts.length);
				return encodeApexFacts(texts);
			},
			dispose: () => {},
		});

		expect(batches).toEqual([2]);
		expect(batched.answers).toEqual(typescript.answers);
		expect(typescript.answers.definitions).toHaveLength(1);
		expect(batched.status.apexFacts).toEqual({ backend: "reference" });
		expect(typescript.status.apexFacts).toEqual({ backend: "typescript" });
		expect(batched.logged).toEqual([]);
	});

	it("reports a failing backend and indexes with TypeScript from then on", async () => {
		const typescript = await indexWith();
		let calls = 0;
		const failing = await indexWith({
			name: "broken",
			extract: () => {
				calls++;
				throw new Error("addon refused");
			},
			dispose: () => {},
		});

		expect(calls).toBe(1);
		expect(failing.answers).toEqual(typescript.answers);
		expect(failing.status.apexFacts).toEqual({
			backend: "broken",
			failure: "addon refused",
		});
		expect(failing.logged).toEqual([
			"[tatzeroko] the broken Apex facts backend failed; TypeScript indexes Apex from now on: addon refused",
		]);
	});

	it("reports the build asked for and the builds passed over, beside the one in use", async () => {
		const typescript = await indexWith();
		const fallbacks = [
			{ backend: "native", reason: "missing: no build for linux-arm" },
		];
		const fallen = await indexWith({
			name: "reference",
			requested: "native",
			fallbacks,
			extract: encodeApexFacts,
			dispose: () => {},
		});
		expect(fallen.answers).toEqual(typescript.answers);
		expect(fallen.status.apexFacts).toEqual({
			backend: "reference",
			requested: "native",
			fallbacks,
		});

		// And when the last build fails too, TypeScript's takeover with all of it.
		const failing = await indexWith({
			name: "wasm",
			requested: "native",
			fallbacks,
			extract: () => {
				throw new Error("cannot load: missing: no build for linux-arm");
			},
			dispose: () => {},
		});
		expect(failing.answers).toEqual(typescript.answers);
		expect(failing.status.apexFacts).toEqual({
			backend: "wasm",
			requested: "native",
			fallbacks,
			failure: "cannot load: missing: no build for linux-arm",
		});
	});

	it("disposes the backend with the service, and does not extract after", async () => {
		const events: string[] = [];
		const service = createWorkspaceService({
			roots: [root],
			onTypings: () => {},
			// Disposed as the first scan starts: the scan still runs to its end.
			onState: ({ indexing }) => {
				if (indexing) {
					service.dispose();
				}
			},
			apexFacts: {
				name: "reference",
				extract: (texts) => {
					events.push("extract");
					return encodeApexFacts(texts);
				},
				dispose: () => events.push("dispose"),
			},
		});
		await service.initialize();

		expect(events).toEqual(["dispose"]);
		expect(service.status().apexFacts).toEqual({ backend: "reference" });
	});
});

/**
 * A stand-in for the Rust store of open documents, which the unit tests run
 * without: a JavaScript string's indexes are the UTF-16 offsets the store
 * takes. `declarations` decides what a change reports.
 */
const fakeDocuments = (
	declarations: (before: string, after: string) => boolean,
) => {
	const texts = new Map<string, { version: number; text: string }>();
	const calls: string[] = [];
	const splice = (text: string, changes: ReadonlyArray<OffsetChange>) =>
		changes.reduce(
			(current, { range, text: inserted }) =>
				range
					? current.slice(0, range[0]) + inserted + current.slice(range[1])
					: inserted,
			text,
		);
	const store: ApexDocuments = {
		open: (name, version, text) => {
			calls.push(`open ${version}`);
			texts.set(name, { version, text });
		},
		change: (name, version, changes) => {
			const before = texts.get(name);
			if (!before || version <= before.version) {
				texts.delete(name);
				throw new Error(before ? "version 3 is not newer than 5" : "not open");
			}
			calls.push(`change ${version}`);
			const text = splice(before.text, changes);
			texts.set(name, { version, text });
			return {
				blockReparses: 1,
				fullReparses: 0,
				facts: true,
				interface: false,
				declarations: declarations(before.text, text),
				mismatches: 0,
			};
		},
		close: (name) => {
			calls.push("close");
			return texts.delete(name);
		},
		version: (name) => texts.get(name)?.version,
		text: (name) => texts.get(name)?.text,
		facts: (name) => {
			const document = texts.get(name);
			return document && encodeApexFacts([document.text]);
		},
		diagnostics: () => [],
		enclosing: () => [],
		// Reads nothing at any position: a test sees whether its answer is used.
		positionSyntax: (name, version) => {
			calls.push(`syntax ${version}`);
			return texts.get(name)?.version === version
				? { completion: { kind: "none" }, isInBind: false }
				: undefined;
		},
		// Claims every offset is in a query but not on a name: a test sees
		// whether this reading is used instead of core's own.
		soqlPlace: (name, version) => {
			calls.push(`soql ${version}`);
			return texts.get(name)?.version === version
				? { kind: "other" }
				: undefined;
		},
		get size() {
			return texts.size;
		},
		heapBytes: 0,
		dispose: () => calls.push("dispose"),
	};
	return { store, calls, texts };
};

describe("WorkspaceService with a store of open Apex documents", () => {
	const EDITED = CLASS.replace("string query", "Id[] query");
	// `null` suits either parameter type, so the call resolves before and after the edit.
	const CALLER = "public class Caller { void go() { Ctl.search(null); } }";
	let root: string;
	let file: string;
	let published: ReadonlyArray<ProjectTypings>[];
	let logged: string[];

	beforeEach(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz store ")));
		fs.mkdirSync(path.join(root, "app/classes"), { recursive: true });
		fs.writeFileSync(
			path.join(root, "sfdx-project.json"),
			'{"packageDirectories":[{"path":"app"}]}',
		);
		file = path.join(root, "app/classes/Ctl.cls");
		fs.writeFileSync(file, CLASS);
		fs.writeFileSync(path.join(root, "app/classes/Caller.cls"), CALLER);
		published = [];
		logged = [];
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	const start = async (documents: ApexDocuments, extract = encodeApexFacts) => {
		const service = createWorkspaceService({
			roots: [root],
			onTypings: (projects) => published.push(projects),
			log: (message) => logged.push(message),
			apexFacts: { name: "store", extract, documents, dispose: () => {} },
		});
		await service.initialize();
		return service;
	};
	const declaration = () => {
		const project = published.at(-1)?.[0];
		return project?.files[project.modules["@salesforce/apex/Ctl.search"]] ?? "";
	};
	/** Where `Ctl.search` in the calling class leads: Ctl's indexed facts. */
	const searchFromCaller = (service: WorkspaceService) =>
		service
			.definitions(
				path.join(root, "app/classes/Caller.cls"),
				CALLER,
				CALLER.indexOf("search"),
			)
			.map(({ file: target, offset }) => ({ target, offset }));
	/** The change that turns CLASS into EDITED, as offsets. */
	const edit = (): OffsetChange[] => {
		const start = CLASS.indexOf("string query");
		return [{ range: [start, start + "string".length], text: "Id[]" }];
	};

	it("applies the editor's changes to the store and indexes its facts", async () => {
		const { store, calls, texts } = fakeDocuments(() => true);
		const service = await start(store);

		service.documentChanged(file, CLASS, { version: 1 });
		service.documentChanged(file, EDITED, { version: 2, changes: edit() });
		await service.idle();

		expect(calls).toEqual(["open 1", "change 2"]);
		expect([...texts.values()]).toEqual([{ version: 2, text: EDITED }]);
		expect(declaration()).toContain("query?: string[]");
		expect(searchFromCaller(service)).toEqual([
			{ target: file, offset: EDITED.indexOf("search(") },
		]);
		await service.dispose();
		expect(calls.at(-1)).toBe("dispose");
	});

	it("republishes declarations only when the store says they changed", async () => {
		// The store is believed: told nothing changed, the service keeps what it published.
		const unchanged = fakeDocuments(() => false);
		const service = await start(unchanged.store);
		service.documentChanged(file, CLASS, { version: 1 });
		await service.idle();
		service.documentChanged(file, EDITED, { version: 2, changes: edit() });
		await service.idle();
		expect(declaration()).toContain("query?: string | null");

		service.documentChanged(file, CLASS, {
			version: 3,
			changes: [{ text: CLASS }],
		});
		service.documentChanged(file, EDITED, { version: 4 });
		await service.idle();
		expect(declaration()).toContain("query?: string[]");
		service.dispose();
	});

	it("opens a document again with its whole text when the store refuses a change", async () => {
		const { store, calls, texts } = fakeDocuments(() => true);
		const service = await start(store);

		service.documentChanged(file, CLASS, { version: 5 });
		service.documentChanged(file, EDITED, { version: 3, changes: edit() });

		expect(calls).toEqual(["open 5", "open 3"]);
		expect([...texts.values()]).toEqual([{ version: 3, text: EDITED }]);
		expect(logged).toEqual([
			`[tatzeroko] reopening ${file} in the Apex document store: version 3 is not newer than 5`,
		]);
		expect(service.status().apexFacts).toEqual({
			backend: "store",
			openDocuments: 1,
		});
		service.dispose();
	});

	it("closes a document in the store when the editor closes it or it leaves the folders", async () => {
		const { store, calls } = fakeDocuments(() => true);
		const service = await start(store);
		const outside = path.join(os.tmpdir(), "elsewhere", "Ctl.cls");

		service.documentChanged(file, CLASS, { version: 1 });
		service.documentClosed(file);
		service.documentChanged(outside, CLASS, { version: 1 });
		await service.idle();

		expect(calls).toEqual(["open 1", "close", "close"]);
		service.dispose();
	});

	it("reads completion and signature help syntax from the store at the editor's version", async () => {
		const { store, calls } = fakeDocuments(() => true);
		const service = await start(store);
		const offset = CLASS.indexOf("return null") + "return ".length;
		const call = CALLER.indexOf("(null") + 1;
		const caller = path.join(root, "app/classes/Caller.cls");
		service.documentChanged(file, CLASS, { version: 2 });
		service.documentChanged(caller, CALLER, { version: 1 });
		await service.idle();
		calls.length = 0;

		// Core's own reading answers; the store's, which reads nothing, is used only at version 2.
		expect(service.apexCompletion(file, CLASS, offset)?.context).toBe(
			"apex-name",
		);
		expect(service.apexCompletion(file, CLASS, offset, 1)?.context).toBe(
			"apex-name",
		);
		expect(service.apexCompletion(file, CLASS, offset, 2)).toBeUndefined();
		expect(service.signatureHelp(caller, CALLER, call, 1)).toBeUndefined();
		expect(service.signatureHelp(caller, CALLER, call)).toBeDefined();
		expect(calls).toEqual(["syntax 1", "syntax 2", "syntax 1"]);
		service.dispose();
	});

	it("finds the store's syntax when the request's path is not the store's key", async () => {
		// A request's path is the editor's URI as fileURLToPath gives it —
		// backslashes and either drive-letter case on Windows — while the
		// store is keyed by normalizePath. Without normalizing the lookup,
		// every Windows request falls back to core's own reading.
		const { store, calls } = fakeDocuments(() => true);
		const service = await start(store);
		const offset = CLASS.indexOf("return null") + "return ".length;
		const call = CALLER.indexOf("(null") + 1;
		const caller = path.join(root, "app/classes/Caller.cls");
		const asEditorPath = (value: string) => value.replaceAll("/", "\\");
		service.documentChanged(file, CLASS, { version: 2 });
		service.documentChanged(caller, CALLER, { version: 1 });
		await service.idle();
		calls.length = 0;

		// The store's syntax reads nothing, so its answer is no completion;
		// core's own reading would answer "apex-name" and a signature.
		expect(
			service.apexCompletion(asEditorPath(file), CLASS, offset, 2),
		).toBeUndefined();
		expect(
			service.signatureHelp(asEditorPath(caller), CALLER, call, 1),
		).toBeUndefined();
		expect(calls).toEqual(["syntax 2", "syntax 1"]);
		service.dispose();
	});

	it("reads syntax itself when the store fails to answer or has failed", async () => {
		const { store } = fakeDocuments(() => true);
		const failing: ApexDocuments = {
			...store,
			positionSyntax: () => {
				throw new Error("addon refused");
			},
		};
		const service = await start(failing);
		const offset = CLASS.indexOf("return null") + "return ".length;
		service.documentChanged(file, CLASS, { version: 2 });
		await service.idle();

		expect(service.apexCompletion(file, CLASS, offset, 2)?.context).toBe(
			"apex-name",
		);
		expect(logged).toEqual([
			`[tatzeroko] reading ${file}'s syntax from the Apex document store: addon refused`,
		]);
		service.dispose();
	});

	it("reads the SOQL place from the store at the asked version", async () => {
		const { store, calls } = fakeDocuments(() => true);
		const service = await start(store);
		const caller = path.join(root, "app/classes/Caller.cls");
		const offset = CALLER.indexOf("search");
		service.documentChanged(caller, CALLER, { version: 1 });
		await service.idle();
		calls.length = 0;

		// The store says the offset is in a query but not on a name, so no
		// symbol is answered although `search` resolves in the text itself.
		expect(service.definitions(caller, CALLER, offset, 1)).toEqual([]);
		expect(calls).toEqual(["soql 1"]);

		// Another revision: the store is not asked at all, and core reads
		// the text, where `search` is the method's use.
		expect(service.definitions(caller, CALLER, offset, 4)).not.toEqual([]);
		expect(calls).toEqual(["soql 1"]);
		service.dispose();
	});

	it("reads the SOQL place itself when the store fails to answer", async () => {
		const { store } = fakeDocuments(() => true);
		const failing: ApexDocuments = {
			...store,
			soqlPlace: () => {
				throw new Error("addon refused");
			},
		};
		const service = await start(failing);
		const caller = path.join(root, "app/classes/Caller.cls");
		const offset = CALLER.indexOf("search");
		service.documentChanged(caller, CALLER, { version: 1 });
		await service.idle();

		expect(service.definitions(caller, CALLER, offset, 1)).not.toEqual([]);
		expect(logged).toEqual([
			`[tatzeroko] reading ${caller}'s SOQL place from the Apex document store: addon refused`,
		]);
		service.dispose();
	});

	it("indexes with TypeScript from the store's first failure on", async () => {
		const { store, calls } = fakeDocuments(() => true);
		const failing: ApexDocuments = {
			...store,
			facts: () => {
				throw new Error("addon refused");
			},
		};
		const service = await start(failing);

		service.documentChanged(file, EDITED, { version: 1 });
		service.documentChanged(file, CLASS, {
			version: 2,
			changes: [{ text: CLASS }],
		});
		await service.idle();

		expect(calls).toEqual(["open 1"]);
		expect(service.status().apexFacts).toEqual({
			backend: "store",
			failure: "addon refused",
		});
		expect(declaration()).toContain("query?: string | null");
		expect(searchFromCaller(service)).toEqual([
			{ target: file, offset: CLASS.indexOf("search(") },
		]);
		service.dispose();
	});
});
