import { describe, expect, it } from "vitest";
import { parseProject, WorkspaceModel } from "../../../core/src";
import { createWorkspace } from "./host";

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
		const workspace = createWorkspace();
		workspace.setModel(model);
		workspace.update("/w/base/src/classes/Ctrl.cls", CONTROLLER);

		expect(
			workspace.apex?.importableMethods(user.root).map(({ module }) => module),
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
		const workspace = createWorkspace();
		workspace.setModel(model);
		workspace.update("/w/base/src/classes/Ctrl.cls", CONTROLLER);

		expect(workspace.apex?.importableMethods(unrelated.root)).toEqual([]);
		expect(workspace.apex?.importableMethods(other.root)).toEqual([]);
	});
});
