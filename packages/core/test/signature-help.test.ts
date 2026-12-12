import { describe, expect, it } from "vitest";
import { parseProject, SemanticWorkspace, WorkspaceModel } from "../src";

// Signature help in Apex: which overloads a call lists, which one and which
// parameter are active, and where nothing is said. Only workspace
// declarations are described; a platform method gets no invented signature.

const FILES: Record<string, string> = {
	"/w/app/classes/Lib.cls": `public virtual class Lib {
	public Lib() {}
	public Lib(Integer size, String name) {}
	private Lib(Boolean hidden) {}
	public static Integer twice(Integer value) { return value * 2; }
	public static Integer twice(Integer value, Integer times) { return value * times; }
	private static Integer twice(String text) { return 0; }
	public String describe(Integer depth) { return ''; }
	public static String label() { return ''; }
	protected void guarded(Integer x) {}
}`,
	"/w/app/classes/Child.cls": `public class Child extends Lib {
	public void own(Decimal amount) {}
}`,
	"/w/app/classes/Picker.cls": `public class Picker {
	public void take(Account a) {}
	public void take(Contact c) {}
	public void pair(Integer i, Account a) {}
	public void pair(String s, Contact c) {}
	public void many(Map<String, Object> m) {}
	public void many(Map<String, Object> m, Integer i) {}
}`,
	"/w/app/classes/Plain.cls": `public class Plain {
	public void go() {}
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

/** Signature help at `|` in a method body of `Probe`. */
function helpAt(body: string, members = "") {
	const text = `public class Probe {\n\t${members}\n\tvoid m(Lib instance, Child child, String text) {\n\t\t${body}\n\t}\n}`;
	const offset = text.indexOf("|");
	const source = text.replace("|", "");
	workspace.update(PROBE, source);
	const help = workspace.signatureHelp(PROBE, source, offset);
	return (
		help && {
			labels: help.signatures.map(({ label }) => label),
			active: help.signatures[help.activeSignature]?.label,
			parameter: help.activeParameter,
		}
	);
}

describe("signature help: overloads and the active one", () => {
	it("lists every accessible overload of a static method", () => {
		expect(helpAt("Lib.twice(|);")).toEqual({
			labels: [
				"Integer twice(Integer value)",
				"Integer twice(Integer value, Integer times)",
			],
			active: "Integer twice(Integer value)",
			parameter: 0,
		});
	});

	it("moves to the overload with a parameter at the active position", () => {
		expect(helpAt("Lib.twice(1, |);")).toMatchObject({
			active: "Integer twice(Integer value, Integer times)",
			parameter: 1,
		});
	});

	it("takes the overload the resolver selects for a closed call", () => {
		expect(helpAt("Lib.twice(|1, 2);")).toMatchObject({
			active: "Integer twice(Integer value, Integer times)",
			parameter: 0,
		});
	});

	it("answers for the innermost call of nested calls", () => {
		expect(helpAt("Lib.twice(instance.describe(|), 2);")).toEqual({
			labels: ["String describe(Integer depth)"],
			active: "String describe(Integer depth)",
			parameter: 0,
		});
		expect(helpAt("Lib.twice(instance.describe(1), |);")).toMatchObject({
			active: "Integer twice(Integer value, Integer times)",
			parameter: 1,
		});
	});
});

describe("signature help: the arguments written so far", () => {
	const active = (body: string) =>
		helpAt(body, "Picker p; Contact person; Object o;")?.active;

	it("prefers the overload a cast argument fits, open or closed", () => {
		for (const body of ["p.take((Contact) null|", "p.take((Contact) null|)"]) {
			expect(active(body), body).toBe("void take(Contact c)");
		}
		expect(active("p.take((Account) null|")).toBe("void take(Account a)");
	});

	it("prefers the overload earlier arguments fit in an open call", () => {
		expect(active("p.take(person|")).toBe("void take(Contact c)");
		expect(active("p.pair('s', |")).toBe("void pair(String s, Contact c)");
		expect(active("p.pair((String) o, |")).toBe(
			"void pair(String s, Contact c)",
		);
		expect(active("p.pair(1, |")).toBe("void pair(Integer i, Account a)");
	});

	it("keeps the first with a parameter there when nothing is known", () => {
		expect(active("p.take(o|")).toBe("void take(Account a)");
		expect(active("p.pair(o, |")).toBe("void pair(Integer i, Account a)");
		// Commas in type arguments still being written are not the call's.
		expect(active("p.many(new Map<String,| ")).toBe(
			"void many(Map<String,Object> m)",
		);
		// An argument whose brackets are still open is unknown.
		expect(active("p.pair(new List<Object>{ o, person|")).toBe(
			"void pair(Integer i, Account a)",
		);
	});
});

describe("signature help: kinds of call", () => {
	it("answers in a field initializer, as in a body", () => {
		const twice = "Integer twice(Integer value, Integer times)";
		expect(
			helpAt("", "static final Integer N = Lib.twice(3, |);")?.active,
		).toBe(twice);
		expect(
			helpAt("", "List<Integer> all = new List<Integer>{ Lib.twice(3, |) };")
				?.active,
		).toBe(twice);
		expect(helpAt("", "Lib made = new Lib(|);")?.labels).toEqual([
			"Lib()",
			"Lib(Integer size, String name)",
		]);
	});

	it("lists the accessible constructors of `new T(`", () => {
		expect(helpAt("Lib made = new Lib(1, |);")).toEqual({
			labels: ["Lib()", "Lib(Integer size, String name)"],
			active: "Lib(Integer size, String name)",
			parameter: 1,
		});
	});

	it("lists nothing for a class that declares no constructor", () => {
		expect(helpAt("Plain p = new Plain(|);")).toBeUndefined();
	});

	it("lists methods inherited from a superclass", () => {
		expect(helpAt("child.describe(|);")?.labels).toEqual([
			"String describe(Integer depth)",
		]);
	});

	it("lists static methods for a type and instance methods for a value", () => {
		expect(helpAt("Lib.describe(|);")).toBeUndefined();
		expect(helpAt("instance.twice(|);")).toBeUndefined();
		expect(helpAt("Lib.label(|);")?.labels).toEqual(["String label()"]);
	});

	it("lists a method of the enclosing type called by its bare name", () => {
		expect(
			helpAt("local(|);", "void local(Integer a) {} void local() {}")?.labels,
		).toEqual(["void local(Integer a)", "void local()"]);
	});

	it("leaves out overloads the caller cannot access", () => {
		// `twice(String)` and `Lib(Boolean)` are private to Lib.
		expect(helpAt("Lib.twice(|);")?.labels).not.toContain(
			"Integer twice(String text)",
		);
		expect(helpAt("new Lib(|);")?.labels).not.toContain("Lib(Boolean hidden)");
		// A protected method is not reachable from an unrelated class.
		expect(helpAt("instance.guarded(|);")).toBeUndefined();
	});
});

describe("signature help: where nothing is said", () => {
	it("describes no platform method", () => {
		expect(helpAt("text.substring(|);")).toBeUndefined();
		expect(helpAt("System.debug(|);")).toBeUndefined();
		expect(helpAt("String.valueOf(|);")).toBeUndefined();
	});

	it("says nothing for an unknown callee or receiver", () => {
		expect(helpAt("Lib.missing(|);")).toBeUndefined();
		expect(helpAt("nothing.twice(|);")).toBeUndefined();
	});

	it("answers in an incomplete call and says nothing after a closed one", () => {
		expect(helpAt("Lib.twice(1, |")?.parameter).toBe(1);
		expect(helpAt("Lib.twice(1)|;")).toBeUndefined();
		expect(helpAt("Lib.twice(1, , |);")?.parameter).toBe(2);
	});

	it("says nothing in a string or comment inside the arguments", () => {
		expect(helpAt("Lib.twice('a, |b');")).toBeUndefined();
		expect(helpAt("Lib.twice(1, // |\n 2);")).toBeUndefined();
	});

	it("says nothing outside Apex files", () => {
		const text = "Lib.twice(";
		expect(
			workspace.signatureHelp("/w/app/lwc/x/x.js", text, text.length),
		).toBeUndefined();
	});
});

describe("signature help with the position's syntax given", () => {
	const probe = (body: string) => {
		const text = `public class Probe {\n\t\n\tvoid m(Lib instance, Child child, String text) {\n\t\t${body}\n\t}\n}`;
		const offset = text.indexOf("|");
		const source = text.replace("|", "");
		workspace.update(PROBE, source);
		return { source, offset };
	};
	const call = (source: string, isClosed = true) => {
		const name = source.indexOf("twice");
		return {
			isNew: false,
			name: [name, name + "twice".length] as const,
			open: name + "twice".length,
			activeParameter: 1,
			isClosed,
		};
	};

	it("answers from the given call, its active parameter included", () => {
		const { source, offset } = probe("Lib.twice(|);");
		const help = workspace.signatureHelp(PROBE, source, offset, {
			completion: { kind: "argument" },
			call: call(source),
			isInBind: false,
		});
		expect(help?.activeParameter).toBe(1);
		expect(help?.signatures).toHaveLength(2);
	});

	it("gives no answer when the given name or `(` is not a token's start", () => {
		const { source, offset } = probe("Lib.twice(|);");
		const given = call(source);
		const shifted = {
			...given,
			name: [given.name[0] + 1, given.name[1]] as const,
		};
		const help = (value: typeof given) =>
			workspace.signatureHelp(PROBE, source, offset, {
				completion: { kind: "argument" },
				call: value,
				isInBind: false,
			});
		expect(help(shifted)).toBeUndefined();
		expect(help({ ...given, open: given.open - 1 })).toBeUndefined();
		expect(
			workspace.signatureHelp(PROBE, source, offset, {
				completion: { kind: "none" },
				isInBind: false,
			}),
		).toBeUndefined();
	});
});
