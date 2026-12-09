import { describe, expect, it } from "vitest";
import { parseProject, SemanticWorkspace, WorkspaceModel } from "../src";
import type { ApexReference } from "../src/index/infer";

// Member access as the compiler judges it, for every question that resolves
// members. Only rules from Salesforce's documentation or an org compile hide a
// member; where the rule is not established, today's answer stays.

const FILES: Record<string, string> = {
	"/w/app/classes/Lib.cls": `public class Lib {
	private static Integer hidden() { return 1; }
	static Integer bare() { return 1; }
	public static Integer open() { return 2; }
	@TestVisible private static Integer forTests() { return 3; }
	public static void pick(Integer i) {}
	private static void pick(String s) {}
	private static Integer secret;
	public static Integer known;
}`,
	"/w/app/classes/Base.cls": `public virtual class Base {
	protected Integer prot() { return 1; }
	private Integer mine() { return 1; }
	public virtual Integer over() { return 1; }
}`,
	"/w/app/classes/Sub.cls": `public class Sub extends Base {
	void run(Base other) { prot(); mine(); other.prot(); }
	override Integer over() { return 2; }
}`,
	"/w/app/classes/Outer.cls": `public class Outer {
	private Integer outerSecret;
	void run(Inner i) { i.innerSecret = 1; }
	public class Inner {
		private Integer innerSecret;
		void run(Outer o) { o.outerSecret = 1; }
	}
}`,
	"/w/app/classes/Shape.cls": "public interface Shape { Integer area(); }",
	"/w/app/classes/Use.cls": `public class Use {
	void run(Base b, Sub s, Shape shape, Object unknownThing) {
		Lib.hidden(); Lib.bare(); Lib.open(); Lib.forTests(); Lib.secret; Lib.known;
		Lib.pick(unknownThing);
		b.prot(); s.over(); shape.area();
		mns.G.pub(); mns.G.glob(); mns.G.shared(); mns.G.priv();
	}
}`,
	"/w/app/classes/LibTest.cls": `@IsTest
private class LibTest {
	@IsTest static void run() { Lib.forTests(); Lib.hidden(); }
}`,
	"/w/mns/pkg/classes/G.cls": `global class G {
	public static Integer pub() { return 1; }
	global static Integer glob() { return 2; }
	@NamespaceAccessible public static Integer shared() { return 3; }
	private static Integer priv() { return 4; }
	global static Integer callsOwn() { return pub() + priv(); }
}`,
	"/w/mns2/pkg2/classes/Sibling.cls": `public class Sibling {
	void run() { G.pub(); G.shared(); G.glob(); }
}`,
};

const workspace = new SemanticWorkspace();
workspace.setModel(
	new WorkspaceModel([
		parseProject(
			"/w/app/sfdx-project.json",
			'{"packageDirectories":[{"path":"classes"}]}',
		),
		parseProject(
			"/w/mns/sfdx-project.json",
			'{"namespace":"mns","packageDirectories":[{"path":"pkg","package":"M"}]}',
		),
		parseProject(
			"/w/mns2/sfdx-project.json",
			'{"namespace":"mns","packageDirectories":[{"path":"pkg2","package":"M2","dependencies":[{"package":"M"}]}]}',
		),
	]),
);
for (const [file, text] of Object.entries(FILES)) {
	workspace.update(file, text);
}

const show = (reference: ApexReference) =>
	reference.kind === "member"
		? `${reference.owner.type.name}.${reference.member.name}`
		: reference.kind;

/** What the `nth` occurrence of `needle` in `file` refers to. */
function at(file: string, needle: string, nth = 0): string[] {
	const text = FILES[file];
	let offset = -1;
	for (let i = 0; i <= nth; i++) {
		offset = text.indexOf(needle, offset + 1);
	}
	expect(offset, needle).toBeGreaterThanOrEqual(0);
	return workspace
		.resolver(file, text)
		.at(offset)
		.references.map((reference) => show(reference as ApexReference));
}

const USE = "/w/app/classes/Use.cls";

describe("member access: private and default", () => {
	it("hides private members, explicit or by default, from other classes", () => {
		expect(at(USE, "hidden")).toEqual([]);
		expect(at(USE, "bare")).toEqual([]);
		expect(at(USE, "secret")).toEqual([]);
		expect(at(USE, "open")).toEqual(["Lib.open"]);
		expect(at(USE, "known;")).toEqual(["Lib.known"]);
	});

	it("drops a private overload before choosing", () => {
		expect(at(USE, "pick")).toEqual(["Lib.pick"]);
		const [only] = workspace
			.resolver(USE, FILES[USE])
			.at(FILES[USE].indexOf("pick")).references;
		expect(only.kind === "member" && only.member.params[0].type).toBe(
			"Integer",
		);
	});

	it("shows @TestVisible members to test classes only", () => {
		const test = "/w/app/classes/LibTest.cls";
		expect(at(test, "forTests")).toEqual(["Lib.forTests"]);
		expect(at(test, "hidden")).toEqual([]);
		expect(at(USE, "forTests")).toEqual([]);
	});

	it("keeps private members of a superclass from its subclasses", () => {
		expect(at("/w/app/classes/Sub.cls", "mine")).toEqual([]);
	});

	it("keeps answering between an outer type and its inner types (unverified)", () => {
		const outer = "/w/app/classes/Outer.cls";
		expect(at(outer, "innerSecret", 0)).toEqual(["Inner.innerSecret"]);
		expect(at(outer, "outerSecret", 1)).toEqual(["Outer.outerSecret"]);
	});
});

describe("member access: protected", () => {
	it("shows protected members to subclasses only", () => {
		const sub = "/w/app/classes/Sub.cls";
		expect(at(sub, "prot")).toEqual(["Base.prot"]);
		expect(at(sub, "prot", 1)).toEqual(["Base.prot"]);
		expect(at(USE, "prot")).toEqual([]);
	});

	it("does not judge members without a modifier that override, nor interface members", () => {
		expect(at(USE, "over")).toEqual(["Sub.over"]);
		expect(at(USE, "area")).toEqual(["Shape.area"]);
	});
});

describe("member access: namespaces", () => {
	it("shows only global members of another namespace", () => {
		expect(at(USE, "glob")).toEqual(["G.glob"]);
		expect(at(USE, "pub")).toEqual([]);
		expect(at(USE, "shared")).toEqual([]);
		expect(at(USE, "priv")).toEqual([]);
	});

	it("shows @NamespaceAccessible members to another package of the namespace", () => {
		const sibling = "/w/mns2/pkg2/classes/Sibling.cls";
		expect(at(sibling, "shared")).toEqual(["G.shared"]);
		expect(at(sibling, "glob")).toEqual(["G.glob"]);
		expect(at(sibling, "pub")).toEqual([]);
	});

	it("shows every member inside the declaring class", () => {
		const g = "/w/mns/pkg/classes/G.cls";
		expect(at(g, "pub()", 1)).toEqual(["G.pub"]);
		expect(at(g, "priv()", 1)).toEqual(["G.priv"]);
	});
});
