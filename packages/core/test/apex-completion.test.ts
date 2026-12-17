import { describe, expect, it } from "vitest";
import {
	extractApexFacts,
	parseProject,
	SemanticWorkspace,
	SymbolPool,
	WorkspaceModel,
} from "../src";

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
	"/w/app/classes/SoftCredit.cls":
		"public class SoftCredit { public Integer contactRoleHashCode() { return 0; } }",
	"/w/app/classes/Base.cls": `public virtual class Base {
	public Integer baseCount;
	protected String guarded;
	private String secret;
	public static Integer created;
	public virtual Integer total() { return 0; }
	public static Base make() { return null; }
}`,
	"/w/app/classes/Child.cls": `public class Child extends Base {
	public String name;
	public Child() {}
	public Integer total(Integer extra) { return extra; }
	public static void helper() {}
	public class Inner {
		public Integer depth;
		void inside() { INNER }
	}
	void instance() { INSTANCE }
	static void shared() { STATIC }
	static { INITIALIZER }
}`,
	"/w/app/classes/Other.cls":
		"public class Other { private Integer hidden; public Integer shown; }",
	"/w/app/classes/Color.cls": "public enum Color { RED, GREEN }",
	// Another namespace's global members only are reachable from /w.
	"/x/src/classes/Widget.cls":
		"global class Widget { global Integer size; public Integer internal; }",
	// Another org's class of the asker's namespace: not reachable.
	"/y/src/classes/Ghost.cls": "public class Ghost { public Integer boo; }",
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

describe("completion in malformed Apex", () => {
	it.each([
		[
			"an unclosed if inside a loop",
			`public class CreditController {
	void check() {
		for (SoftCredit sc : softCredits) {
			if (sc.|`,
		],
		[
			"an unclosed call inside nested blocks",
			`public class CreditController {
	void check() {
		for (SoftCredit sc : softCredits) {
			if (ready) { consume(sc.|`,
		],
	])("keeps nested type facts after %s", (_name, prefix) => {
		const file = "/w/app/classes/CreditController.cls";
		const text = `${prefix}
	public void afterCheck() {}
	public void anotherMember() {}
	public class SoftCredit {
		public ContactRole contactRole;
		public Decimal fullCredit;
		public Decimal partial;
	}
}
`;
		const offset = text.indexOf("|");
		const source = text.replace("|", "");
		workspace.update(file, source);
		const facts = extractApexFacts(source, new SymbolPool());
		const controller = facts.types.find(
			({ name }) => name === "CreditController",
		);
		const labels = workspace
			.apexCompletion(file, source, offset)
			?.items.map(({ label }) => label);

		expect(controller?.members.map(({ name }) => name)).toContain("afterCheck");
		expect(
			facts.types.some(
				({ name, outer }) =>
					name === "SoftCredit" && outer === "CreditController",
			),
		).toBe(true);
		expect(labels).toEqual(
			expect.arrayContaining(["contactRole", "fullCredit", "partial"]),
		);
		expect(labels).not.toContain("contactRoleHashCode");
	});
});

/** Labels at the `MARK` placeholder of `Child.cls`, replaced by `marked`. */
function labelsInChild(mark: string, marked: string) {
	const file = "/w/app/classes/Child.cls";
	const text = FILES[file].replace(mark, marked);
	const offset = text.indexOf("|");
	const source = text.replace("|", "");
	workspace.update(file, source);
	const result = workspace.apexCompletion(file, source, offset);
	workspace.update(file, FILES[file]);
	return result?.items.map(({ label }) => label);
}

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

	it("offers Apex names for a value, an Apex class's arguments or a call's", () => {
		for (const body of [
			"Order__c o = new Order__c(Total__c = |);",
			"Svc s = new Svc(|);",
			"label.substring(|);",
		]) {
			expect(complete(body)).toMatchObject({
				context: "apex-name",
				labels: expect.arrayContaining(["label", "limitTo"]),
			});
		}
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

	it("lists members of a bind's receiver as in Apex, none of a platform type", () => {
		expect(
			complete(
				"List<Order__c> r = [SELECT Id FROM Order__c WHERE Name = :label.|];",
			),
		).toBeUndefined();
		expect(
			complete(
				"Child c; List<Order__c> r = [SELECT Id FROM Order__c WHERE Name = :c.|];",
			)?.labels,
		).toEqual(["baseCount", "name", "total"]);
	});
});

