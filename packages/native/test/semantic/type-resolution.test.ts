import { describe, expect, it } from "vitest";
import {
	type HostWorkspace,
	parseProject,
	WorkspaceModel,
} from "../../../core/src";
import { createEngine, createWorkspace } from "./host";

function workspaceOver(model: WorkspaceModel, crossProjectApex = false) {
	const workspace = createWorkspace({ crossProjectApex });
	workspace.setModel(model);
	return workspace;
}

const resolveType = (workspace: HostWorkspace, name: string, from: string) =>
	workspace.apex?.resolveDeclarationTypes(name, from) ?? [];

/** The files declaring the methods a type has or inherits by a name. */
const methods = (
	workspace: HostWorkspace,
	owner: string,
	name: string,
	from: string,
) => workspace.apex?.methodsNamed(owner, name, from).map(({ file }) => file);

const project = (root: string, manifest: object) =>
	parseProject(`${root}/sfdx-project.json`, JSON.stringify(manifest));

function monorepo(crossProjectApex = false) {
	const model = new WorkspaceModel([
		project("/w", {
			packageDirectories: [
				{ path: "force-app" },
				{
					path: "pkgs/sales",
					package: "Sales",
					dependencies: [{ package: "Core@1.2.0-1" }],
				},
				{ path: "pkgs/core", package: "Core" },
				{ path: "pkgs/other", package: "Other" },
			],
		}),
		project("/w/managed", {
			namespace: "mgd",
			packageDirectories: [{ path: "src", package: "Managed" }],
		}),
		project("/w-sibling", { packageDirectories: [{ path: "src" }] }),
	]);
	const workspace = workspaceOver(model, crossProjectApex);
	const add = (file: string, text: string) => workspace.update(file, text);
	add("/w/force-app/Util.cls", "public class Util { void a() {} }");
	add("/w/managed/src/Util.cls", "public class Util { void b() {} }");
	add("/w/managed/src/Api.cls", "global class Api { global class In {} }");
	add("/w/pkgs/core/Core.cls", "public virtual class Core { void run() {} }");
	add("/w/pkgs/other/Shared.cls", "public class Shared {}");
	add("/w/pkgs/core/Shared.cls", "public class Shared {}");
	add("/w/pkgs/sales/Sale.cls", "public class Sale extends Core {}");
	return workspace;
}

