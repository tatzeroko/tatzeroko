import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	isRelevantPath,
	isWalkedFolder,
	normalizePath,
	parseProject,
	scanWorkspace,
	WorkspaceModel,
} from "../src";
import { ApexIndex } from "../src/index/apex-index";
import { PATH_ANSWER_LIMIT } from "../src/workspace/model";

const project = (root: string, manifest: object) =>
	parseProject(`${root}/sfdx-project.json`, JSON.stringify(manifest));

function monorepo() {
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
	const index = new ApexIndex(model);
	const add = (file: string, text: string) => index.update(file, text);
	add("/w/force-app/Util.cls", "public class Util { void a() {} }");
	add("/w/managed/src/Util.cls", "public class Util { void b() {} }");
	add("/w/managed/src/Api.cls", "global class Api { global class In {} }");
	add("/w/pkgs/core/Core.cls", "public virtual class Core { void run() {} }");
	add("/w/pkgs/other/Shared.cls", "public class Shared {}");
	add("/w/pkgs/core/Shared.cls", "public class Shared {}");
	add("/w/pkgs/sales/Sale.cls", "public class Sale extends Core {}");
	return { model, index };
}

describe("WorkspaceModel", () => {
	it("gives files to the deepest project and unit, not to prefix siblings", () => {
		const { model } = monorepo();
		expect(model.projectOf("/w/managed/src/A.cls")?.namespace).toBe("mgd");
		expect(model.projectOf("/w-sibling/src/A.cls")?.root).toBe("/w-sibling");
		expect(model.unitOf("/w/pkgs/core/A.cls")?.packageName).toBe("Core");
		expect(model.unitOf("/w/scripts/A.cls")).toBeUndefined();
	});

	it("answers again alike for every spelling of a path, inside or outside projects", () => {
		const { model } = monorepo();
		for (let round = 0; round < 2; round++) {
			for (const spelling of [
				"/w/pkgs/core/A.cls",
				"\\w\\pkgs\\core\\A.cls",
				"/w/pkgs/core/A.cls/",
			]) {
				expect(model.projectOf(spelling)?.root).toBe("/w");
				expect(model.unitOf(spelling)?.packageName).toBe("Core");
			}
			expect(model.projectOf("/elsewhere/A.cls")).toBeUndefined();
			expect(model.unitOf("/w/scripts/A.cls")).toBeUndefined();
			expect(model.projectOf("/w/scripts/A.cls")?.root).toBe("/w");
		}
	});

	it("keeps answers per model, so a replaced model answers from its own projects", () => {
		const { model } = monorepo();
		const replaced = new WorkspaceModel([
			project("/w", {
				packageDirectories: [{ path: "pkgs/core", package: "Renamed" }],
			}),
		]);
		expect(model.unitOf("/w/pkgs/core/A.cls")?.packageName).toBe("Core");
		expect(replaced.unitOf("/w/pkgs/core/A.cls")?.packageName).toBe("Renamed");
		expect(model.projectOf("/w/managed/src/A.cls")?.namespace).toBe("mgd");
		expect(replaced.projectOf("/w/managed/src/A.cls")?.namespace).toBe("");
	});

	it("stays correct when more paths are asked than it keeps answers for", () => {
		const { model } = monorepo();
		// One path more than the limit drops the answers again and again.
		const paths = Array.from(
			{ length: PATH_ANSWER_LIMIT + 1 },
			(_, i) => `/w/pkgs/${i % 2 ? "core" : "other"}/C${i}.cls`,
		);
		for (let round = 0; round < 2; round++) {
			for (const [i, path] of paths.entries()) {
				if (model.unitOf(path)?.packageName !== (i % 2 ? "Core" : "Other")) {
					expect.fail(`wrong unit for ${path}`);
				}
			}
			expect(model.projectOf("/w/managed/src/A.cls")?.namespace).toBe("mgd");
		}
	});

	it("keeps an alias's version apart from the dependency's name", () => {
		const { model } = monorepo();
		expect(model.unitOf("/w/pkgs/sales/A.cls")?.dependencies).toEqual([
			{ name: "Core", version: "1.2.0-1" },
		]);
	});

	it("resolves dependencies through aliases and package IDs", () => {
		const PKG = "0Ho000000000001AAA";
		const VERSION = "04t000000000002AAA";
		const model = new WorkspaceModel([
			project("/a", {
				packageDirectories: [
					{
						path: "app",
						package: "App",
						dependencies: [
							{ package: "Shared@2.0.0-1" },
							{ package: "04t000000000003" },
							{ package: "04t000000000009AAA" },
						],
					},
				],
				packageAliases: {
					"Shared@2.0.0-1": VERSION,
					"Renamed@1.0.0-1": "04t000000000003AAA",
					Broken: "not an id",
				},
			}),
			// Another project of the workspace builds the package under another alias.
			project("/b", {
				packageDirectories: [{ path: "src", package: "Common" }],
				packageAliases: { Common: PKG, "Common@2.0.0-1": VERSION },
			}),
		]);
		const app = model.unitOf("/a/app/A.cls");
		const common = model.unitOf("/b/src/B.cls");
		expect(app?.dependencies).toEqual([
			{ name: "Shared", versionId: "04t000000000002", version: "2.0.0-1" },
			{ name: "Renamed", versionId: "04t000000000003", version: "1.0.0-1" },
			{ name: "04t000000000009AAA", versionId: "04t000000000009" },
		]);
		expect(common?.packageIds).toEqual(new Set(["0Ho000000000001"]));
		expect(common?.versionIds).toEqual(
			new Map([["04t000000000002", "2.0.0-1"]]),
		);
		expect(model.visibility(app as never, common as never)).toBe("declared");
		expect(model.projects.find((p) => p.root === "/a")?.problems).toEqual([
			"packageAliases Broken is not a package ID",
		]);
	});

	it("resolves a dependency named by package ID, and nothing for an ID no project has", () => {
		const model = new WorkspaceModel([
			project("/byId", {
				packageDirectories: [
					{
						path: "app",
						package: "ById",
						dependencies: [{ package: "0Ho000000000001AAA" }],
					},
				],
			}),
			project("/unmatched", {
				packageDirectories: [
					{
						path: "app",
						package: "Unmatched",
						dependencies: [{ package: "0Ho000000000009AAA" }],
					},
				],
			}),
			project("/b", {
				packageDirectories: [{ path: "src", package: "Common" }],
				packageAliases: { Common: "0Ho000000000001AAA" },
			}),
		]);
		const common = model.unitOf("/b/src/B.cls");
		expect(common?.packageIds).toEqual(new Set(["0Ho000000000001"]));
		const visibilityFrom = (file: string) => {
			const unit = model.unitOf(file);
			expect(unit, file).toBeDefined();
			return model.visibility(unit as never, common as never);
		};
		expect(visibilityFrom("/byId/app/A.cls")).toBe("declared");
		expect(visibilityFrom("/unmatched/app/A.cls")).toBe("undeclared");
	});

	it("reports broken manifests without throwing", () => {
		expect(parseProject("/x/sfdx-project.json", "{").problems).toHaveLength(2);
		expect(
			project("/x", { packageDirectories: [{ path: "../../etc" }] }),
		).toMatchObject({
			units: [],
			problems: [expect.stringMatching(/escapes/)],
		});
	});
});