describe("Apex names", () => {
	it("lists variables, members of the enclosing type and the types the file can name", () => {
		const names = labels("Integer n = 1; |");
		expect(names).toEqual(
			expect.arrayContaining([
				"n",
				"limitTo",
				"label",
				"m",
				"Base",
				"Child",
				"Color",
				"Other",
				"Probe",
				"Svc",
			]),
		);
		// Not the classes of projects this one does not depend on, which
		// resolution still finds: another namespace's, another org's.
		expect(names).not.toContain("xns.Widget");
		expect(names).not.toContain("Ghost");
		expect(complete("Integer n = |")?.context).toBe("apex-name");
	});

	it("lists inherited, protected and static members inside a subclass, not private ones", () => {
		const names = labelsInChild("INSTANCE", "|");
		expect(names).toEqual(
			expect.arrayContaining([
				"name",
				"baseCount",
				"guarded",
				"total",
				"helper",
				"created",
				"make",
				"instance",
				"shared",
				"Inner",
			]),
		);
		expect(names).not.toContain("secret");
	});

	it("lists only static members in a static method or block", () => {
		for (const mark of ["STATIC", "INITIALIZER"]) {
			const names = labelsInChild(mark, "|");
			expect(names).toEqual(
				expect.arrayContaining(["helper", "created", "make", "shared"]),
			);
			expect(names).not.toContain("name");
			expect(names).not.toContain("total");
		}
	});

	it("lists an inner class's own members and the outer class's static ones only", () => {
		const names = labelsInChild("INNER", "|");
		expect(names).toEqual(
			expect.arrayContaining(["depth", "inside", "helper", "created"]),
		);
		expect(names).not.toContain("name");
		expect(names).not.toContain("instance");
	});

	it("lists types only after new", () => {
		expect(complete("Base b = new |")).toMatchObject({
			context: "apex-type",
			labels: expect.arrayContaining(["Base", "Child", "Svc"]),
		});
		const typed = complete("Base b = new Ch|");
		expect(typed?.typed).toBe("Ch");
		expect(typed?.labels).not.toContain("label");
	});

	it("offers nothing where an expression has just ended", () => {
		expect(complete("Integer n = limitTo|")?.context).toBe("apex-name");
		expect(complete("m()|")).toBeUndefined();
		expect(complete("Integer n = 1 |")).toBeUndefined();
	});
});

describe("Apex names in field initializers", () => {
	/** Completion at `|` in the members of a class. */
	const inMembers = (members: string) => {
		const text = `public class Init {\n\tstatic Integer seed = 1;\n\tInteger count;\n\tvoid run() {}\n\t${members}\n}`;
		const offset = text.indexOf("|");
		const source = text.replace("|", "");
		const file = "/w/app/classes/Init.cls";
		workspace.update(file, source);
		const result = workspace.apexCompletion(file, source, offset);
		workspace.update(file, "");
		return (
			result && {
				context: result.context,
				labels: result.items.map(({ label }) => label),
			}
		);
	};

	it("lists the names an initializer can use, static ones in a static field", () => {
		const statics = inMembers("static final Integer LIMIT_TO = |;")?.labels;
		expect(statics).toEqual(expect.arrayContaining(["seed", "Child"]));
		expect(statics).not.toContain("count");
		expect(statics).not.toContain("run");
		expect(inMembers("Integer total = |;")?.labels).toEqual(
			expect.arrayContaining(["count", "run", "seed"]),
		);
	});

	it("completes a name being typed, also without the `;`", () => {
		expect(inMembers("static Integer n = se|;")).toMatchObject({
			context: "apex-name",
		});
		expect(inMembers("static Integer n = se|")?.labels).toContain("seed");
	});

	it("offers nothing after the field's `;` or after a literal", () => {
		expect(inMembers("static Integer n = 1;|")).toBeUndefined();
		expect(inMembers("static Integer n = 1|;")).toBeUndefined();
	});
});

