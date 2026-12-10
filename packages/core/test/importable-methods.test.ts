import { describe, expect, it } from "vitest";
import { parseProject, WorkspaceModel } from "../src";
import { ApexIndex } from "../src/index/apex-index";
import { importableMethods } from "../src/typings/generate";

// Which `@salesforce/apex` modules a project's components may import.

const manifest = (namespace: string, name: string, dependencies: string[]) =>
	JSON.stringify({
		namespace,
		packageDirectories: [
			{
				path: "src",
				package: name,
				dependencies: dependencies.map((dependency) => ({
					package: dependency,
				})),
			},
		],
	});

const CONTROLLER = `public with sharing class Ctrl {
	@AuraEnabled public static String hello() { return ''; }
}`;

describe("importableMethods", () => {
	it("treats one namespace spelt with other letter case as the same", () => {
		const base = parseProject(
			"/w/base/sfdx-project.json",
			manifest("Acme", "base", []),
		);
		const user = parseProject(
			"/w/user/sfdx-project.json",
			manifest("acme", "user", ["base"]),
		);
		const model = new WorkspaceModel([base, user]);
		const index = new ApexIndex(model);
		index.update("/w/base/src/classes/Ctrl.cls", CONTROLLER);

		expect(
			importableMethods(model, index, user).map(({ module }) => module),
		).toEqual(["@salesforce/apex/Ctrl.hello"]);
	});

	it("keeps another spelling of the namespace out without a dependency, and other namespaces to global", () => {
		const base = parseProject(
			"/w/base/sfdx-project.json",
			manifest("Acme", "base", []),
		);
		const unrelated = parseProject(
			"/w/unrelated/sfdx-project.json",
			manifest("acme", "unrelated", []),
		);
		const other = parseProject(
			"/w/other/sfdx-project.json",
			manifest("zeta", "other", ["base"]),
		);
		const model = new WorkspaceModel([base, unrelated, other]);
		const index = new ApexIndex(model);
		index.update("/w/base/src/classes/Ctrl.cls", CONTROLLER);

		expect(importableMethods(model, index, unrelated)).toEqual([]);
		expect(importableMethods(model, index, other)).toEqual([]);
	});
});
