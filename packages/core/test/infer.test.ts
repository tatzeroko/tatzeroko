import { describe, expect, it } from "vitest";
import {
	type FileResolver,
	parseProject,
	SemanticWorkspace,
	WorkspaceModel,
} from "../src";
import type { ApexReference } from "../src/index/infer";

// The contract of FileResolver, the Apex resolver, through its public
// methods: what an expression's value is, which names are in scope, which
// overload a call selects, how SObject fields and inline SOQL are typed, and
// what is left undecided. Whatever the tokens do not decide must stay
// unanswered rather than guessed.

const field = (name: string, type: string, extra = "") =>
	`<CustomField><fullName>${name}</fullName><type>${type}</type>${extra}</CustomField>`;

const FILES: Record<string, string> = {
	"/w/app/objects/Order__c/Order__c.object-meta.xml": "<CustomObject/>",
	"/w/app/objects/Order__c/fields/Total__c.field-meta.xml": field(
		"Total__c",
		"Currency",
	),
	"/w/app/objects/Order__c/fields/Parent__c.field-meta.xml": field(
		"Parent__c",
		"Lookup",
		"<referenceTo>Order__c</referenceTo><relationshipName>Kids</relationshipName>",
	),
	// A retrieved standard field often has no type.
	"/w/app/objects/Order__c/fields/Title.field-meta.xml":
		"<CustomField><fullName>Title</fullName></CustomField>",
	"/w/app/objects/Order__c/fields/ns__Code__c.field-meta.xml": field(
		"ns__Code__c",
		"Text",
	),
	"/w/app/classes/Base.cls": `public virtual class Base {
	public String id;
	public virtual Base self() { return this; }
	public void run(Integer i) {}
	public void run(String s) {}
	public void run() {}
	public static Base make() { return null; }
}`,
	"/w/app/classes/Svc.cls": `public class Svc extends Base {
	public class Row { public Order__c order; public List<Row> kids; }
	public enum Status { OPEN, DONE }
	public Status state;
	public Map<String, List<Svc>> byName;
	public static List<Row> load(Id x) { return null; }
	void inside() { super.self(); state.name(); }
}`,
	// `FROM` names an SObject, so this class must not become a query's row.
	"/w/app/classes/Shadowed.cls": `public class Shadowed {
	public String Name;
}`,
	// A static field named like an inner class (as NPSP's
	// `SfdoInstrumentationService.lastCallData`); Apex names ignore case.
	// An inaccessible field would not compete with the type.
	"/w/app/classes/Holder.cls": `public class Holder {
	public static State state;
	public class State { public String lastName; }
}`,
	// A declaration mid-retype: its constructor's `(` is still open above the
	// statement that assigns one of its fields (#221).
	"/w/app/classes/Triggerable.cls": `public class Triggerable {
	public class RecordInput { public Boolean triggerRecordNew; }
	void run(Object record) {
		RecordInput recordInput = new RecordInput(
		recordInput.triggerRecordNew = record;
	}
}`,
	"/w/app/classes/Unknown.cls": `public class Unknown extends Missing {
	void m(Svc arg) { helper(); arg.run(); nothing.run(); }
}`,
};

const PROBE = "/w/app/classes/Probe.cls";

const workspace = new SemanticWorkspace();
workspace.setModel(
	new WorkspaceModel([
		parseProject(
			"/w/sfdx-project.json",
			'{"packageDirectories":[{"path":"app"}]}',
		),
	]),
);
for (const [file, text] of Object.entries(FILES)) {
	workspace.update(file, text);
}

/** A method body of `Probe`, whose parameters and field the cases use. */
const probe = (body: string) => `public class Probe {
	private Svc field;
	void m(Svc arg, List<Svc> list, Map<String, Svc> map, Integer n) {
		${body}
	}
}`;

/** The resolver of a text with `|` at the cursor, and the cursor's token. */
function at(text: string, file = PROBE) {
	const offset = text.indexOf("|");
	const source = text.replace("|", "");
	workspace.update(file, source);
	const resolver = workspace.resolver(file, source);
	let token = 0;
	while (
		token < resolver.tokens.count &&
		resolver.tokens.start[token] !== offset
	) {
		token++;
	}
	expect(token, "a token starts at the cursor").toBeLessThan(
		resolver.tokens.count,
	);
	return { resolver, token, offset };
}

