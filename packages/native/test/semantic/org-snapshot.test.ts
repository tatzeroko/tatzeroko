import { describe, expect, it } from "vitest";
import {
	type HostWorkspace,
	parseProject,
	WorkspaceModel,
} from "../../../core/src";
import { renderSnapshotObject } from "../../../core/src/metadata/org-documents";
import type {
	SchemaSnapshot,
	SnapshotField,
} from "../../../core/src/metadata/sobject-index";
import { createWorkspace } from "./host";

// An org schema snapshot as a source of SObject fields for the project bound
// to it. Cases follow the research fixture `fixtures/org` (sanitized): fields
// on both sides, only in the org, only local, of another type, and lookups.

const SNAPSHOT_FILE =
	"/cache/orgs/00DSIM000000001/005SIM000000001/schema/gen-2/data.json";

/** The document definitions of `Order__c`'s org-only fields open. */
const ORDER_DOCUMENT =
	"tatzeroko-org:/00DSIM000000001/005SIM000000001/2/Order__c";

const field = (
	name: string,
	type: string,
	extra: Partial<SnapshotField> = {},
): SnapshotField => ({
	name,
	type,
	offset: 0,
	position: { line: 0, column: 0 },
	...extra,
});

const SNAPSHOT: SchemaSnapshot = {
	origin: {
		orgId: "00DSIM000000001",
		userId: "005SIM000000001",
		capturedAt: "2026-12-08T02:00:00Z",
		isComplete: true,
		missingObjects: [],
		file: SNAPSHOT_FILE,
		generation: 2,
	},
	objects: [
		{
			name: "Order__c",
			fields: [
				field("Id", "id"),
				field("Total__c", "double"),
				field("Notes__c", "double", { offset: 40 }),
				field("OrgOnly__c", "date", { offset: 80 }),
				field("Count__c", "int"),
				field("Data__c", "complexvalue"),
				field("Widget__c", "reference", {
					referenceTo: ["Widget__c"],
					relationshipName: "Widget__r",
				}),
				field("Account__c", "reference", {
					referenceTo: ["Account"],
					relationshipName: "Account__r",
				}),
				field("WhatId", "reference", {
					referenceTo: ["Account", "Contact"],
					relationshipName: "What",
				}),
				field("What__c", "reference", {
					referenceTo: ["Account", "Contact"],
					relationshipName: "What__r",
				}),
			],
		},
		{
			name: "Line__c",
			fields: [
				field("Order__c", "reference", {
					referenceTo: ["Order__c"],
					relationshipName: "Order__r",
				}),
			],
		},
		{
			name: "Widget__c",
			fields: [field("Name", "string")],
			childRelationships: [
				{ name: "Orders__r", childObject: "Order__c", field: "Widget__c" },
				{ name: "Lines", childObject: "Line__c", field: "Order__c" },
			],
		},
		{
			name: "Contact",
			fields: [
				field("AccountId", "reference", {
					referenceTo: ["Account"],
					relationshipName: "Account",
				}),
			],
		},
	],
};

const xmlField = (name: string, type: string, extra = "") =>
	`<CustomField><fullName>${name}</fullName><type>${type}</type>${extra}</CustomField>`;

const BOUND = "/w/app/classes/Probe.cls";
const OTHER = "/v/app/classes/Probe.cls";

function workspace() {
	const ws = createWorkspace();
	ws.setModel(
		new WorkspaceModel(
			["/w", "/v"].map((root) =>
				parseProject(
					`${root}/sfdx-project.json`,
					'{"packageDirectories":[{"path":"app"}]}',
				),
			),
		),
	);
	const objects = "/w/app/objects/Order__c/fields";
	ws.update(
		`${objects}/Total__c.field-meta.xml`,
		xmlField("Total__c", "Number"),
	);
	ws.update(`${objects}/Notes__c.field-meta.xml`, xmlField("Notes__c", "Text"));
	ws.update(
		`${objects}/LocalOnly__c.field-meta.xml`,
		xmlField("LocalOnly__c", "Checkbox"),
	);
	ws.update(
		"/w/.sfdx/tools/sobjects/customObjects/Order__c.cls",
		"global class Order__c {\n    global Integer SfdxOnly__c;\n}",
	);
	ws.setSchemaSnapshot("/w", SNAPSHOT);
	return ws;
}

const typeOf = (
	ws: HostWorkspace,
	object: string,
	name: string,
	from = BOUND,
) => ws.sobjects.fieldType(object, name, from);

