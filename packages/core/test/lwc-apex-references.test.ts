import { describe, expect, it } from "vitest";
import { HostWorkspace, parseProject, WorkspaceModel } from "../src";
import type {
	ApexDeclaredMember,
	ApexEngine,
	ImportableApexMethod,
} from "../src/apex/engine";

const apexFile = "/w/app/classes/Ctl.cls";
const apexText =
	"public class Ctl { @AuraEnabled public static void search() {} }";
const declaration = {
	file: apexFile,
	offset: apexText.lastIndexOf("search"),
	name: "search",
	owner: "Ctl",
	isInner: false,
	member: { kind: "method", annotations: ["AuraEnabled"] },
} as const;
const methodDeclaration: ApexDeclaredMember = {
	kind: "method",
	name: "search",
	type: "void",
	params: [],
	modifiers: ["public", "static"],
};
const method = {
	module: "@salesforce/apex/Ctl.search",
	declared: declaration,
	method: methodDeclaration,
} satisfies ImportableApexMethod;

const createWorkspace = () => {
	const engine = {
		setLayout: () => {},
		updateFile: () => {},
		namesAt: (file: string, _text: string, offset: number) => ({
			names:
				file === apexFile && offset === declaration.offset
					? [{ kind: "declared" as const, ...declaration }]
					: [],
			isSoql: false,
		}),
		importableMethods: (projectRoot: string) =>
			projectRoot === "/w" ? [method] : [],
		relations: () => ({ related: [], platformTypes: [], isComplete: true }),
		filesMentioningPage: () => ({ files: [] }),
	} as unknown as ApexEngine;
	const workspace = new HostWorkspace(() => engine);
	workspace.setModel(
		new WorkspaceModel([
			parseProject(
				"/w/sfdx-project.json",
				'{"packageDirectories":[{"path":"app"}]}',
			),
			parseProject(
				"/w/other/sfdx-project.json",
				'{"packageDirectories":[{"path":"src"}]}',
			),
		]),
	);
	workspace.update(apexFile, apexText);
	return workspace;
};

describe("Apex method references in LWC imports", () => {
	it("finds component-root and nested imports using project importable methods", async () => {
		const workspace = createWorkspace();
		const rootFile = "/w/app/lwc/btn/btn.js";
		const nestedFile = "/w/app/lwc/btn/utils/search.js";
		const unrelatedFile = "/w/other/src/lwc/btn/btn.js";
		const text = 'import search from "@salesforce/apex/Ctl.search";\n';
		workspace.update(rootFile, text);
		workspace.update(nestedFile, text);
		workspace.update(unrelatedFile, text);

		const found = await workspace.references(
			apexFile,
			apexText,
			declaration.offset,
			async () => undefined,
		);
		expect(
			found.references.map(({ file, offset, length }) => ({
				file,
				module: text.slice(offset, offset + length),
			})),
		).toEqual([
			{ file: rootFile, module: "@salesforce/apex/Ctl.search" },
			{ file: nestedFile, module: "@salesforce/apex/Ctl.search" },
		]);
	});
});