const describeReference = (reference: ApexReference) => {
	switch (reference.kind) {
		case "type":
			return `type ${reference.target.type.name}`;
		case "member": {
			const { owner, member } = reference;
			const params =
				member.kind === "method"
					? `(${member.params.map((param) => param.type).join(", ")})`
					: "";
			return `${member.kind} ${owner.type.name}.${member.name}${params}`;
		}
		case "variable":
			return `variable ${reference.use.type}`;
		case "sobjectField":
			return `field ${reference.object.type}.${reference.field}`;
	}
};

/** The type of the receiver before the member name at the cursor. */
function valueBefore(body: string): string | undefined {
	const { resolver, token } = at(probe(body));
	const value = resolver.receiverOf(token).value;
	return value && `${value.use.type}${value.isType ? " (a type)" : ""}`;
}

/** What the name at the cursor refers to. */
function referencesAt(text: string, file = PROBE): string[] {
	const { resolver, offset } = at(text, file);
	return resolver.at(offset).references.map(describeReference);
}

const references = (body: string) => referencesAt(probe(body));

/** What the name at `marked`, put in place of `needle`, refers to in a fixture file. */
function referencesInFixture(file: string, needle: string, marked: string) {
	try {
		return referencesAt(FILES[file].replace(needle, marked), file);
	} finally {
		workspace.update(file, FILES[file]);
	}
}

describe("FileResolver: the value of an expression", () => {
	it.each([
		["a parameter", "arg.|id;", "Svc"],
		["a field of the enclosing class", "field.|id;", "Svc"],
		["this", "this.field.|id;", "Svc"],
		["a method's return type", "arg.self().|id;", "Base"],
		["a chain of calls", "arg.self().self().|run();", "Base"],
		["a static method", "Base.make().|id;", "Base"],
		["a type before a static member", "Svc.|load(null);", "Svc (a type)"],
		["an index into a list", "list[0].|id;", "Svc"],
		["List.get", "list.get(0).|id;", "Svc"],
		["Map.get", "map.get('a').|id;", "Svc"],
		["Map.values", "map.values().|size();", "List<Svc>"],
		["nested collections", "arg.byName.get('x')[0].|id;", "Svc"],
		["a cast", "((Svc) thing).|id;", "Svc"],
		["new", "new Svc().|id;", "Svc"],
		["new of an inner type", "new Svc.Row().|kids;", "Svc.Row"],
		["a collection initializer", "new List<Svc>{}.|size();", "List<Svc>"],
		["a string literal", "'a'.|length();", "String"],
		["an enum value", "Svc.Status.OPEN.|name();", "Svc.Status"],
		[
			"an inner type's field through a list",
			"List<Svc.Row> rows; rows[0].kids[0].order.|Total__c;",
			"Order__c",
		],
		[
			"a declared type, not the assigned one",
			"Object o = arg; o.|id;",
			"Object",
		],
	])("%s", (_, body, expected) => {
		expect(valueBefore(body)).toBe(expected);
	});

	it("keeps a type as written in the file that declares it", () => {
		const { resolver, token } = at(probe("arg.state.|name();"));
		expect(resolver.receiverOf(token).value?.use).toEqual({
			type: "Status",
			file: "/w/app/classes/Svc.cls",
		});
	});

	it("reads super as the superclass", () => {
		expect(
			referencesInFixture(
				"/w/app/classes/Svc.cls",
				"super.self()",
				"super.|self()",
			),
		).toEqual(["method Base.self()"]);
	});

	it.each([
		["a name nothing declares", "nobody.|x;"],
		["a conditional expression", "(n > 0 ? arg : arg).|id;"],
		["a query in a string", "Database.query('x').|size();"],
	])("gives no value for %s", (_, body) => {
		expect(valueBefore(body)).toBeUndefined();
	});
});

