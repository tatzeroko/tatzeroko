import { describe, expect, it } from "vitest";
import { parseProject, SemanticWorkspace, WorkspaceModel } from "../src";
import { ApexTypeMapper } from "../src/typings/apex-types";

const project = (root: string, manifest: object) =>
	parseProject(`${root}/sfdx-project.json`, JSON.stringify(manifest));

/** `/a` declares a dependency on `/b`'s package unless told not to. */
const model = ({ aDependsOnB = true } = {}) =>
	new WorkspaceModel([
		project("/a", {
			packageDirectories: [
				{
					path: "app",
					package: "App",
					dependencies: aDependsOnB ? [{ package: "Base" }] : [],
				},
			],
		}),
		project("/b", { packageDirectories: [{ path: "src", package: "Base" }] }),
	]);

const field = (name: string, type: string, extra = "") =>
	`<CustomField><fullName>${name}</fullName>${extra}<type>${type}</type></CustomField>`;

/** A roll-up summary on `Parent__c`, as metadata writes one. */
const rollUp = (
	name: string,
	operation: string | undefined,
	summarized?: string,
) =>
	field(
		name,
		"Summary",
		`${summarized ? `<summarizedField>${summarized}</summarizedField>` : ""}<summaryForeignKey>Child__c.Parent__c</summaryForeignKey>${operation ? `<summaryOperation>${operation}</summaryOperation>` : ""}`,
	);

const PARENT = "/a/app/objects/Parent__c";
const CHILD = "/a/app/objects/Child__c";
const FROM_A = "/a/app/classes/X.cls";

/** The workspace's Apex and TypeScript type for each field of `Parent__c`. */
function typesOf(files: Record<string, string>, workspaceModel = model()) {
	const ws = new SemanticWorkspace();
	ws.setModel(workspaceModel);
	for (const [file, text] of Object.entries(files)) ws.update(file, text);

	const mapper = new ApexTypeMapper(ws.apex, ws.sobjects);
	mapper.map("Parent__c", FROM_A);
	const shape = mapper.allShapes().find(({ name }) => name === "Parent__c");
	const fieldNames = Object.keys(files)
		.filter((file) => file.startsWith(`${PARENT}/fields/`))
		.map((file) => file.replace(/^.*\/(\w+)\.field-meta\.xml$/, "$1"));
	return Object.fromEntries(
		fieldNames.map((name) => [
			name,
			[
				ws.sobjects.fieldType("Parent__c", name, FROM_A),
				shape?.fields.find((shapeField) => shapeField.name === name)?.type,
			],
		]),
	);
}

const children = {
	[`${CHILD}/fields/Parent__c.field-meta.xml`]: field(
		"Parent__c",
		"MasterDetail",
		"<referenceTo>Parent__c</referenceTo>",
	),
	[`${CHILD}/fields/Due__c.field-meta.xml`]: field("Due__c", "Date"),
	[`${CHILD}/fields/Seen__c.field-meta.xml`]: field("Seen__c", "DateTime"),
	[`${CHILD}/fields/Size__c.field-meta.xml`]: field("Size__c", "Number"),
	[`${CHILD}/fields/Price__c.field-meta.xml`]: field("Price__c", "Currency"),
	[`${CHILD}/fields/Share__c.field-meta.xml`]: field("Share__c", "Percent"),
	[`${CHILD}/fields/Note__c.field-meta.xml`]: field("Note__c", "Text"),
};

