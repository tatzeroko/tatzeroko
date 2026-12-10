import { describe, expect, it } from "vitest";
import { parseProject, SemanticWorkspace, WorkspaceModel } from "../src";

// `calculateTransitiveDependencies` (#117): a package directory that sets it
// lists only direct dependencies, and the packages those depend on count as
// declared too. Without it, Salesforce requires the full list, so nothing
// indirect is assumed.

const project = (
	name: string,
	dependencies: string[],
	transitive = false,
	root = name,
) =>
	parseProject(
		`/w/${root}/sfdx-project.json`,
		JSON.stringify({
			packageDirectories: [
				{
					path: "src",
					package: name,
					dependencies: dependencies.map((dependency) => ({
						package: dependency,
					})),
					...(transitive ? { calculateTransitiveDependencies: true } : {}),
				},
			],
		}),
	);

const FILES: Record<string, string> = {
	"/w/base/src/Util.cls":
		"public virtual class Util { public virtual void go() {} }",
	"/w/mid/src/Sub.cls":
		"public class Sub extends Util { public override void go() {} }",
	"/w/top/src/UseTop.cls":
		"public class UseTop { void run(Util u, Sub s) { u.go(); s.go(); } }",
	"/w/list/src/UseList.cls":
		"public class UseList { void run(Util u) { u.go(); } }",
	"/w/full/src/UseFull.cls":
		"public class UseFull { void run(Util u) { u.go(); } }",
};

/** A value the test set up, or a failure naming what is missing. */
function present<T>(value: T | undefined, what: string): T {
	if (value === undefined) {
		throw new Error(`no ${what}`);
	}
	return value;
}

function workspaceOf(...projects: ReturnType<typeof parseProject>[]) {
	const ws = new SemanticWorkspace();
	ws.setModel(new WorkspaceModel(projects));
	for (const [file, text] of Object.entries(FILES)) {
		ws.update(file, text);
	}
	return ws;
}

const ws = workspaceOf(
	project("base", []),
	project("mid", ["base"]),
	project("top", ["mid"], true),
	project("list", ["mid"]),
	project("full", ["mid", "base"]),
);

/** How a file sees the type its first `needle` names. */
function visibilityAt(file: string, needle: string) {
	const text = FILES[file];
	const [reference] = ws
		.resolver(file, text)
		.at(text.indexOf(needle)).references;
	return reference?.kind === "type" ? reference.target.visibility : undefined;
}

describe("calculateTransitiveDependencies", () => {
	// Definitions and references keep Apex answers to `own` and `declared`
	// (the server's `declaresDependency`).
	it("counts a package reached through a dependency as declared", () => {
		expect(visibilityAt("/w/top/src/UseTop.cls", "Util")).toBe("declared");
		expect(visibilityAt("/w/full/src/UseFull.cls", "Util")).toBe("declared");
	});

	it("assumes nothing indirect without the setting", () => {
		expect(visibilityAt("/w/list/src/UseList.cls", "Util")).toBe("undeclared");
	});

	it("reaches indirect packages for generated declarations", () => {
		const model = new WorkspaceModel([
			project("base", []),
			project("mid", ["base"]),
			project("top", ["mid"], true),
			project("list", ["mid"]),
		]);
		const [top, list] = ["top", "list"].map((name) =>
			present(
				model.projects.find((candidate) => candidate.root === `/w/${name}`),
				name,
			),
		);
		expect(model.reaches(top, "/w/base/src/Util.cls")).toBe(true);
		expect(model.reaches(list, "/w/base/src/Util.cls")).toBe(false);
	});

	it("reads only `true`, and only for the package directory that sets it", () => {
		const explicitlyOff = parseProject(
			"/w/off/sfdx-project.json",
			JSON.stringify({
				packageDirectories: [
					{
						path: "src",
						package: "off",
						dependencies: [{ package: "mid" }],
						calculateTransitiveDependencies: false,
					},
				],
			}),
		);
		const model = new WorkspaceModel([
			project("base", []),
			project("mid", ["base"]),
			project("top", ["mid"], true),
			explicitlyOff,
		]);
		const unit = (name: string) =>
			present(model.unitOf(`/w/${name}/src/X.cls`), name);
		expect(model.visibility(unit("off"), unit("base"))).toBe("undeclared");
		expect(model.visibility(unit("top"), unit("base"))).toBe("declared");
		// `mid` lists `base` itself; `base` reaches nothing.
		expect(model.visibility(unit("mid"), unit("base"))).toBe("declared");
		expect(model.visibility(unit("base"), unit("mid"))).toBe("undeclared");
	});

	it("ends on circular dependencies", () => {
		const model = new WorkspaceModel([
			project("a", ["b"], true),
			project("b", ["c"], true),
			project("c", ["a"], true),
		]);
		const unit = (name: string) =>
			present(model.unitOf(`/w/${name}/src/X.cls`), name);
		expect(model.visibility(unit("a"), unit("c"))).toBe("declared");
		expect(model.visibility(unit("c"), unit("b"))).toBe("declared");
		expect(model.visibility(unit("a"), unit("a"))).toBe("own");
	});
});
