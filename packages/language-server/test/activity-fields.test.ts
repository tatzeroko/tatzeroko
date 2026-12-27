import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	createWorkspaceService,
	type WorkspaceService,
} from "../src/workspace";
import { loadApex } from "./apex";

const xml = (tag: string, body: string) =>
	`<?xml version="1.0" encoding="UTF-8"?>\n<${tag} xmlns="http://soap.sforce.com/2006/04/metadata">\n${body}\n</${tag}>\n`;
const field = (name: string, type = "Text") =>
	xml("CustomField", `<fullName>${name}</fullName>\n<type>${type}</type>`);
const apex = (name: string, body: string) =>
	`public class ${name} {\n\t${body}\n}\n`;
const manifest = (name: string, namespace?: string) =>
	JSON.stringify({
		...(namespace ? { namespace } : {}),
		packageDirectories: [{ path: "src", package: name }],
	});

const SHARED = "app/src/objects/Activity/fields/Shared__c.field-meta.xml";
const OWNED = "app/src/objects/Activity/fields/Owned__c.field-meta.xml";
const OWN_TASK = "app/src/objects/Task/fields/Owned__c.field-meta.xml";

// `app` declares the fields; `other` is a project that does not depend on it.
// Task has its own `Owned__c`, declared differently from Activity's.
const FILES: Record<string, string> = {
	"app/sfdx-project.json": manifest("app"),
	[SHARED]: field("Shared__c"),
	[OWNED]: field("Owned__c"),
	[OWN_TASK]: field("Owned__c", "Checkbox"),
	"app/src/classes/ActTask.cls": apex(
		"ActTask",
		"void f(Task t) { String s = t.Shared__c; }",
	),
	"app/src/classes/ActEvent.cls": apex(
		"ActEvent",
		"void f(Event e) { e.Shared__c = null; }",
	),
	"app/src/classes/ActCtor.cls": apex(
		"ActCtor",
		"void f() { Task t = new Task(Shared__c = null); }",
	),
	"app/src/classes/ActToken.cls": apex(
		"ActToken",
		"void f() { Object o = Task.Shared__c; }",
	),
	"app/src/classes/ActSoql.cls": apex(
		"ActSoql",
		"void f() { Object o = [SELECT Shared__c FROM Task]; }",
	),
	"app/src/classes/OwnTask.cls": apex(
		"OwnTask",
		"void f(Task t, Event e) { Object o = t.Owned__c; e.Owned__c = null; }",
	),
	"app/src/classes/NotShared.cls": apex(
		"NotShared",
		"void f(Case c) { Object o = c.Shared__c; }",
	),
	"app/src/classes/Typing.cls": apex("Typing", "void f(Task t) { t. }"),
	"app/src/classes/From.cls": apex(
		"From",
		"void f() { Object o = [SELECT Id FROM T]; }",
	),
	"app/src/layouts/Task-Task Layout.layout-meta.xml": xml(
		"Layout",
		"<layoutSections><layoutColumns><layoutItems><field>Shared__c</field></layoutItems></layoutColumns></layoutSections>",
	),
	"app/src/permissionsets/Act.permissionset-meta.xml": xml(
		"PermissionSet",
		"<fieldPermissions><field>Task.Shared__c</field></fieldPermissions>\n<fieldPermissions><field>Event.Shared__c</field></fieldPermissions>\n<fieldPermissions><field>Task.Owned__c</field></fieldPermissions>",
	),
	"app/src/lwc/act/act.js":
		'import F from "@salesforce/schema/Task.Shared__c";\nimport G from "@salesforce/schema/Event.Shared__c";\nexport const x = [F, G];\n',
	"other/sfdx-project.json": manifest("other"),
	"other/src/classes/Elsewhere.cls": apex(
		"Elsewhere",
		"void f(Task t) { Object o = t.Shared__c; }",
	),
	"ns/sfdx-project.json": manifest("ns", "acme"),
	"ns/src/objects/Activity/fields/Named__c.field-meta.xml": field("Named__c"),
	"ns/src/classes/Named.cls": apex(
		"Named",
		"void f(Task t) { Object a = t.Named__c; }",
	),
	"consumer/sfdx-project.json": JSON.stringify({
		packageDirectories: [
			{ path: "src", package: "consumer", dependencies: [{ package: "ns" }] },
		],
	}),
	"consumer/src/classes/Consumes.cls": apex(
		"Consumes",
		"void f(Event e) { Object a = e.acme__Named__c; }",
	),
};