describe("roll-up summary types", () => {
	it("accepts an authoritative type resolver", () => {
		const ws = new SemanticWorkspace();
		ws.setModel(model());
		ws.update("/b/src/classes/Shared.cls", "public class Shared {}");
		ws.update("/a/app/classes/X.cls", "public class X {}");

		const mapper = new ApexTypeMapper(ws.apex, ws.sobjects, () => []);

		expect(mapper.map("Shared", FROM_A)).toBe("any");
	});

	it("types COUNT and SUM as numbers, and MIN and MAX as what they summarise", () => {
		expect(
			typesOf({
				...children,
				[`${PARENT}/fields/Count__c.field-meta.xml`]: rollUp(
					"Count__c",
					"count",
				),
				[`${PARENT}/fields/Sum__c.field-meta.xml`]: rollUp(
					"Sum__c",
					"sum",
					"Child__c.Price__c",
				),
				[`${PARENT}/fields/LastDue__c.field-meta.xml`]: rollUp(
					"LastDue__c",
					"max",
					"Child__c.Due__c",
				),
				[`${PARENT}/fields/FirstSeen__c.field-meta.xml`]: rollUp(
					"FirstSeen__c",
					"MIN",
					"child__c.seen__c",
				),
				[`${PARENT}/fields/Smallest__c.field-meta.xml`]: rollUp(
					"Smallest__c",
					"min",
					"Child__c.Size__c",
				),
				[`${PARENT}/fields/TopShare__c.field-meta.xml`]: rollUp(
					"TopShare__c",
					"max",
					"Child__c.Share__c",
				),
			}),
		).toEqual({
			Count__c: ["Decimal", "number"],
			Sum__c: ["Decimal", "number"],
			LastDue__c: ["Date", "string"],
			FirstSeen__c: ["Datetime", "string"],
			Smallest__c: ["Decimal", "number"],
			TopShare__c: ["Decimal", "number"],
		});
	});

	it("gives no type where the metadata does not decide one", () => {
		expect(
			typesOf({
				...children,
				// Summarised field missing, malformed, of a type MIN and MAX do not
				// take, or itself a roll-up; operation missing or unknown.
				[`${PARENT}/fields/Missing__c.field-meta.xml`]: rollUp(
					"Missing__c",
					"max",
					"Child__c.Gone__c",
				),
				[`${PARENT}/fields/Malformed__c.field-meta.xml`]: rollUp(
					"Malformed__c",
					"max",
					"Due__c",
				),
				[`${PARENT}/fields/NoField__c.field-meta.xml`]: rollUp(
					"NoField__c",
					"min",
				),
				[`${PARENT}/fields/Text__c.field-meta.xml`]: rollUp(
					"Text__c",
					"max",
					"Child__c.Note__c",
				),
				[`${PARENT}/fields/NoOperation__c.field-meta.xml`]: rollUp(
					"NoOperation__c",
					undefined,
					"Child__c.Due__c",
				),
				[`${PARENT}/fields/Average__c.field-meta.xml`]: rollUp(
					"Average__c",
					"avg",
					"Child__c.Size__c",
				),
				[`${CHILD}/fields/Inner__c.field-meta.xml`]: rollUp(
					"Inner__c",
					"max",
					"Grandchild__c.Due__c",
				),
				[`${PARENT}/fields/OfRollUp__c.field-meta.xml`]: rollUp(
					"OfRollUp__c",
					"max",
					"Child__c.Inner__c",
				),
			}),
		).toEqual({
			Missing__c: [undefined, "unknown"],
			Malformed__c: [undefined, "unknown"],
			NoField__c: [undefined, "unknown"],
			Text__c: [undefined, "unknown"],
			NoOperation__c: [undefined, "unknown"],
			Average__c: [undefined, "unknown"],
			OfRollUp__c: [undefined, "unknown"],
		});
	});

	it("reads a described summarised field, and follows changes to it", () => {
		const files = {
			[`${PARENT}/fields/LastClose__c.field-meta.xml`]: rollUp(
				"LastClose__c",
				"max",
				"Opportunity.CloseDate",
			),
			"/a/.sfdx/tools/sobjects/standardObjects/Opportunity.cls":
				"global class Opportunity {\n    global Date CloseDate;\n}",
		};
		expect(typesOf(files)).toEqual({ LastClose__c: ["Date", "string"] });

		const ws = new SemanticWorkspace();
		ws.setModel(model());
		for (const [file, text] of Object.entries(children)) ws.update(file, text);
		ws.update(
			`${PARENT}/fields/Last__c.field-meta.xml`,
			rollUp("Last__c", "max", "Child__c.Due__c"),
		);
		expect(ws.sobjects.fieldType("Parent__c", "Last__c", FROM_A)).toBe("Date");
		ws.update(
			`${CHILD}/fields/Due__c.field-meta.xml`,
			field("Due__c", "DateTime"),
		);
		expect(ws.sobjects.fieldType("Parent__c", "Last__c", FROM_A)).toBe(
			"Datetime",
		);
		ws.remove(`${CHILD}/fields/Due__c.field-meta.xml`);
		expect(ws.sobjects.fieldType("Parent__c", "Last__c", FROM_A)).toBe(
			undefined,
		);
	});

	it("resolves the summarised field only where the roll-up's project sees it", () => {
		const files = {
			[`${PARENT}/fields/LastDue__c.field-meta.xml`]: rollUp(
				"LastDue__c",
				"max",
				"Remote__c.Due__c",
			),
			"/b/src/objects/Remote__c/fields/Due__c.field-meta.xml": field(
				"Due__c",
				"Date",
			),
		};
		// `/a` declares `/b`: the child's field is its type.
		expect(typesOf(files)).toEqual({ LastDue__c: ["Date", "string"] });
		// Without the dependency, `/b`'s field is not `/a`'s to use.
		expect(typesOf(files, model({ aDependsOnB: false }))).toEqual({
			LastDue__c: [undefined, "unknown"],
		});
	});
});
