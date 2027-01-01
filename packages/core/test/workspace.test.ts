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
	return { model };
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

describe("scanWorkspace", () => {
	it("rejects scan concurrency that cannot make progress", async () => {
		for (const concurrency of [
			0,
			-1,
			1.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
		]) {
			await expect(scanWorkspace([], concurrency)).rejects.toThrow(
				"scan concurrency must be a positive integer",
			);
		}
	});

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
			write("f/lwc/btn/utils/format.js", "");
			write("f/lwc/btn/__tests__/btn.test.js", "");
			write("node_modules/x/B.cls", "class B {}");
			write(".sfdx/C.cls", "class C {}");
			const scan = await scanWorkspace([root, root]);
			expect(scan.model.projects).toHaveLength(1);
			expect(scan.apexFiles).toEqual([`${root}/f/classes/A.cls`]);
			expect(scan.lwcFiles).toEqual([
				`${root}/f/lwc/btn/btn.js`,
				`${root}/f/lwc/btn/btn.js-meta.xml`,
				`${root}/f/lwc/btn/utils/format.js`,
			]);
			expect(isRelevantPath(root, `${root}/f/classes/A.cls`)).toBe(true);
			expect(isRelevantPath(root, `${root}/f/lwc/btn/btn.js-meta.xml`)).toBe(
				true,
			);
			expect(isRelevantPath(root, `${root}/f/lwc/btn/utils/format.js`)).toBe(
				true,
			);
			expect(
				isRelevantPath(root, `${root}/f/lwc/btn/__tests__/btn.test.js`),
			).toBe(true);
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