describe("Apex members", () => {
	it("lists an instance's accessible members, overloads once, statics not", () => {
		const result = complete("Child c; c.|");
		expect(result?.context).toBe("apex-member");
		expect(result?.labels).toEqual(["baseCount", "name", "total"]);
		const source = "public class Probe { void m() { Child c; c. } }";
		workspace.update(PROBE, source);
		expect(
			workspace
				.apexCompletion(PROBE, source, source.indexOf("c. ") + 2)
				?.items.find(({ label }) => label === "total")?.detail,
		).toBe("Integer total(Integer extra) (+1 overload)");
	});

	it("lists a type's static members and inner types", () => {
		expect(labels("Child.|")).toEqual(["created", "helper", "Inner", "make"]);
		expect(labels("Color.|")).toEqual(["GREEN", "RED"]);
	});

	it("lists members in a field initializer", () => {
		const source = "public class Probe { static Integer n = Child. ; }";
		workspace.update(PROBE, source);
		expect(
			workspace
				.apexCompletion(PROBE, source, source.indexOf("Child.") + 6)
				?.items.map(({ label }) => label),
		).toEqual(["created", "helper", "Inner", "make"]);
	});

	it("replaces the member being typed, in unfinished code", () => {
		expect(complete("Child c; c.na|")).toMatchObject({
			typed: "na",
			labels: ["baseCount", "name", "total"],
		});
		expect(complete("Child c; if (c.|")?.labels).toContain("name");
	});

	it("lists another namespace's global members only, once its type is written", () => {
		expect(labels("xns.Widget w; w.|")).toEqual(["size"]);
	});

	it("lists an SObject's fields and relationships from metadata", () => {
		expect(labels("Order__c o; o.|")).toEqual([
			"Buyer__c",
			"Buyer__r",
			"Total__c",
		]);
		expect(labels("Order__c o; o.Buyer__r.|")).toEqual(["Tier__c"]);
	});

	it("offers nothing for platform types, collections and unknown receivers", () => {
		expect(complete("label.|")).toBeUndefined();
		expect(complete("List<Child> cs; cs.|")).toBeUndefined();
		expect(complete("unknown.|")).toBeUndefined();
	});
});

describe("elsewhere", () => {
	it("offers nothing in comments and strings", () => {
		expect(complete("// [SELECT | FROM Order__c]")).toBeUndefined();
		expect(complete("String q = '[SELECT | FROM Order__c]';")).toBeUndefined();
	});
});

describe("with the position's syntax given", () => {
	/** The source and offset of `body` in `Probe`, indexed. */
	const probe = (body: string) => {
		const text = `public class Probe {\n\tvoid m(Decimal limitTo, String label) {\n\t\t${body}\n\t}\n}`;
		const offset = text.indexOf("|");
		const source = text.replace("|", "");
		workspace.update(PROBE, source);
		return { source, offset };
	};

	it("answers from the given syntax, not its own reading", () => {
		const { source, offset } = probe("Order__c o; o.|");
		const own = workspace.apexCompletion(PROBE, source, offset);
		expect(own?.context).toBe("apex-member");
		expect(
			workspace.apexCompletion(PROBE, source, offset, {
				completion: { kind: "none" },
				isInBind: false,
			}),
		).toBeUndefined();
	});

	it("gives no answer when a given range does not fall on its tokens", () => {
		const { source, offset } = probe("Order__c order; order.|");
		const receiver = source.lastIndexOf("order.");
		const answer = (range: readonly [number, number]) =>
			workspace.apexCompletion(PROBE, source, offset, {
				completion: { kind: "member", receiver: range },
				isInBind: false,
			});
		expect(answer([receiver, receiver + 5])?.items.length).toBeGreaterThan(0);
		// Ends inside `order`, not where a token ends.
		expect(answer([receiver, receiver + 2])).toBeUndefined();
	});
});