describe("FileResolver: scope", () => {
	it("prefers a local to a field of the same name", () => {
		expect(valueBefore("{ String field; field.|length(); }")).toBe("String");
	});

	it("prefers a local to a parameter of the same name", () => {
		expect(valueBefore("{ String arg; arg.|length(); }")).toBe("String");
	});

	it("sees a variable only after its declaration", () => {
		expect(valueBefore("later.|id; Svc later;")).toBeUndefined();
	});

	it("ends an unclosed argument list before the next statement", () => {
		// Retyping `new RecordInput(` must not take `recordInput.x = y;` as an
		// argument, out of the local's scope (#221).
		expect(
			referencesInFixture(
				"/w/app/classes/Triggerable.cls",
				"recordInput.triggerRecordNew",
				"|recordInput.triggerRecordNew",
			),
		).toEqual(["variable RecordInput"]);
	});

	it("sees a block's variable only inside the block", () => {
		expect(valueBefore("{ Svc inner; } inner.|id;")).toBeUndefined();
	});

	it("sees a loop variable inside its loop only", () => {
		expect(valueBefore("for (Svc s : list) { s.|id; }")).toBe("Svc");
		expect(
			valueBefore("for (Integer i = 0; i < n; i++) { i.|format(); }"),
		).toBe("Integer");
		expect(valueBefore("for (Svc s : list) {} s.|id;")).toBeUndefined();
	});

	it("types a catch variable", () => {
		expect(
			valueBefore("try {} catch (DmlException e) { e.|getMessage(); }"),
		).toBe("DmlException");
	});

	it("declares nothing in inline SOQL, outside binds or in them", () => {
		// `SELECT N, Arg` is not a declaration of `N` and `Arg` (#148).
		const query =
			"List<Order__c> r = [SELECT Id, (SELECT N, Arg FROM Kids__r) FROM Order__c WHERE Id = :";
		expect(references(`${query}|n];`)).toEqual(["variable Integer"]);
		expect(references(`${query}|arg.id];`)).toEqual(["variable Svc"]);
		expect(
			references("List<Order__c> r = [SELECT Id, Fake FROM Order__c]; |fake;"),
		).toEqual([]);
		// Locals declared after a query are still seen.
		expect(
			valueBefore(
				"List<Order__c> r = [SELECT Id FROM Order__c]; Svc after; after.|id;",
			),
		).toBe("Svc");
	});

	it("binds no SOQL field name to a local of the same name", () => {
		// `Total__c = :total__c`: the field is SOQL, the bind is Apex (#173).
		const query = (marked: string) =>
			`Decimal total__c; List<Order__c> r = [SELECT Id FROM Order__c WHERE ${marked}];`;
		expect(references(query("|Total__c = :total__c"))).toEqual([]);
		expect(references(query("Total__c = :|total__c"))).toEqual([
			"variable Decimal",
		]);
		// In a subquery, and in a query inside a bind, too.
		expect(
			references(
				"Integer n; List<Order__c> r = [SELECT Id, (SELECT |N FROM Kids__r) FROM Order__c];",
			),
		).toEqual([]);
		expect(
			references(
				"Integer n; List<Order__c> r = [SELECT Id FROM Order__c WHERE Id IN :new Set<Id>{ [SELECT |N FROM Order__c][0].Id }];",
			),
		).toEqual([]);
		// Nor a member or type of the same name, as a child relationship
		// named like a class.
		expect(
			referencesInFixture(
				"/w/app/classes/Svc.cls",
				"void inside() {",
				"void inside() { List<Order__c> r = [SELECT Id FROM |Svc]; ",
			),
		).toEqual([]);
		expect(
			referencesInFixture(
				"/w/app/classes/Svc.cls",
				"void inside() {",
				"void inside() { List<Order__c> r = [SELECT Id FROM Order__c WHERE |state = null]; ",
			),
		).toEqual([]);
		// The query's value is still typed, and a local after it still resolves.
		expect(
			valueBefore(
				"Decimal total__c; List<Order__c> r = [SELECT Id FROM Order__c WHERE Total__c = :total__c]; total__c.|scale();",
			),
		).toBe("Decimal");
	});

	it("reads a field of `new SObject(Field = value)` as the field, not a local", () => {
		// `Total__c = total__c`: the field left of `=`, the local right of it (#172).
		const make = (marked: string) =>
			`Decimal total__c; String ns__code__c; Order__c o = new Order__c(${marked});`;
		expect(references(make("|Total__c = total__c"))).toEqual([
			"field Order__c.Total__c",
		]);
		expect(references(make("Total__c = |total__c"))).toEqual([
			"variable Decimal",
		]);
		// After other arguments, nested groups included; custom and namespaced.
		expect(
			references(
				make("Parent__c = list.get(0, 1), |ns__Code__c = ns__code__c"),
			),
		).toEqual(["field Order__c.ns__Code__c"]);
		// Without metadata, nothing rather than the local.
		expect(
			references(
				"String lastName; Contact c = new Contact(|LastName = lastName);",
			),
		).toEqual([]);
		// An Apex class's constructor takes expressions: unchanged.
		expect(references("Svc made = new Svc(|n = 1);")).toEqual([
			"variable Integer",
		]);
	});

	it("types locals and loop variables of type Case", () => {
		// `Case` is a standard object; `case` starts no Apex statement (#149).
		expect(valueBefore("Case c; c.|Subject;")).toBe("Case");
		expect(valueBefore("for (Case c : cases) { c.|Subject; }")).toBe("Case");
		expect(references("Case |c;")).toEqual(["variable Case"]);
	});

	it("declares no local in a property's accessor list", () => {
		// `private set;` is an accessor, not a local `set` of type `private` (#171).
		for (const modifier of ["private", "protected", "public"]) {
			expect(
				referencesAt(
					`public class Probe {\n\tpublic Integer x { get; ${modifier} |set; }\n}`,
				),
			).toEqual([]);
		}
		// Locals and `value` in accessor bodies are unaffected.
		const property = (body: string) =>
			`public class Probe {\n\tpublic Svc x { get; private set { ${body} } }\n}`;
		expect(referencesAt(property("Svc local; |local.id;"))).toEqual([
			"variable Svc",
		]);
		expect(referencesAt(property("Svc local; local.|id;"))).toEqual([
			"field Base.id",
		]);
	});

	it("declares no local in a trigger's event list", () => {
		// `before insert` is an event, not a local `insert` of type `before` (#170).
		const trigger = (body: string) =>
			`trigger T on Account (before insert, after update) {\n\t${body}\n}`;
		const file = "/w/app/triggers/T.trigger";
		expect(
			referencesAt(
				"trigger T on Account (before |insert, after update) {\n}",
				file,
			),
		).toEqual([]);
		for (const dml of ["insert", "update", "delete", "undelete", "upsert"]) {
			expect(referencesAt(trigger(`|${dml} new Account();`), file)).toEqual([]);
		}
		// A local declared in the body still resolves.
		expect(referencesAt(trigger("Svc local; |local.id;"), file)).toEqual([
			"variable Svc",
		]);
	});

	it("ignores case, as Apex does", () => {
		expect(valueBefore("ARG.|ID;")).toBe("Svc");
		expect(references("ARG.|ID;")).toEqual(["field Base.id"]);
	});

	it("resolves a bare name as a member of the enclosing type", () => {
		expect(
			referencesInFixture(
				"/w/app/classes/Svc.cls",
				"state.name()",
				"|state.name()",
			),
		).toEqual(["field Svc.state"]);
	});
});