describe("type resolution", () => {
	it("keeps same-named classes of different namespaces apart", () => {
		const workspace = monorepo();
		const at = (from: string) =>
			resolveType(workspace, "Util", from).map((r) => r.file);
		expect(at("/w/force-app/X.cls")).toEqual(["/w/force-app/Util.cls"]);
		expect(at("/w/managed/src/X.cls")).toEqual(["/w/managed/src/Util.cls"]);
	});

	it("crosses namespaces only when qualified and global", () => {
		// `/w/managed` is a project of its own that `/w` does not declare.
		const from = "/w/force-app/X.cls";
		expect(resolveType(monorepo(), "mgd.Api", from)).toEqual([]);
		const workspace = monorepo(true);
		expect(resolveType(workspace, "mgd.Api", from)).toMatchObject([
			{ file: "/w/managed/src/Api.cls", visibility: "undeclared" },
		]);
		expect(resolveType(workspace, "Api", from)).toEqual([]);
		expect(resolveType(workspace, "mgd.Util", from)).toEqual([]);
	});

	it("reads code outside package directories in its project's namespace", () => {
		const workspace = monorepo();
		const at = (name: string) =>
			resolveType(workspace, name, "/w/managed/examples/X.cls").map(
				(r) => r.file,
			);
		// As apex-mockery's recipes use its classes: deployed with the project,
		// they would be in its namespace.
		expect(at("Util")).toEqual(["/w/managed/src/Util.cls"]);
		expect(at("Api")).toEqual(["/w/managed/src/Api.cls"]);
		// Outside every project, still nothing namespaced without a prefix.
		expect(resolveType(workspace, "Api", "/elsewhere/X.cls")).toEqual([]);
		// A project class named like a platform type may not be deployed with
		// such code (NebulaLogger's name-shadowing Site): no answer, as before.
		workspace.update("/w/managed/src/Site.cls", "public class Site {}");
		expect(at("Site")).toEqual([]);
		expect(resolveType(workspace, "Site", "/w/managed/src/X.cls")).toHaveLength(
			1,
		);
	});

	it("judges an inner type by the types that enclose it too", () => {
		const model = new WorkspaceModel([
			project("/managed", {
				namespace: "mgd",
				packageDirectories: [{ path: "src", package: "Managed" }],
			}),
			project("/peer", {
				namespace: "mgd",
				packageDirectories: [{ path: "src", package: "Peer" }],
			}),
			project("/foreign", {
				namespace: "ext",
				packageDirectories: [{ path: "src", package: "Foreign" }],
			}),
		]);
		// No project declares another, so only crossProjectApex lets them meet.
		const workspace = workspaceOver(model, true);
		workspace.update(
			"/managed/src/Bags.cls",
			`public class Bag {
	global class GlobalIn {}
}
@NamespaceAccessible public class SharedBag {
	@NamespaceAccessible public class SharedIn {}
}
global class WideBag {
	private class SecretIn {}
}`,
		);
		const at = (name: string, from: string) =>
			resolveType(workspace, name, from).map(({ file }) => file);

		// A global inner type of a public outer type is not global.
		expect(at("mgd.Bag.GlobalIn", "/foreign/src/Use.cls")).toEqual([]);
		// A public inner type of a public outer type is unchanged.
		expect(at("mgd.SharedBag.SharedIn", "/peer/src/Use.cls")).toEqual([
			"/managed/src/Bags.cls",
		]);
		// A private inner type stays private, even inside a global outer type
		// shared with every namespace.
		expect(at("mgd.WideBag.SecretIn", "/foreign/src/Use.cls")).toEqual([]);
		// A global inner type of a global outer type still crosses namespaces.
		const fixture = monorepo(true);
		expect(
			resolveType(fixture, "mgd.Api.In", "/w/force-app/X.cls").map(
				({ file }) => file,
			),
		).toEqual(["/w/managed/src/Api.cls"]);
	});

	it("prefers declared dependencies over undeclared packages", () => {
		const workspace = monorepo();
		expect(
			resolveType(workspace, "shared", "/w/pkgs/sales/Sale.cls"),
		).toMatchObject([
			{ file: "/w/pkgs/core/Shared.cls", visibility: "declared" },
		]);
	});

	it("returns every candidate when a reference is ambiguous", () => {
		const workspace = monorepo();
		expect(resolveType(workspace, "Shared", "/w/force-app/X.cls")).toHaveLength(
			2,
		);
	});

	it("finds inherited members across packages", () => {
		const workspace = monorepo();
		expect(methods(workspace, "Sale", "RUN", "/w/pkgs/sales/X.cls")).toEqual([
			"/w/pkgs/core/Core.cls",
		]);
	});

	it("terminates on cyclic inheritance", () => {
		const workspace = monorepo();
		workspace.update("/w/force-app/A.cls", "class A extends B {}");
		workspace.update("/w/force-app/B.cls", "class B extends A {}");
		expect(methods(workspace, "A", "nope", "/w/force-app/X.cls")).toEqual([]);
	});

	it("reports declaration changes but not body edits", () => {
		const engine = createEngine();
		const file = "/w/force-app/Util.cls";
		engine.updateFile(file, "public class Util { void a() {} }");
		expect(
			engine.updateFile(
				file,
				"// moved\npublic class Util { void a() { go(); } }",
			),
		).toEqual({ kind: "positionsOnly", changedTypes: [] });
		const changedTypes = [{ file, qualifiedName: ["util"] }];
		expect(
			engine.updateFile(file, "public class Util { void z() {} }"),
		).toEqual({ kind: "semanticChange", changedTypes });
		expect(engine.removeFile(file)).toEqual({ kind: "removed", changedTypes });
		expect(engine.typesNamed("Util", "/w/force-app/X.cls")).toEqual([]);
	});
});
