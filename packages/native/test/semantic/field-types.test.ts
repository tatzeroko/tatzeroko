import { expect, it } from "vitest";
import { parseProject, WorkspaceModel } from "../../../core/src";
import { createWorkspace } from "./host";

const FROM = "/p/app/classes/Probe.cls";
const FIELD = "/p/app/objects/Thing__c/fields/F__c.field-meta.xml";

/** Metadata field types, each with any element its declaration needs. */
const METADATA_TYPES: ReadonlyArray<[string, string?]> = [
	["Text"],
	["TextArea"],
	["LongTextArea"],
	["Html"],
	["Email"],
	["Phone"],
	["Url"],
	["Picklist"],
	["MultiselectPicklist"],
	["EncryptedText"],
	["AutoNumber"],
	["Checkbox"],
	["Currency"],
	["Number"],
	["Percent"],
	["Date"],
	["DateTime"],
	["Time"],
	["Location"],
	["Lookup", "<referenceTo>Account</referenceTo>"],
	["MasterDetail", "<referenceTo>Account</referenceTo>"],
	["Hierarchy"],
	["MetadataRelationship"],
];

/** One overload of `f` for each Apex type a field can have. */
const OVERLOADS = [
	"String",
	"Boolean",
	"Decimal",
	"Date",
	"Datetime",
	"Time",
	"Id",
	"Location",
]
	.map((type) => `void f(${type} a) {}`)
	.join(" ");

/** The parameter types of the overloads of `f` a call with `argument` resolves to. */
const overloadFor = (
	ws: ReturnType<typeof createWorkspace>,
	parameters: string,
	argument: string,
) => {
	const text = `class Probe { ${OVERLOADS} void m(${parameters}) { f(${argument}); } }`;
	ws.update(FROM, text);
	const names = ws.apex?.namesAt(FROM, text, text.lastIndexOf("f(")).names;
	return names?.map((name) =>
		name.kind === "declared"
			? /^f\((\w+)/.exec(text.slice(name.offset))?.[1]
			: name.kind,
	);
};

// The field views (`SObjectIndex.fieldType`) and the engine's resolver map
// metadata types to Apex types separately. A field of each type must choose
// the overload a value of the type the views give it chooses.
it("gives a field the Apex type its metadata type maps to, in both mappings", () => {
	for (const [type, extra = ""] of METADATA_TYPES) {
		const ws = createWorkspace();
		ws.setModel(
			new WorkspaceModel([
				parseProject(
					"/p/sfdx-project.json",
					JSON.stringify({ packageDirectories: [{ path: "app" }] }),
				),
			]),
		);
		ws.update(
			FIELD,
			`<CustomField><fullName>F__c</fullName>${extra}<type>${type}</type></CustomField>`,
		);
		const apexType = ws.sobjects.fieldType("Thing__c", "F__c", FROM);
		expect(apexType, type).toBeDefined();

		const ofType = overloadFor(ws, `${apexType} v`, "v");
		expect(ofType, `${type} as ${apexType}`).toEqual([apexType]);
		expect(overloadFor(ws, "Thing__c o", "o.F__c"), type).toEqual(ofType);
	}
});
