import { describe, expect, it } from "vitest";
import { parseProject, WorkspaceModel } from "../../../core/src";
import { createWorkspace } from "./host";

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
	@TestVisible protected Integer protForTests() { return 1; }
	public void take(Integer i) {}
	private void take(String s) {}
}`,
	"/w/app/classes/Far.cls": `public class Far extends Missing {
	void run(Base b) { b.prot(); }
}`,
	"/w/app/classes/SubInner.cls": `public class SubInner extends Base {
	class In { Integer run(Base b) { return b.prot(); } }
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
		s.take(unknownThing);
		b.prot(); s.over(); shape.area();
		mns.G.pub(); mns.G.glob(); mns.G.shared(); mns.G.priv();
	}
}`,
	"/w/app/classes/LibTest.cls": `@IsTest
private class LibTest {
	@IsTest static void run() { Lib.forTests(); Lib.hidden(); new Base().protForTests(); }
}`,
	"/w/mns/pkg/classes/G.cls": `global class G {
	public static Integer pub() { return 1; }
	global static Integer glob() { return 2; }
	@NamespaceAccessible public static Integer shared() { return 3; }
	private static Integer priv() { return 4; }
	global static Integer callsOwn() { return pub() + priv(); }
}`,
	// One namespaced project with two packages; a script folder outside them.
	"/w/mono/lib/classes/MLib.cls": `@NamespaceAccessible public class MLib {
	public static Integer plain() { return 1; }
	@NamespaceAccessible public static Integer shared() { return 2; }
}`,
	"/w/mono/app/classes/MApp.cls": `public class MApp {
	void run() { MLib.plain(); MLib.shared(); }
}`,
	"/w/mono/scripts/MScript.cls": `public class MScript {
	void run() { MLib.plain(); }
}`,
	// The same without a namespace: public is visible across its packages.
	"/w/plain/lib/classes/PLib.cls": `public class PLib {
	public static Integer plain() { return 1; }
}`,
	"/w/plain/app/classes/PApp.cls": `public class PApp {
	void run() { PLib.plain(); }
}`,
	"/w/mns2/pkg2/classes/Sibling.cls": `public class Sibling {
	void run() { G.pub(); G.shared(); G.glob(); }
}`,
};

// `/w/app` declares no dependency on the namespaced projects, so their rules
// apply only across the project boundary, which crossProjectApex opens.
const workspace = createWorkspace({ crossProjectApex: true });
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
			"/w/mono/sfdx-project.json",
			'{"namespace":"mono","packageDirectories":[{"path":"lib","package":"MLib"},{"path":"app","package":"MApp","dependencies":[{"package":"MLib"}]},{"path":"scripts"}]}',
		),
		parseProject(
			"/w/plain/sfdx-project.json",
			'{"packageDirectories":[{"path":"lib","package":"PLib"},{"path":"app","package":"PApp","dependencies":[{"package":"PLib"}]}]}',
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

/** The members and types a name stands for. */
const namesAt = (file: string, offset: number) =>
	(workspace.apex?.namesAt(file, FILES[file], offset).names ?? []).flatMap(
		(name) => (name.kind === "declared" ? [name] : []),
	);

/** The first parameter's type of each overload a call selects. */
const firstParameters = (file: string, needle: string) =>
	namesAt(file, FILES[file].indexOf(needle)).map(
		({ file: declaring, offset }) =>
			/\(\s*(\w+)/.exec(FILES[declaring].slice(offset))?.[1],
	);

/** What the `nth` occurrence of `needle` in `file` refers to. */
function at(file: string, needle: string, nth = 0): string[] {
	const text = FILES[file];
	let offset = -1;
	for (let i = 0; i <= nth; i++) {
		offset = text.indexOf(needle, offset + 1);
	}
	expect(offset, needle).toBeGreaterThanOrEqual(0);
	return namesAt(file, offset).map(({ owner, name }) => `${owner}.${name}`);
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
		expect(firstParameters(USE, "pick")).toEqual(["Integer"]);
	});

	it("shows @TestVisible members to test classes only", () => {
		const test = "/w/app/classes/LibTest.cls";
		expect(at(test, "forTests")).toEqual(["Lib.forTests"]);
		expect(at(test, "hidden")).toEqual([]);
		expect(at(test, "protForTests")).toEqual(["Base.protForTests"]);
		expect(at(USE, "forTests")).toEqual([]);
	});

	it("drops a private overload inherited from a superclass", () => {
		expect(firstParameters(USE, "take")).toEqual(["Integer"]);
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

	it("keeps answering where a supertype does not resolve (unknown)", () => {
		expect(at("/w/app/classes/Far.cls", "prot")).toEqual(["Base.prot"]);
	});

	it("counts an inner class of a subclass as the subclass (unverified)", () => {
		expect(at("/w/app/classes/SubInner.cls", "prot")).toEqual(["Base.prot"]);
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

	it("keeps public members to their package between sibling packages of a namespace", () => {
		expect(at("/w/mono/app/classes/MApp.cls", "plain")).toEqual([]);
		expect(at("/w/mono/app/classes/MApp.cls", "shared")).toEqual([
			"MLib.shared",
		]);
		// Source outside every package directory belongs to the project.
		expect(at("/w/mono/scripts/MScript.cls", "plain")).toEqual(["MLib.plain"]);
	});

	it("shows public members between packages without a namespace", () => {
		expect(at("/w/plain/app/classes/PApp.cls", "plain")).toEqual([
			"PLib.plain",
		]);
	});

	it("shows every member inside the declaring class", () => {
		const g = "/w/mns/pkg/classes/G.cls";
		expect(at(g, "pub()", 1)).toEqual(["G.pub"]);
		expect(at(g, "priv()", 1)).toEqual(["G.priv"]);
	});
});
