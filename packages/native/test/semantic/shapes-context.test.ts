import { describe, expect, it } from "vitest";
import {
	generateTypings,
	type HostWorkspace,
	parseProject,
	WorkspaceModel,
} from "../../../core/src";
import { ApexTypeMapper } from "../../../core/src/typings/apex-types";
import { createWorkspace } from "./host";

// A shape for an object depends on which project's metadata the asking file
// sees, so one generation run must not answer a second project's question
// with the first project's shape.

const project = (
	root: string,
	path: string,
	name: string,
	dependencies: string[] = [],
) =>
	parseProject(
		`${root}/sfdx-project.json`,
		JSON.stringify({
			packageDirectories: [
				{
					path,
					package: name,
					dependencies: dependencies.map((dependency) => ({
						package: dependency,
					})),
				},
			],
		}),
	);

const describeClass = (name: string, fields: string[]) =>
	`global class ${name} {\n${fields
		.map((field) => `    global String ${field};`)
		.join("\n")}\n}`;

/** `/a` declares a dependency on `/b`'s package; both are unnamespaced. */
const model = () =>
	new WorkspaceModel([
		project("/a", "app", "App", ["Base"]),
		project("/b", "src", "Base"),
	]);

const FROM_A = "/a/app/classes/FromA.cls";
const FROM_B = "/b/src/classes/FromB.cls";

const controller = (name: string) =>
	`public class ${name} {\n\t@AuraEnabled public static Account get() {\n\t\treturn null;\n\t}\n}`;

function workspace() {
	const ws = createWorkspace();
	ws.setModel(model());
	// Each project describes the same object with a different field.
	ws.update(
		"/a/.sfdx/tools/sobjects/standardObjects/Account.cls",
		describeClass("Account", ["Name"]),
	);
	ws.update(
		"/b/.sfdx/tools/sobjects/standardObjects/Account.cls",
		describeClass("Account", ["Industry"]),
	);
	ws.update(FROM_A, controller("FromA"));
	ws.update(FROM_B, controller("FromB"));
	return ws;
}

const typingsOf = (ws: HostWorkspace, root: string) =>
	generateTypings(
		{
			model: ws.model,
			apex: ws.apex,
			sobjects: ws.sobjects,
			lwc: ws.lwc,
		},
		ws.model.projects.find((candidate) => candidate.root === root) as never,
	);

describe("object shapes by resolution context", () => {
	it("gives the same object two shapes when two contexts see different fields", () => {
		const ws = workspace();
		// From /a, both methods are importable: /b's along the dependency.
		const typings = typingsOf(ws, "/a");
		const shapes = typings.files["/a/.tatzeroko-virtual/shapes.d.ts"];
		expect(
			typings.files["/a/.tatzeroko-virtual/apex/FromA.get.d.ts"],
		).toContain("Promise<_.Account>");
		expect(
			typings.files["/a/.tatzeroko-virtual/apex/FromB.get.d.ts"],
		).toContain("Promise<_.Account_2>");
		expect(shapes).toMatch(
			/interface Account extends _\.SObjectRecord \{\n\tName: string;/,
		);
		expect(shapes).toMatch(
			/interface Account_2 extends _\.SObjectRecord \{\n\tIndustry: string;/,
		);
	});

	it("keeps the bare name for the first context of each generation run", () => {
		const ws = workspace();
		const shapes = typingsOf(ws, "/b").files[
			"/b/.tatzeroko-virtual/shapes.d.ts"
		];
		expect(shapes).toMatch(
			/interface Account extends _\.SObjectRecord \{\n\tIndustry: string;/,
		);
		expect(shapes).not.toContain("interface Account_2");
	});

	it("asks one context twice and gets the shape it already built", () => {
		const ws = workspace();
		const mapper = new ApexTypeMapper(ws.apex, ws.sobjects);
		expect(mapper.map("Account", FROM_A)).toBe("_.Account");
		// Another file of the same project is the same context.
		expect(mapper.map("Account", "/a/app/classes/Other.cls")).toBe("_.Account");
		expect(mapper.allShapes()).toEqual([
			expect.objectContaining({
				name: "Account",
				fields: [expect.objectContaining({ name: "Name", type: "string" })],
			}),
		]);
	});
});