describe("ApexIndex", () => {
	it("keeps same-named classes of different namespaces apart", () => {
		const { index } = monorepo();
		const at = (from: string) =>
			index.resolveType("Util", from).map((r) => r.file);
		expect(at("/w/force-app/X.cls")).toEqual(["/w/force-app/Util.cls"]);
		expect(at("/w/managed/src/X.cls")).toEqual(["/w/managed/src/Util.cls"]);
	});

	it("crosses namespaces only when qualified and global", () => {
		const { index } = monorepo();
		const from = "/w/force-app/X.cls";
		expect(index.resolveType("mgd.Api", from)).toMatchObject([
			{ file: "/w/managed/src/Api.cls", visibility: "undeclared" },
		]);
		expect(index.resolveType("Api", from)).toEqual([]);
		expect(index.resolveType("mgd.Util", from)).toEqual([]);
	});

	it("reads code outside package directories in its project's namespace", () => {
		const { index } = monorepo();
		const at = (name: string) =>
			index.resolveType(name, "/w/managed/examples/X.cls").map((r) => r.file);
		// As apex-mockery's recipes use its classes: deployed with the project,
		// they would be in its namespace.
		expect(at("Util")).toEqual(["/w/managed/src/Util.cls"]);
		expect(at("Api")).toEqual(["/w/managed/src/Api.cls"]);
		// Outside every project, still nothing namespaced without a prefix.
		expect(index.resolveType("Api", "/elsewhere/X.cls")).toEqual([]);
		// A project class named like a platform type may not be deployed with
		// such code (NebulaLogger's name-shadowing Site): no answer, as before.
		index.update("/w/managed/src/Site.cls", "public class Site {}");
		expect(at("Site")).toEqual([]);
		expect(index.resolveType("Site", "/w/managed/src/X.cls")).toHaveLength(1);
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
		const index = new ApexIndex(model);
		index.update(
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
			index.resolveType(name, from).map(({ file }) => file);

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
		const { index: fixture } = monorepo();
		expect(
			fixture
				.resolveType("mgd.Api.In", "/w/force-app/X.cls")
				.map(({ file }) => file),
		).toEqual(["/w/managed/src/Api.cls"]);
	});

	it("prefers declared dependencies over undeclared packages", () => {
		const { index } = monorepo();
		expect(index.resolveType("shared", "/w/pkgs/sales/Sale.cls")).toMatchObject(
			[{ file: "/w/pkgs/core/Shared.cls", visibility: "declared" }],
		);
	});

	it("returns every candidate when a reference is ambiguous", () => {
		const { index } = monorepo();
		expect(index.resolveType("Shared", "/w/force-app/X.cls")).toHaveLength(2);
	});

	it("finds inherited members across packages", () => {
		const { index } = monorepo();
		const [sale] = index.typesIn("/w/pkgs/sales/Sale.cls");
		expect(index.resolveMember(sale, "RUN")).toMatchObject([
			{ owner: { file: "/w/pkgs/core/Core.cls" } },
		]);
	});

	it("terminates on cyclic inheritance", () => {
		const { index } = monorepo();
		index.update("/w/force-app/A.cls", "class A extends B {}");
		index.update("/w/force-app/B.cls", "class B extends A {}");
		const [a] = index.typesIn("/w/force-app/A.cls");
		expect(index.resolveMember(a, "nope")).toEqual([]);
	});

	it("reports declaration changes but not body edits", () => {
		const { index } = monorepo();
		const file = "/w/force-app/Util.cls";
		const before = index.declarationVersion;
		expect(
			index.update(file, "// moved\npublic class Util { void a() { go(); } }"),
		).toBe(false);
		expect(index.declarationVersion).toBe(before);
		expect(index.update(file, "public class Util { void z() {} }")).toBe(true);
		expect(index.remove(file)).toBe(true);
		expect(index.resolveType("Util", "/w/force-app/X.cls")).toEqual([]);
	});
});

describe("scanWorkspace", () => {
	it("collects projects and sources, skipping hidden and dependency folders", async () => {
		const root = normalizePath(
			fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz core "))),
		);
		const write = (file: string, text: string) => {
			fs.mkdirSync(path.dirname(`${root}/${file}`), { recursive: true });
			fs.writeFileSync(`${root}/${file}`, text);
		};
		try {
			write("sfdx-project.json", '{"packageDirectories":[{"path":"f"}]}');
			write("f/classes/A.cls", "class A {}");
			write("f/lwc/btn/btn.js", "");
			write("f/lwc/btn/btn.js-meta.xml", "<isExposed>true</isExposed>");
			write("f/lwc/btn/__tests__/btn.test.js", "");
			write("node_modules/x/B.cls", "class B {}");
			write(".sfdx/C.cls", "class C {}");
			const scan = await scanWorkspace([root, root]);
			expect(scan.model.projects).toHaveLength(1);
			expect(scan.apexFiles).toEqual([`${root}/f/classes/A.cls`]);
			expect(scan.lwcFiles).toEqual([
				`${root}/f/lwc/btn/btn.js`,
				`${root}/f/lwc/btn/btn.js-meta.xml`,
			]);
			expect(isRelevantPath(root, `${root}/f/classes/A.cls`)).toBe(true);
			expect(isRelevantPath(root, `${root}/f/lwc/btn/btn.js-meta.xml`)).toBe(
				true,
			);
			expect(isRelevantPath(root, `${root}/node_modules/x/B.cls`)).toBe(false);
			expect(isRelevantPath(root, `${root}/.git/index`)).toBe(false);
			// Only below the root: not beside it, above it or elsewhere.
			expect(isRelevantPath(root, `${root}-other/f/classes/A.cls`)).toBe(false);
			expect(isRelevantPath(root, "/elsewhere/old/A.cls")).toBe(false);
			expect(isRelevantPath(root, path.dirname(root))).toBe(false);
			expect(isRelevantPath(`${root}/`, `${root}/f/classes/A.cls`)).toBe(true);
			expect(isRelevantPath("/", "/f/classes/A.cls")).toBe(true);
			// The folders the walk entered, and those it skipped.
			expect(isWalkedFolder(root, `${root}/f/classes.bak`)).toBe(true);
			expect(isWalkedFolder(root, `${root}/f/lwc/btn/__tests__`)).toBe(true);
			expect(isWalkedFolder(root, `${root}/node_modules/x`)).toBe(false);
			expect(isWalkedFolder(root, `${root}/f/__tests__`)).toBe(false);
			expect(isWalkedFolder(root, `${root}/.sfdx`)).toBe(false);
			expect(isWalkedFolder(root, root)).toBe(false);
			expect(isWalkedFolder(root, `${root}-other/f`)).toBe(false);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