describe("FileResolver: variables in scope", () => {
	/** `name type` of each variable in scope at `|`, parameters marked. */
	function variablesIn(text: string, file = PROBE): string[] {
		const offset = text.indexOf("|");
		const source = text.replace("|", "");
		workspace.update(file, source);
		return workspace
			.resolver(file, source)
			.variablesAt(offset)
			.map(
				({ name, type, isParameter }) =>
					`${name} ${type}${isParameter ? " (parameter)" : ""}`,
			)
			.sort();
	}
	const variables = (body: string) => variablesIn(probe(body));
	const PARAMETERS = [
		"arg Svc (parameter)",
		"list List<Svc> (parameter)",
		"map Map<String,Svc> (parameter)",
		"n Integer (parameter)",
	];

	it("lists parameters and the locals declared before the position", () => {
		expect(variables("Svc before; | Svc after;")).toEqual(
			[...PARAMETERS, "before Svc"].sort(),
		);
		expect(variables("Svc before;\n\t\tbe|")).toEqual(
			[...PARAMETERS, "before Svc"].sort(),
		);
	});

	it("lists each name once, the innermost declaration winning", () => {
		expect(variables("{ String arg; | }")).toEqual(
			[...PARAMETERS.filter((p) => !p.startsWith("arg ")), "arg String"].sort(),
		);
	});

	it("forgets closed blocks and keeps loop variables to their loop", () => {
		expect(variables("{ Svc inner; } |")).toEqual(PARAMETERS);
		expect(variables("for (Svc s : list) { | }")).toContain("s Svc");
		expect(variables("for (Svc s : list) f(|);")).toContain("s Svc");
		expect(variables("for (Svc s : list) {} |")).toEqual(PARAMETERS);
	});

	it("leaves a local out of its own initializer", () => {
		expect(variables("Svc a = |")).toEqual(PARAMETERS);
	});

	it("lists no field of an inline query, an accessor or a trigger event", () => {
		expect(
			variables("List<Order__c> r = [SELECT Id, Fake FROM Order__c]; |"),
		).toEqual([...PARAMETERS, "r List<Order__c>"].sort());
		expect(
			variablesIn(
				"public class Probe {\n\tpublic Integer x { get; private set; }\n\tvoid m() { | }\n}",
			),
		).toEqual([]);
		expect(
			variablesIn(
				"trigger T on Account (before insert, after update) {\n\tSvc local;\n\t|\n}",
				"/w/app/triggers/T.trigger",
			),
		).toEqual(["local Svc"]);
	});

	it("lists nothing outside members", () => {
		expect(variablesIn("public class Probe {\n\t|\n}")).toEqual([]);
	});
});

