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
const field = (name: string) =>
	xml("CustomField", `<fullName>${name}</fullName>\n<type>Text</type>`);
const lookup = (name: string, object: string, relationship: string) =>
	xml(
		"CustomField",
		`<fullName>${name}</fullName>\n<type>Lookup</type>\n<referenceTo>${object}</referenceTo>\n<relationshipName>${relationship}</relationshipName>`,
	);
const apex = (name: string, body: string) =>
	`public class ${name} {\n\t${body}\n}\n`;

const KEY = "app/objects/Case__c/fields/Key__c.field-meta.xml";
const PARENT = "app/objects/Line__c/fields/Case__c.field-meta.xml";
const SHARED = "app/objects/Activity/fields/Shared__c.field-meta.xml";

const CLASSES: Record<string, string> = {
	Search:
		"void f() { Object o = [FIND 'x' IN ALL FIELDS RETURNING Other__c(Key__c), Case__c(Id, Key__c, toLabel(Key__c) WHERE Key__c != null ORDER BY Key__c LIMIT 1), Line__c(Case__r.Key__c)]; }",
	SearchTerm:
		"void f(String Key__c) { Object o = [FIND :Key__c IN ALL FIELDS RETURNING Case__c(Id WHERE Id = :Key__c)]; }",
	// Not a search: an index that happens to be named `find`.
	Index: "void f(List<String> l, Integer find) { String s = l[find]; }",
	Select: "void f() { Object o = [SELECT Key__c FROM Case__c]; }",
	Where:
		"void f(String k) { Object o = [SELECT Id FROM Case__c WHERE Key__c = :k ORDER BY Key__c]; }",
	Parent: "void f() { Object o = [SELECT Case__r.Key__c FROM Line__c]; }",
	Child:
		"void f() { Object o = [SELECT Id, (SELECT Case__r.Key__c FROM Lines__r) FROM Case__c]; }",
	Join: "void f() { Object o = [SELECT Id FROM Line__c WHERE Case__c IN (SELECT Id FROM Case__c WHERE Key__c != null)]; }",
	Typing: "void f() { Object o = [SELECT Key__c FROM Case__c WHERE ",
	Other: "void f() { Object o = [SELECT Key__c FROM Other__c]; }",
	Bind: "void f(Other__c Key__c) { Object o = [SELECT Id FROM Case__c WHERE Id = :Key__c.Id]; }",
	Unfollowed: "void f() { Object o = [SELECT Account.Key__c FROM Contact]; }",
	Activities: "void f() { Object o = [SELECT Shared__c FROM Task]; }",
	Typeof:
		"void f() { Object o = [SELECT Key__c, TYPEOF What WHEN Account THEN Key__c END, Name FROM Case__c WHERE Key__c != null]; }",
};

const FILES: Record<string, string> = {
	"sfdx-project.json": '{"packageDirectories":[{"path":"app"}]}',
	[KEY]: field("Key__c"),
	"app/objects/Other__c/fields/Key__c.field-meta.xml": field("Key__c"),
	[PARENT]: lookup("Case__c", "Case__c", "Lines"),
	[SHARED]: field("Shared__c"),
	...Object.fromEntries(
		Object.entries(CLASSES).map(([name, body]) => [
			`app/classes/${name}.cls`,
			apex(name, body),
		]),
	),
};

describe("references of a field in inline SOQL", () => {
	let base: string;
	let service: WorkspaceService;
	const at = (file: string) => path.join(base, file);
	/** The uses of the field declared at `needle`, as `Class:offset`. */
	const referencesOf = async (file: string, needle: string) =>
		(
			await service.references(
				at(file),
				FILES[file],
				FILES[file].indexOf(`<fullName>${needle}`) + "<fullName>".length,
			)
		).map((use) => ({
			name: path.basename(use.file, ".cls"),
			text: fs
				.readFileSync(use.file, "utf8")
				.slice(use.offset, use.offset + use.length),
		}));
	const uses = (
		found: Awaited<ReturnType<typeof referencesOf>>,
		name: string,
	) => found.filter((use) => use.name === name).length;

	beforeAll(async () => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz soql ")));
		for (const [file, text] of Object.entries(FILES)) {
			fs.mkdirSync(path.dirname(at(file)), { recursive: true });
			fs.writeFileSync(at(file), text);
		}
		service = createWorkspaceService({
			apex: loadApex(),
			roots: [base],
			onTypings: () => {},
		});
		await service.initialize();
	});
	afterAll(async () => {
		await service.dispose();
		fs.rmSync(base, { recursive: true, force: true });
	});

	it("lists each use where a query names the field", async () => {
		const found = await referencesOf(KEY, "Key__c");

		expect(
			["Select", "Where", "Parent", "Child", "Join", "Typing"].map((name) => [
				name,
				uses(found, name),
			]),
		).toEqual([
			["Select", 1],
			["Where", 2],
			["Parent", 1],
			["Child", 1],
			["Join", 1],
			["Typing", 1],
		]);
		expect(uses(found, "Other")).toBe(0);
		expect(uses(found, "Bind")).toBe(0);
		// The schema does not lead from Contact through Account, so the use may
		// be this field: listed, as the answer has no way to say it is uncertain.
		expect(uses(found, "Unfollowed")).toBe(1);
	});

	// The one after THEN is the `WHEN` object's field, not this object's.
	it("lists the uses around a TYPEOF clause, none within it", async () => {
		expect(uses(await referencesOf(KEY, "Key__c"), "Typeof")).toBe(2);
	});

	it("lists the uses in a search's RETURNING clause", async () => {
		const found = await referencesOf(KEY, "Key__c");

		// Not the one inside `Other__c(…)`.
		expect(uses(found, "Search")).toBe(5);
		// A bind is Apex: here a variable of the field's name.
		expect(uses(found, "SearchTerm")).toBe(0);
	});

	it("lists a lookup that a query selects by its own name", async () => {
		const found = await referencesOf(PARENT, "Case__c");

		expect(found).toContainEqual({ name: "Join", text: "Case__c" });
		expect(uses(found, "Select")).toBe(0);
	});

	it("lists an Activity field read from Task", async () => {
		expect(uses(await referencesOf(SHARED, "Shared__c"), "Activities")).toBe(1);
	});
});