describe("org schema snapshot: precedence", () => {
	it("keeps local metadata over the org, field by field", () => {
		const ws = workspace();
		expect(typeOf(ws, "Order__c", "Total__c")).toBe("Decimal");
		expect(ws.sobjects.field("Order__c", "Total__c", BOUND)?.type).toBe(
			"Number",
		);
		expect(
			ws.sobjects.field("Order__c", "Total__c", BOUND)?.origin,
		).toBeUndefined();
		expect(typeOf(ws, "Order__c", "Notes__c")).toBe("String");
		expect(typeOf(ws, "Order__c", "LocalOnly__c")).toBe("Boolean");
	});

	it("adds fields only the org has, with their origin", () => {
		const ws = workspace();
		const orgOnly = ws.sobjects.field("Order__c", "OrgOnly__c", BOUND);
		expect(orgOnly).toMatchObject({
			name: "OrgOnly__c",
			apexType: "Date",
			file: ORDER_DOCUMENT,
			origin: { orgId: "00DSIM000000001", userId: "005SIM000000001" },
		});
		expect(typeOf(ws, "Order__c", "Count__c")).toBe("Integer");
	});

	it("gives no type for a describe type it does not know", () => {
		const ws = workspace();
		expect(ws.sobjects.field("Order__c", "Data__c", BOUND)).toBeDefined();
		expect(typeOf(ws, "Order__c", "Data__c")).toBeUndefined();
	});

	it("says nothing of a field the snapshot lacks: it may be hidden from the user", () => {
		const ws = workspace();
		expect(ws.sobjects.field("Order__c", "Deleted__c", BOUND)).toBeUndefined();
		expect(ws.sobjects.object("Hidden__c", BOUND)).toBeUndefined();
	});

	it("replaces the project's .sfdx describes while it has a snapshot", () => {
		const ws = workspace();
		expect(ws.sobjects.field("Order__c", "SfdxOnly__c", BOUND)).toBeUndefined();
		ws.setSchemaSnapshot("/w", undefined);
		expect(typeOf(ws, "Order__c", "SfdxOnly__c")).toBe("Integer");
		expect(ws.sobjects.field("Order__c", "OrgOnly__c", BOUND)).toBeUndefined();
	});
});

describe("org schema snapshot: relationships", () => {
	it("types a parent relationship as the one object it names", () => {
		const ws = workspace();
		expect(typeOf(ws, "Order__c", "Widget__r")).toBe("Widget__c");
		expect(typeOf(ws, "Order__c", "Account__r")).toBe("Account");
		expect(typeOf(ws, "Contact", "Account")).toBe("Account");
		expect(typeOf(ws, "Contact", "AccountId")).toBe("Id");
	});

	it("gives a polymorphic relationship no type", () => {
		const ws = workspace();
		expect(typeOf(ws, "Order__c", "What__c")).toBe("Id");
		expect(
			ws.sobjects.field("Order__c", "What__r", BOUND)?.referenceTo,
		).toBeUndefined();
		expect(typeOf(ws, "Order__c", "What__r")).toBe("SObject");
		expect(typeOf(ws, "Order__c", "WhatId")).toBe("Id");
		expect(typeOf(ws, "Order__c", "What")).toBeUndefined();
	});

	it("follows a child relationship the parent's describe names", () => {
		const ws = workspace();
		expect(typeOf(ws, "Widget__c", "Orders__r")).toBe("List<Order__c>");
		expect(ws.sobjects.childRelationshipNames("Widget__c", BOUND)).toEqual([
			"Orders__r",
		]);
	});
});

describe("org schema snapshot: isolation", () => {
	it("is seen only by the project bound to it", () => {
		const ws = workspace();
		expect(ws.sobjects.field("Order__c", "OrgOnly__c", OTHER)).toBeUndefined();
		expect(ws.sobjects.object("Widget__c", OTHER)).toBeUndefined();
		expect(ws.sobjects.objectNames(OTHER)).toEqual([]);
		expect(ws.sobjects.objectNames(BOUND)).toEqual([
			"Contact",
			"Line__c",
			"Order__c",
			"Widget__c",
		]);
	});

	it("lists no org object, org field or generated SObject class among workspace symbols", () => {
		const ws = workspace();
		ws.update(BOUND, "public class Probe { Order__c order; }");
		expect(ws.sobjects.field("Order__c", "OrgOnly__c", BOUND)).toBeDefined();
		const apex = ws.apex;
		if (!apex) {
			throw new Error("no Apex engine");
		}
		const listed = (query: string) =>
			apex
				.workspaceSymbols(query, 256)
				.items.map(({ name, file }) => `${name} ${file}`);
		expect(listed("")).toEqual([`Probe ${BOUND}`, `order ${BOUND}`]);
		for (const query of ["Order__c", "OrgOnly", "SfdxOnly", "Widget", "What"]) {
			expect(listed(query), query).toEqual([]);
		}
	});

	it("replaces a project's snapshot as a whole", () => {
		const ws = workspace();
		ws.setSchemaSnapshot("/w", {
			origin: { ...SNAPSHOT.origin, userId: "005SIM000000002" },
			objects: [{ name: "Order__c", fields: [field("Other__c", "string")] }],
		});
		expect(ws.sobjects.field("Order__c", "OrgOnly__c", BOUND)).toBeUndefined();
		expect(
			ws.sobjects.field("Order__c", "Other__c", BOUND)?.origin?.userId,
		).toBe("005SIM000000002");
	});
});