describe("FileResolver: methods of anonymous Apex", () => {
	const SCRIPT = "/w/scripts/anon.cls";
	/** `name type` of each variable in scope at `|` in a script. */
	function variablesInScript(text: string): string[] {
		const offset = text.indexOf("|");
		const source = text.replace("|", "");
		workspace.update(SCRIPT, source);
		return workspace
			.resolver(SCRIPT, source)
			.variablesAt(offset)
			.map(
				({ name, type, isParameter }) =>
					`${name} ${type}${isParameter ? " (parameter)" : ""}`,
			)
			.sort();
	}
	/** The declaration offset and type of the variable at `|` in a script. */
	function variableInScript(text: string): string[] {
		const { resolver, offset } = at(text, SCRIPT);
		return resolver
			.at(offset)
			.references.map((reference) =>
				reference.kind === "variable"
					? `${reference.use.type} at ${reference.offset}`
					: describeReference(reference),
			);
	}

	it("puts every parameter of a top-level method in scope of its body", () => {
		expect(
			variablesInScript(
				"void helper(Integer count, Map<String, Svc> byName, String label) { | }",
			),
		).toEqual([
			"byName Map<String,Svc> (parameter)",
			"count Integer (parameter)",
			"label String (parameter)",
		]);
	});

	it("resolves a later parameter to its own declaration", () => {
		const script =
			"static void helper(Integer count, String label) { System.debug(|label); }";
		expect(variableInScript(script)).toEqual([
			`String at ${script.indexOf("label")}`,
		]);
	});

	it("reads methods after modifiers and annotations", () => {
		expect(
			variablesInScript(
				"@TestVisible\nprivate static List<Svc> load(Id first, Id second) { | }",
			),
		).toEqual(["first Id (parameter)", "second Id (parameter)"]);
	});

	it("keeps parameters to their method's body", () => {
		expect(
			variablesInScript(
				"void helper(Integer count, String label) { }\nString after;\n|",
			),
		).toEqual(["after String"]);
	});

	it("reads a declaration that starts the script", () => {
		expect(variablesInScript("Svc first;\n|")).toEqual(["first Svc"]);
	});

	it("reads no parameters from calls or statement headers", () => {
		expect(
			variablesInScript("Integer n = 1;\nif (n > 0) { | }\nhelper(n, label) ;"),
		).toEqual(["n Integer"]);
		expect(
			variablesInScript("Svc s;\nwhile (s != null) { System.runAs(u) { | } }"),
		).toEqual(["s Svc"]);
	});
});

describe("FileResolver: a static field and an inner type of one name", () => {
	it("reads the name as the field in an expression", () => {
		expect(references("String n = Holder.|state.lastName;")).toEqual([
			"field Holder.state",
		]);
		expect(valueBefore("String n = Holder.state.|lastName;")).toBe("State");
		expect(references("String n = Holder.state.|lastName;")).toEqual([
			"field State.lastName",
		]);
	});

	it("reads it as the type where only a type can stand", () => {
		for (const body of [
			"Holder.|State s;",
			"List<Holder.|State> all;",
			"Object o; Holder.State s = (Holder.|State) o;",
			"Type t = Holder.|State.class;",
			"Object o; Boolean b = o instanceof Holder.|State;",
			"Holder.State s = new Holder.|State();",
		]) {
			expect(references(body), body).toEqual(["type State"]);
		}
	});
});