describe("Activity fields through Task and Event", () => {
	let base: string;
	let service: WorkspaceService;
	let published = "";
	const at = (file: string) => path.join(base, file);
	const offsetOf = (file: string, needle: string) =>
		FILES[file].indexOf(needle) + 1;
	const referencesOf = async (file: string, needle: string) =>
		(
			await service.references(at(file), FILES[file], offsetOf(file, needle))
		).map((reference) => path.basename(reference.file));
	const definitionsAt = (file: string, needle: string) =>
		service
			.definitions(at(file), FILES[file], offsetOf(file, needle))
			.map((definition) => path.relative(base, definition.file));

	beforeAll(async () => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz act ")));
		for (const [file, text] of Object.entries(FILES)) {
			fs.mkdirSync(path.dirname(at(file)), { recursive: true });
			fs.writeFileSync(at(file), text);
		}
		service = createWorkspaceService({
			apex: loadApex(),
			roots: [base],
			onTypings: (projects) => {
				published = JSON.stringify(projects);
			},
		});
		await service.initialize();
	});
	afterAll(async () => {
		await service.dispose();
		fs.rmSync(base, { recursive: true, force: true });
	});

	it("lists the uses made through Task and Event", async () => {
		const references = await referencesOf(SHARED, "Shared__c");

		expect(references).toEqual(
			expect.arrayContaining([
				"ActTask.cls",
				"ActEvent.cls",
				"ActCtor.cls",
				"ActToken.cls",
				"Task-Task Layout.layout-meta.xml",
				"Act.permissionset-meta.xml",
				"act.js",
			]),
		);
		expect(references).not.toContain("NotShared.cls");
		expect(references).not.toContain("Elsewhere.cls");
	});

	it.each([
		["app/src/classes/ActTask.cls", "Shared__c"],
		["app/src/classes/ActSoql.cls", "Shared__c"],
		["app/src/lwc/act/act.js", "Shared__c"],
		["app/src/permissionsets/Act.permissionset-meta.xml", "Shared__c"],
		["app/src/layouts/Task-Task Layout.layout-meta.xml", "Shared__c"],
	])("goes to the Activity field from %s", (file, needle) => {
		expect(definitionsAt(file, needle)).toContain(SHARED);
	});

	it("keeps a field Task declares itself apart from Activity's", async () => {
		expect(definitionsAt("app/src/classes/OwnTask.cls", "Owned__c")).toEqual([
			OWN_TASK,
		]);

		// Event has Activity's field; the Task use and permission are Task's own.
		const uses = await service.references(
			at(OWNED),
			FILES[OWNED],
			offsetOf(OWNED, "Owned__c"),
		);
		const text = FILES["app/src/classes/OwnTask.cls"];
		expect(
			uses.map(({ file, offset }) => [path.basename(file), offset]),
		).toEqual(
			expect.arrayContaining([
				["OwnTask.cls", text.indexOf("Owned__c", text.indexOf("e.Owned__c"))],
			]),
		);
		expect(uses.map(({ offset }) => offset)).not.toContain(
			text.indexOf("Owned__c"),
		);
		expect(uses.map(({ file }) => path.basename(file))).not.toContain(
			"Act.permissionset-meta.xml",
		);
	});

	it("answers no definition outside Task, Event and the declaring project", () => {
		expect(definitionsAt("app/src/classes/NotShared.cls", "Shared__c")).toEqual(
			[],
		);
		expect(
			definitionsAt("other/src/classes/Elsewhere.cls", "Shared__c"),
		).toEqual([]);
	});

	it("names a namespaced field as its asker writes it", async () => {
		const declared = "ns/src/objects/Activity/fields/Named__c.field-meta.xml";

		expect(definitionsAt("ns/src/classes/Named.cls", "Named__c;")).toEqual([
			declared,
		]);
		expect(
			definitionsAt("consumer/src/classes/Consumes.cls", "acme__Named__c"),
		).toEqual([declared]);
		expect(await referencesOf(declared, "Named__c")).toEqual(
			expect.arrayContaining(["Named.cls"]),
		);
	});

	it("completes the field on a Task", () => {
		const file = "app/src/classes/Typing.cls";
		const completion = service.apexCompletion(
			at(file),
			FILES[file],
			FILES[file].indexOf("t. ") + 2,
		);

		expect(JSON.stringify(completion)).toContain("Shared__c");
	});

	it("offers Task and Event after FROM, never Activity", () => {
		const file = "app/src/classes/From.cls";
		const offset = FILES[file].indexOf("FROM T") + "FROM T".length;
		const labels = service
			.apexCompletion(at(file), FILES[file], offset)
			?.items.map(({ label }) => label);

		expect(labels).toEqual(expect.arrayContaining(["Task", "Event"]));
		expect(labels).not.toContain("Activity");
	});

	it("types the schema imports", () => {
		expect(published).toContain("@salesforce/schema/Task.Shared__c");
		expect(published).toContain("@salesforce/schema/Event.Shared__c");
	});
});