describe("org schema snapshot: answers", () => {
	it("resolves, completes and navigates fields only the org has", () => {
		const ws = workspace();
		const text =
			"public class Probe { void m(Order__c o) { Date d = o.OrgOnly__c; } }";
		ws.update(BOUND, text);
		const offset = text.indexOf("OrgOnly__c");
		const definitions = ws.definitions(BOUND, text, offset);
		expect(definitions).toMatchObject([{ file: ORDER_DOCUMENT }]);
		// The span is the field's name in the document the editor will open.
		const order = SNAPSHOT.objects.find(({ name }) => name === "Order__c");
		const document = order && renderSnapshotObject(order, SNAPSHOT.origin);
		const [{ offset: start, length }] = definitions;
		expect(document?.text.slice(start, start + length)).toBe("OrgOnly__c");
		const completion = ws.apexCompletion(BOUND, text, text.indexOf("o.") + 2);
		expect(completion?.items.map(({ label }) => label)).toContain("OrgOnly__c");
	});

	it("navigates and describes a field read on a single-row query", () => {
		const ws = workspace();
		const text =
			"public class Probe { void m() { Date d = [SELECT Id FROM Order__c LIMIT 1].OrgOnly__c; } }";
		ws.update(BOUND, text);
		const offset = text.indexOf("OrgOnly__c");
		expect(ws.definitions(BOUND, text, offset)).toMatchObject([
			{ file: ORDER_DOCUMENT },
		]);
		expect(ws.apexHover(BOUND, text, offset)).toBe(
			"`Order__c.OrgOnly__c`: Date\n\nFrom the schema org `00DSIM000000001` showed user `005SIM000000001`, captured 2026-12-08T02:00:00Z.",
		);
	});
});

describe("org schema snapshot: provenance", () => {
	const text =
		"public class Probe { void m(Order__c o) { Object a = o.OrgOnly__c; Object b = o.Total__c; List<Order__c> q = [SELECT OrgOnly__c, Total__c FROM Order__c]; } }";

	const hoverAt = (ws: HostWorkspace, needle: string, occurrence = 0) => {
		let offset = -1;
		for (let i = 0; i <= occurrence; i++) {
			offset = text.indexOf(needle, offset + 1);
		}
		return ws.apexHover(BOUND, text, offset + 1);
	};

	it("says in hover which org and user a field came from, in Apex and SOQL", () => {
		const ws = workspace();
		ws.update(BOUND, text);
		const origin =
			"From the schema org `00DSIM000000001` showed user `005SIM000000001`, captured 2026-12-08T02:00:00Z.";
		expect(hoverAt(ws, "OrgOnly__c")).toBe(
			`\`Order__c.OrgOnly__c\`: Date\n\n${origin}`,
		);
		expect(hoverAt(ws, "OrgOnly__c", 1)).toBe(
			`\`Order__c.OrgOnly__c\`: Date\n\n${origin}`,
		);
	});

	it("leaves hover on workspace fields in Apex to Salesforce, and adds no origin in SOQL", () => {
		const ws = workspace();
		ws.update(BOUND, text);
		expect(hoverAt(ws, "Total__c")).toBeUndefined();
		expect(hoverAt(ws, "Total__c", 1)).toBe("`Order__c.Total__c`: Number");
	});

	it("marks an incomplete snapshot and a failed last sync", () => {
		const ws = workspace();
		ws.setSchemaSnapshot("/w", {
			...SNAPSHOT,
			origin: { ...SNAPSHOT.origin, isComplete: false, lastError: "rate" },
		});
		ws.update(BOUND, text);
		expect(hoverAt(ws, "OrgOnly__c")).toContain(
			"captured 2026-12-08T02:00:00Z (incomplete; last sync failed (rate)).",
		);
	});

	it("lists a relationship once, and marks fields from the org in completion", () => {
		const ws = workspace();
		const source = "public class Probe { void m(Order__c o) { o. } }";
		ws.update(BOUND, source);
		const items =
			ws.apexCompletion(BOUND, source, source.indexOf("o.") + 2)?.items ?? [];
		expect(items.filter(({ label }) => label === "Widget__r")).toHaveLength(1);
		expect(items.find(({ label }) => label === "OrgOnly__c")?.detail).toBe(
			"Date (org schema)",
		);
		expect(items.find(({ label }) => label === "Total__c")?.detail).toBe(
			"Number",
		);
		expect(items.find(({ label }) => label === "Data__c")?.detail).toBe(
			"(org schema)",
		);
	});
});
