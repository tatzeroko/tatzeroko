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
const lookup = (name: string, object: string) =>
	xml(
		"CustomField",
		`<fullName>${name}</fullName>\n<type>Lookup</type>\n<referenceTo>${object}</referenceTo>\n<relationshipName>Lines</relationshipName>`,
	);
const apex = (name: string, body: string) =>
	`public class ${name} {\n\t${body}\n}\n`;

const KEY = "app/src/objects/Case__c/fields/Key__c.field-meta.xml";
const PARENT = "app/src/objects/Line__c/fields/Case__c.field-meta.xml";
const PLAIN = "app/src/objects/Line__c/fields/Note__c.field-meta.xml";

// `dep` depends on `app`, which has a namespace; `apart` does not.
const FILES: Record<string, string> = {
	"app/sfdx-project.json": JSON.stringify({
		namespace: "ns",
		packageDirectories: [{ path: "src", package: "app" }],
	}),
	[KEY]: field("Key__c"),
	[PARENT]: lookup("Case__c", "Case__c"),
	[PLAIN]: field("Note__c"),
	"app/src/classes/Rel.cls": apex(
		"Rel",
		"void f(Line__c l) { Object o = l.Case__r; }",
	),
	"app/src/classes/RelQuery.cls": apex(
		"RelQuery",
		"void f() { Object p = [SELECT Case__r.Key__c FROM Line__c]; }",
	),
	// A text field has no relationship.
	"app/src/classes/NoRel.cls": apex(
		"NoRel",
		"void f(Line__c l) { Object o = l.Note__r; }",
	),
	"dep/sfdx-project.json": JSON.stringify({
		packageDirectories: [
			{ path: "src", package: "dep", dependencies: [{ package: "app" }] },
		],
	}),
	"dep/src/classes/Far.cls": apex(
		"Far",
		"void f(ns__Case__c c, ns__Line__c l) {\n\t\tObject o = c.ns__Key__c;\n\t\tObject q = [SELECT ns__Key__c FROM ns__Case__c];\n\t\tObject r = l.ns__Case__r;\n\t}",
	),
	"apart/sfdx-project.json": JSON.stringify({
		packageDirectories: [{ path: "src", package: "apart" }],
	}),
	"apart/src/classes/Apart.cls": apex(
		"Apart",
		"void f(ns__Case__c c) { Object o = c.ns__Key__c; }",
	),
};

describe("references of a field spelled otherwise than it is declared", () => {
	let base: string;
	let service: WorkspaceService;
	const at = (file: string) => path.join(base, file);
	/** The uses asked at `needle`, as `Class:text`. */
	const usesAt = async (file: string, needle: string) =>
		(
			await service.references(
				at(file),
				FILES[file],
				FILES[file].indexOf(needle),
			)
		)
			.map(
				(use) =>
					`${path.basename(use.file, ".cls")}:${fs
						.readFileSync(use.file, "utf8")
						.slice(use.offset, use.offset + use.length)}`,
			)
			.sort();

	beforeAll(async () => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz spell ")));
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

	it("lists a lookup's uses through its relationship", async () => {
		expect(await usesAt(PARENT, "Case__c</fullName>")).toEqual([
			"Far:ns__Case__r",
			"Rel:Case__r",
			"RelQuery:Case__r",
		]);
	});

	it("lists a dependent project's prefixed uses", async () => {
		expect(await usesAt(KEY, "Key__c</fullName>")).toEqual([
			"Far:ns__Key__c",
			"Far:ns__Key__c",
			"RelQuery:Key__c",
		]);
	});

	it("answers the same from a prefixed or relationship use", async () => {
		expect(await usesAt("dep/src/classes/Far.cls", "ns__Key__c")).toEqual(
			await usesAt(KEY, "Key__c</fullName>"),
		);
		expect(await usesAt("app/src/classes/Rel.cls", "Case__r")).toEqual(
			await usesAt(PARENT, "Case__c</fullName>"),
		);
	});

	it("gives a field without a lookup no relationship", async () => {
		expect(await usesAt(PLAIN, "Note__c</fullName>")).toEqual([]);
	});
});
