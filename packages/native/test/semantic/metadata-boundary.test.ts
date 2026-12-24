import { describe, expect, it } from "vitest";
import { parseProject, WorkspaceModel } from "../../../core/src";
import { createWorkspace } from "./host";

// `gamma` declares no dependency on `alpha`. Apex keeps to the project
// boundary (#292); metadata and markup that name a class do not, as the
// server's routing does not keep them to it either.
const FILES: Record<string, string> = {
	"/alpha/src/classes/Svc.cls":
		"public class Svc { @InvocableMethod public static void go(List<Id> i) {} @AuraEnabled public static void find() {} }",
	"/gamma/src/pages/P.page": '<apex:page controller="Svc"></apex:page>',
	"/gamma/src/aura/One/One.cmp": '<aura:component controller="Svc"/>',
	"/gamma/src/flows/F.flow-meta.xml":
		"<Flow><actionCalls><actionName>Svc</actionName><actionType>apex</actionType></actionCalls></Flow>",
	"/gamma/src/classes/Caller.cls":
		"public class Caller { void run() { Svc.find(); } }",
};

const manifest = (name: string) =>
	parseProject(
		`/${name}/sfdx-project.json`,
		JSON.stringify({
			packageDirectories: [
				{ path: "src", package: name, versionNumber: "1.0.0.NEXT" },
			],
		}),
	);

const workspace = createWorkspace();
workspace.setModel(new WorkspaceModel([manifest("alpha"), manifest("gamma")]));
for (const [file, text] of Object.entries(FILES)) {
	workspace.update(file, text);
}

/** The files the first `Svc` in `file` leads to. */
const definitionsOfSvc = (file: string) =>
	workspace
		.definitions(file, FILES[file], FILES[file].indexOf("Svc") + 1)
		.map((span) => span.file);

describe("the project boundary for files that are not Apex", () => {
	it.each([
		["a Visualforce page's controller", "/gamma/src/pages/P.page"],
		["an Aura component's controller", "/gamma/src/aura/One/One.cmp"],
		["a Flow's Apex action", "/gamma/src/flows/F.flow-meta.xml"],
	])("leads %s to a class of an undeclared project", (_, file) => {
		expect(definitionsOfSvc(file)).toEqual(["/alpha/src/classes/Svc.cls"]);
	});

	it("keeps Apex of that project from the class", () => {
		expect(definitionsOfSvc("/gamma/src/classes/Caller.cls")).toEqual([]);
	});
});
