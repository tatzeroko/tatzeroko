import { describe, expect, it } from "vitest";
import {
	generateTypings,
	parseProject,
	SemanticWorkspace,
	WorkspaceModel,
} from "../src";
import { isPlatformClass } from "../src/index/platform";
import {
	isStandardObjectName,
	STANDARD_OBJECT_NAMES,
} from "../src/index/standard-objects";

// A project with no object metadata and no describe file knows only the names
// it declares. Standard objects are still objects, and a fixed list of their
// API names says so without inventing any field.

const CONTROLLER = `public class C {
	@AuraEnabled public static Account account() { return null; }
	@AuraEnabled public static AggregateResult aggregate() { return null; }
	@AuraEnabled public static Nimbus nimbus() { return null; }
	@AuraEnabled public static Thing__c custom() { return null; }
}`;

const field = (name: string, type: string) =>
	`<CustomField><fullName>${name}</fullName><type>${type}</type></CustomField>`;

function typings(files: Record<string, string> = {}) {
	const ws = new SemanticWorkspace();
	ws.setModel(
		new WorkspaceModel([
			parseProject(
				"/w/sfdx-project.json",
				'{"packageDirectories":[{"path":"app"}]}',
			),
		]),
	);
	for (const [file, text] of Object.entries({
		"/w/app/classes/C.cls": CONTROLLER,
		...files,
	})) {
		ws.update(file, text);
	}
	const [project] = ws.model.projects;
	return generateTypings(
		{ model: ws.model, index: ws.apex, sobjects: ws.sobjects, lwc: ws.lwc },
		project,
	);
}

/** The declaration of one imported method, by its module's file. */
function method(
	files: Record<string, string>,
	name: string,
): string | undefined {
	return files[`/w/.tatzeroko-virtual/apex/C.${name}.d.ts`];
}

describe("standard objects without metadata", () => {
	it("types a standard object and infers none of its fields", () => {
		const { files } = typings();
		expect(method(files, "account")).toContain("Promise<_.SObjectRecord>");
		// A record has any field, but the list never names one.
		expect(files["/w/.tatzeroko-virtual/shapes.d.ts"]).not.toContain(
			"interface Account",
		);
	});

	it("types AggregateResult as a query-result SObject, not a standard object", () => {
		const { files } = typings();
		expect(method(files, "aggregate")).toContain("Promise<_.SObjectRecord>");
		expect(isStandardObjectName("AggregateResult")).toBe(false);
	});

	it("keeps the shape of an object its metadata describes", () => {
		const { files } = typings({
			"/w/app/objects/Account/Account.object-meta.xml": "<CustomObject/>",
			"/w/app/objects/Account/fields/Name.field-meta.xml": field(
				"Name",
				"Text",
			),
		});
		expect(method(files, "account")).toContain("Promise<_.Account>");
		expect(files["/w/.tatzeroko-virtual/shapes.d.ts"]).toContain(
			"export interface Account extends _.SObjectRecord {",
		);
	});

	it("leaves an unlisted name untyped and a suffixed one a record", () => {
		const { files } = typings();
		expect(method(files, "nimbus")).toContain("Promise<any>");
		expect(method(files, "custom")).toContain("Promise<_.SObjectRecord>");
	});
});

describe("the standard object list", () => {
	it("is sorted, unique and made of bare API names", () => {
		const lower = STANDARD_OBJECT_NAMES.map((name) => name.toLowerCase());
		expect(lower).toEqual([...lower].sort());
		expect(new Set(lower).size).toBe(lower.length);
		expect(lower.filter((name) => !/^[a-z]\w*$/.test(name))).toEqual([]);
	});

	it("matches names ignoring case and nothing else", () => {
		expect(isStandardObjectName("Account")).toBe(true);
		expect(isStandardObjectName("opportunityLineItem")).toBe(true);
		expect(isStandardObjectName("Nimbus")).toBe(false);
		expect(isStandardObjectName("Thing__c")).toBe(false);
	});

	it("holds no name a platform class also has", () => {
		expect(STANDARD_OBJECT_NAMES.filter(isPlatformClass)).toEqual([]);
	});
});