describe("FileResolver: members and overloads", () => {
	it("finds an inherited member on its declaring type", () => {
		expect(references("arg.|id;")).toEqual(["field Base.id"]);
	});

	it.each([
		["an Integer literal", "arg.|run(1);", ["method Base.run(Integer)"]],
		["a String literal", "arg.|run('s');", ["method Base.run(String)"]],
		["no arguments", "arg.|run();", ["method Base.run()"]],
		["a typed variable", "arg.|run(n);", ["method Base.run(Integer)"]],
		["a cast", "arg.|run((String) o);", ["method Base.run(String)"]],
		[
			"a cast of null",
			"arg.|run((Integer) null);",
			["method Base.run(Integer)"],
		],
		[
			"a cast inside a sum, which may change its type",
			"arg.|run((Integer) a + b);",
			["method Base.run(Integer)", "method Base.run(String)"],
		],
	])("selects the overload for %s", (_, body, expected) => {
		expect(references(body)).toEqual(expected);
	});

	it("keeps every overload an argument of unknown type could select", () => {
		expect(references("arg.|run(unknown);")).toEqual([
			"method Base.run(Integer)",
			"method Base.run(String)",
		]);
	});

	it("selects nothing when no overload takes that many arguments", () => {
		expect(references("arg.|run(1, 2);")).toEqual([]);
	});

	it("keeps the receiver's type when the member is not found", () => {
		const { resolver, offset } = at(probe("arg.|nothing;"));
		const result = resolver.at(offset);
		expect(result.references).toEqual([]);
		expect(result.receiver?.type).toBe("Svc");
	});
});

describe("FileResolver: SObject fields and inline SOQL", () => {
	it("types a field from its metadata", () => {
		expect(valueBefore("Order__c o; o.Total__c.|format();")).toBe("Decimal");
		expect(references("Order__c o; o.|Total__c;")).toEqual([
			"field Order__c.Total__c",
		]);
	});

	it("reads a field on a single-row query as the queried object's", () => {
		// `[SELECT …].Field` is a row of the queried object, as in
		// lwc-recipes TestContactController.cls:22 (#134).
		expect(references("[SELECT Id FROM Order__c LIMIT 1].|Total__c;")).toEqual([
			"field Order__c.Total__c",
		]);
		expect(
			valueBefore("[SELECT Id FROM Order__c LIMIT 1].Total__c.|format();"),
		).toBe("Decimal");
		// A named variable is unchanged: a row answers, a list does not.
		expect(references("Order__c o; o.|Total__c;")).toEqual([
			"field Order__c.Total__c",
		]);
		expect(references("List<Order__c> rows; rows.|Total__c;")).toEqual([]);
	});

	it("does not take the row from an Apex class named like the queried object", () => {
		// NebulaLogger's name-shadowing fixtures declare `Profile` and
		// `CustomPermission`; a query on those names still names the SObject.
		expect(references("[SELECT Id FROM Shadowed LIMIT 1].|Name;")).toEqual([]);
	});

	it("names a field whose metadata gives no type, without typing it", () => {
		expect(references("Order__c o; o.|Title;")).toEqual([
			"field Order__c.Title",
		]);
		expect(references("Order__c o = new Order__c(|Title = 'x');")).toEqual([
			"field Order__c.Title",
		]);
		expect(valueBefore("Order__c o; o.Title.|trim();")).toBeUndefined();
		expect(valueBefore("Order__c.Title.|getDescribe();")).toBe(
			"Schema.SObjectField",
		);
	});

	it("follows a lookup's relationship to its object", () => {
		expect(valueBefore("Order__c o; o.Parent__r.|Total__c;")).toBe("Order__c");
	});

	it.each([
		["a query", "[SELECT Id FROM Order__c].|size();", "List<Order__c>"],
		["a row of a query", "[SELECT Id FROM Order__c][0].|Total__c;", "Order__c"],
		["COUNT()", "[SELECT COUNT() FROM Order__c].|format();", "Integer"],
		[
			"an aggregate query",
			"[SELECT MAX(Total__c) m FROM Order__c].|size();",
			"List<AggregateResult>",
		],
		[
			"an aggregate inside another function",
			"[SELECT FORMAT(MIN(Total__c)) m FROM Order__c].|size();",
			"List<AggregateResult>",
		],
		[
			"a grouped query",
			"[SELECT Parent__c FROM Order__c GROUP BY Parent__c].|size();",
			"List<AggregateResult>",
		],
		[
			"a query whose subquery aggregates",
			"[SELECT Id, (SELECT COUNT() FROM Kids__r) FROM Order__c].|size();",
			"List<Order__c>",
		],
		[
			"a query with a comment naming another object",
			"[SELECT Id /* FROM Account */ FROM Order__c].|size();",
			"List<Order__c>",
		],
		[
			"a loop over a query",
			"for (Order__c o : [SELECT Id FROM Order__c]) { o.|Total__c; }",
			"Order__c",
		],
		[
			"a map built from a query",
			"Map<Id, Order__c> byId = new Map<Id, Order__c>([SELECT Id FROM Order__c]); byId.get(null).|Total__c;",
			"Order__c",
		],
	])("types %s", (_, body, expected) => {
		expect(valueBefore(body)).toBe(expected);
	});
	it.each([
		["SOSL", "[FIND 'a' RETURNING Order__c].|size();"],
		["a dotted FROM", "[SELECT Id FROM Order__c.Kids__r].|size();"],
		["a FROM ending in a dot", "[SELECT Id FROM Order__c.].|size();"],
	])("does not type %s", (_, body) => {
		expect(valueBefore(body)).toBeUndefined();
	});
});

