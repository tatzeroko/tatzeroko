import { describe, expect, it } from "vitest";
import { parseProject, SemanticWorkspace, WorkspaceModel } from "../src";

// Completion in Apex where Tatzeroko answers it: SOQL objects and fields
// along relationship paths, field names of `new SObject(`, and variables in
// binds. Items come from metadata the asking file's project can see; where
// metadata does not decide them, the answer says what is unknown rather
// than offering anything.

const field = (name: string, type: string, extra = "") =>
	`<CustomField><fullName>${name}</fullName><type>${type}</type>${extra}</CustomField>`;
const lookup = (name: string, to: string, relationship: string) =>
	field(
		name,
		"Lookup",
		`<referenceTo>${to}</referenceTo><relationshipName>${relationship}</relationshipName>`,
	);

const FILES: Record<string, string> = {
	"/w/app/objects/Account/Account.object-meta.xml": "<CustomObject/>",
	"/w/app/objects/Account/fields/Tier__c.field-meta.xml": field(
		"Tier__c",
		"Text",
	),
	"/w/app/objects/Order__c/Order__c.object-meta.xml": "<CustomObject/>",
	"/w/app/objects/Order__c/fields/Total__c.field-meta.xml": field(
		"Total__c",
		"Currency",
	),
	"/w/app/objects/Order__c/fields/Buyer__c.field-meta.xml": lookup(
		"Buyer__c",
		"Account",
		"Orders",
	),
	"/w/app/objects/Line__c/Line__c.object-meta.xml": "<CustomObject/>",
	"/w/app/objects/Line__c/fields/Qty__c.field-meta.xml": field(
		"Qty__c",
		"Number",
	),
	"/w/app/objects/Line__c/fields/Order__c.field-meta.xml": lookup(
		"Order__c",
		"Order__c",
		"Lines",
	),
	"/w/app/classes/Svc.cls": "public class Svc { public Svc(Integer n) {} }",
	// Another org's package, by namespace: its objects are named prefixed.
	"/x/src/objects/Widget__c/Widget__c.object-meta.xml": "<CustomObject/>",
	"/x/src/objects/Widget__c/fields/Size__c.field-meta.xml": field(
		"Size__c",
		"Number",
	),
	// An unrelated project of the asker's (empty) namespace: another org.
	"/y/src/objects/Ghost__c/Ghost__c.object-meta.xml": "<CustomObject/>",
};
const PROBE = "/w/app/classes/Probe.cls";

const workspace = new SemanticWorkspace();
workspace.setModel(
	new WorkspaceModel([
		parseProject(
			"/w/sfdx-project.json",
			'{"packageDirectories":[{"path":"app"}]}',
		),
		parseProject(
			"/x/sfdx-project.json",
			'{"namespace":"xns","packageDirectories":[{"path":"src"}]}',
		),
		parseProject(
			"/y/sfdx-project.json",
			'{"packageDirectories":[{"path":"src"}]}',
		),
	]),
);
for (const [file, text] of Object.entries(FILES)) {
	workspace.update(file, text);
}

/** Completion at `|` in a method body of `Probe`. */
function complete(body: string) {
	const text = `public class Probe {\n\tvoid m(Decimal limitTo, String label) {\n\t\t${body}\n\t}\n}`;
	const offset = text.indexOf("|");
	const source = text.replace("|", "");
	workspace.update(PROBE, source);
	const result = workspace.apexCompletion(PROBE, source, offset);
	return (
		result && {
			context: result.context,
			labels: result.items.map(({ label }) => label),
			typed: source.slice(
				result.replace.offset,
				result.replace.offset + result.replace.length,
			),
			...(result.unresolved ? { unresolved: result.unresolved } : {}),
		}
	);
}
const labels = (body: string) => complete(body)?.labels;

describe("SOQL objects", () => {
	it("lists the objects the file's project can name after FROM", () => {
		expect(complete("List<SObject> r = [SELECT Id FROM |];")).toEqual({
			context: "soql-object",
			labels: ["Account", "Line__c", "Order__c", "xns__Widget__c"],
			typed: "",
		});
	});

	it("replaces the name being typed", () => {
		expect(complete("List<SObject> r = [SELECT Id FROM Ord|];")?.typed).toBe(
			"Ord",
		);
	});

	it("lists child relationships in a relationship subquery, objects in a semi-join", () => {
		expect(
			labels("List<Account> r = [SELECT Id, (SELECT Id FROM |) FROM Account];"),
		).toEqual(["Orders__r"]);
		expect(
			labels(
				"List<Order__c> r = [SELECT Id FROM Order__c WHERE Buyer__c IN (SELECT Id FROM |)];",
			),
		).toContain("Account");
	});
});