describe("FileResolver: declarations", () => {
	it("reads a declaration's type and its name", () => {
		expect(references("|Svc x;")).toEqual(["type Svc"]);
		expect(references("Svc |x;")).toEqual(["variable Svc"]);
	});

	it("answers at an offset touching the end of a name", () => {
		const text = probe("arg.id|;");
		const offset = text.indexOf("|");
		const source = text.replace("|", "");
		workspace.update(PROBE, source);
		const resolver: FileResolver = workspace.resolver(PROBE, source);
		expect(resolver.at(offset).references.map(describeReference)).toEqual([
			"field Base.id",
		]);
	});

	it("answers nothing between names", () => {
		const text = probe("arg . id;");
		workspace.update(PROBE, text);
		const resolver = workspace.resolver(PROBE, text);
		expect(resolver.at(text.indexOf(" . ") + 1).references).toEqual([]);
	});
});

describe("FileResolver: what stays undecided", () => {
	const UNKNOWN = "/w/app/classes/Unknown.cls";
	const undecided = (needle: string, isType = false) => {
		try {
			const { resolver, token } = at(
				FILES[UNKNOWN].replace(needle, `|${needle}`),
				UNKNOWN,
			);
			return resolver.isUndecided(token, isType);
		} finally {
			workspace.update(UNKNOWN, FILES[UNKNOWN]);
		}
	};

	it("leaves a bare name undecided in a class with an unknown ancestor", () => {
		expect(undecided("helper();")).toBe(true);
	});

	it("leaves a member undecided only when its receiver is unknown", () => {
		expect(undecided("run(); nothing")).toBe(false);
		expect(undecided("run(); }")).toBe(true);
	});

	it("decides a bare name in a class whose ancestors are all known", () => {
		const { resolver, token } = at(probe("|unknownHelper();"));
		expect(resolver.isUndecided(token, false)).toBe(false);
	});
});

describe("FileResolver: occurrences and member accesses", () => {
	it("lists every identifier spelled a name, ignoring case, in file order", () => {
		const text = probe("arg.run(); ARG.id; 'arg'; // arg\n");
		workspace.update(PROBE, text);
		const resolver = workspace.resolver(PROBE, text);
		const offsets = [...resolver.occurrences("arg")].map(
			({ offset }) => offset,
		);
		// The parameter's declaration and both uses; not the string or comment.
		expect(offsets).toEqual([
			text.indexOf("Svc arg") + "Svc ".length,
			text.indexOf("arg.run"),
			text.indexOf("ARG.id"),
		]);
	});

	it("lists the names after a dot", () => {
		const text = probe("arg.self().run(); Base.make();");
		workspace.update(PROBE, text);
		const resolver = workspace.resolver(PROBE, text);
		const names = [...resolver.memberAccesses()].map((token) =>
			text.slice(resolver.tokens.start[token], resolver.tokens.end[token]),
		);
		expect(names).toEqual(["self", "run", "make"]);
	});
});