describe("SOQL fields", () => {
	it("lists the object's fields, and the relationship of each lookup", () => {
		expect(labels("List<Order__c> r = [SELECT | FROM Order__c];")).toEqual([
			"Buyer__c",
			"Buyer__r",
			"Total__c",
		]);
		expect(
			labels("List<Order__c> r = [SELECT Id FROM Order__c WHERE |];"),
		).toContain("Total__c");
		expect(
			labels("List<Order__c> r = [SELECT Id FROM Order__c ORDER BY |];"),
		).toContain("Total__c");
	});

	it("follows a relationship path", () => {
		expect(
			labels("List<Order__c> r = [SELECT Buyer__r.| FROM Order__c];"),
		).toEqual(["Tier__c"]);
		expect(
			labels("List<Line__c> r = [SELECT Order__r.Buyer__r.Ti| FROM Line__c];"),
		).toEqual(["Tier__c"]);
	});

	it("lists the child object's fields in a relationship subquery", () => {
		expect(
			labels(
				"List<Order__c> r = [SELECT Id, (SELECT | FROM Lines__r) FROM Order__c];",
			),
		).toEqual(["Order__c", "Order__r", "Qty__c"]);
	});

	it("answers while the query is still being typed", () => {
		expect(
			labels("List<Order__c> r = [SELECT Id FROM Order__c WHERE |"),
		).toContain("Total__c");
	});

	it("names what metadata does not decide instead of offering anything", () => {
		expect(complete("List<SObject> r = [SELECT | FROM Missing__c];")).toEqual({
			context: "soql-field",
			labels: [],
			typed: "",
			unresolved: "Missing__c",
		});
		expect(
			complete("List<Order__c> r = [SELECT Total__c.| FROM Order__c];")
				?.unresolved,
		).toBe("Order__c.Total__c");
		// Another org's object of the asker's namespace is not visible.
		expect(
			complete("List<SObject> r = [SELECT | FROM Ghost__c];")?.unresolved,
		).toBe("Ghost__c");
	});

	it("offers nothing where no field goes", () => {
		expect(
			complete("List<Order__c> r = [SELECT Id FROM Order__c LIMIT |];"),
		).toBeUndefined();
		expect(
			complete("List<Order__c> r = [SELECT Id FROM Order__c]|;"),
		).toBeUndefined();
	});
});

describe("fields of new SObject(", () => {
	it("lists field and relationship names where a name goes", () => {
		// `Buyer__r = account` sets the relationship, which Apex allows.
		expect(complete("Order__c o = new Order__c(|);")).toEqual({
			context: "constructor-field",
			labels: ["Buyer__c", "Buyer__r", "Total__c"],
			typed: "",
		});
		expect(labels("Order__c o = new Order__c(Total__c = 1, Bu|);")).toEqual([
			"Buyer__c",
			"Buyer__r",
			"Total__c",
		]);
	});

	it("offers nothing for a value, an Apex class or a call", () => {
		expect(
			complete("Order__c o = new Order__c(Total__c = |);"),
		).toBeUndefined();
		expect(complete("Svc s = new Svc(|);")).toBeUndefined();
		expect(complete("label.substring(|);")).toBeUndefined();
	});

	it("offers nothing for a type without metadata, which may be a platform class", () => {
		expect(complete("Contact c = new Contact(|);")).toBeUndefined();
		expect(complete("Http h = new Http(|);")).toBeUndefined();
	});
});

describe("binds", () => {
	it("lists variables in scope in a bind", () => {
		expect(
			complete(
				"Integer n = 1; List<Order__c> r = [SELECT Id FROM Order__c WHERE Total__c > :|];",
			),
		).toMatchObject({
			context: "bind",
			labels: expect.arrayContaining(["limitTo", "label", "n"]),
		});
	});

	it("leaves members of a bind's receiver to Apex completion", () => {
		expect(
			complete(
				"List<Order__c> r = [SELECT Id FROM Order__c WHERE Name = :label.|];",
			),
		).toBeUndefined();
	});
});

describe("elsewhere", () => {
	it("offers nothing in Apex outside these contexts, comments and strings", () => {
		expect(complete("Integer n = |")).toBeUndefined();
		expect(complete("label.|")).toBeUndefined();
		expect(complete("// [SELECT | FROM Order__c]")).toBeUndefined();
		expect(complete("String q = '[SELECT | FROM Order__c]';")).toBeUndefined();
	});
});
