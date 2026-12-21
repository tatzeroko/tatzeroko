import { describe, expect, it } from "vitest";
import { parseProject, WorkspaceModel } from "../../../core/src";
import type { SourceUnit } from "../../../core/src/workspace/model";
import { createWorkspace } from "./host";

const project = (root: string, manifest: object) =>
	parseProject(`${root}/sfdx-project.json`, JSON.stringify(manifest));

// Synthetic IDs. Like this one, Nebula Logger's manifest lists an alias and
// ID for every version it released.
const NEBULA_PACKAGE = "0Ho000000NEBULA";
const NEBULA_4_14_0 = "04t000000414000";
const NEBULA_4_19_5 = "04t000000419500";

/** Nebula Logger's source, at its next version, as a checkout holds it. */
const nebula = (root: string, versionNumber = "4.19.5.NEXT") =>
	project(root, {
		namespace: "",
		packageDirectories: [
			{ path: "nebula-logger/core", package: "Nebula Logger", versionNumber },
		],
		packageAliases: {
			"Nebula Logger": NEBULA_PACKAGE,
			"Nebula Logger@4.14.0-0": NEBULA_4_14_0,
			"Nebula Logger@4.19.5-0": NEBULA_4_19_5,
		},
	});

/** A project whose one package depends on Nebula Logger by an alias. */
const consumer = (root: string, alias: string, versionId: string) =>
	project(root, {
		packageDirectories: [
			{ path: "app", package: "App", dependencies: [{ package: alias }] },
		],
		packageAliases: { [alias]: versionId },
	});

function unitOf(model: WorkspaceModel, file: string): SourceUnit {
	const unit = model.unitOf(file);
	expect(unit, file).toBeDefined();
	return unit as SourceUnit;
}

describe("Package versions: workspace source for a pinned dependency", () => {
	it("navigates a 4.14.0 pin to 4.19.5 source without calling it 4.14.0", () => {
		const model = new WorkspaceModel([
			consumer("/consumer", "Nebula Logger@4.14.0-0", NEBULA_4_14_0),
			nebula("/nebula"),
		]);
		const app = unitOf(model, "/consumer/app/A.cls");
		const logger = unitOf(model, "/nebula/nebula-logger/core/Logger.cls");

		// Local source still answers navigation.
		expect(model.visibility(app, logger)).toBe("declared");
		const workspace = createWorkspace();
		workspace.setModel(model);
		workspace.update(
			"/nebula/nebula-logger/core/Logger.cls",
			"global class Logger {}",
		);
		expect(
			workspace.apex?.resolveDeclarationTypes("Logger", "/consumer/app/A.cls"),
		).toMatchObject([{ visibility: "declared" }]);

		// It stands in for the pinned version; it is not that version.
		expect(model.links(app)).toEqual([
			{
				dependency: {
					name: "Nebula Logger",
					versionId: NEBULA_4_14_0,
					version: "4.14.0-0",
				},
				sources: [logger],
				compatibility: "unknown",
			},
		]);
		expect(logger.versionNumber).toBe("4.19.5.NEXT");
		// The historical alias names 4.14.0's ID; it describes a release, not the source.
		expect(logger.versionIds.get(NEBULA_4_14_0)).toBe("4.14.0-0");
		expect(logger.packageIds).toEqual(new Set([NEBULA_PACKAGE]));
	});

	it("claims no match when the pinned and local version numbers agree", () => {
		const model = new WorkspaceModel([
			consumer("/consumer", "Nebula Logger@4.19.5-0", NEBULA_4_19_5),
			nebula("/nebula", "4.19.5.0"),
		]);
		const [link] = model.links(unitOf(model, "/consumer/app/A.cls"));
		expect(link.compatibility).toBe("unknown");
		expect(link.dependency.version).toBe("4.19.5-0");
	});

	it("keeps sibling packages of a monorepo navigable at their next version", () => {
		const model = new WorkspaceModel([
			project("/mono", {
				packageDirectories: [
					{ path: "core", package: "Core", versionNumber: "1.3.0.NEXT" },
					{
						path: "sales",
						package: "Sales",
						versionNumber: "2.0.0.NEXT",
						dependencies: [{ package: "Core", versionNumber: "1.2.0.LATEST" }],
					},
				],
			}),
		]);
		const sales = unitOf(model, "/mono/sales/S.cls");
		const core = unitOf(model, "/mono/core/C.cls");

		expect(model.visibility(sales, core)).toBe("declared");
		expect(model.links(sales)).toEqual([
			{
				dependency: { name: "Core", version: "1.2.0.LATEST" },
				sources: [core],
				compatibility: "unknown",
			},
		]);
	});

	it("records each consumer's own pin of one source", () => {
		const model = new WorkspaceModel([
			consumer("/old", "Nebula Logger@4.14.0-0", NEBULA_4_14_0),
			consumer("/new", "Nebula Logger@4.19.5-0", NEBULA_4_19_5),
			nebula("/nebula"),
		]);
		const logger = unitOf(model, "/nebula/nebula-logger/core/L.cls");
		const pinOf = (file: string) =>
			model.links(unitOf(model, file)).map(({ dependency, sources }) => ({
				version: dependency.version,
				sources: sources.map((unit) => unit.root),
			}));

		expect(pinOf("/old/app/A.cls")).toEqual([
			{ version: "4.14.0-0", sources: [logger.root] },
		]);
		expect(pinOf("/new/app/A.cls")).toEqual([
			{ version: "4.19.5-0", sources: [logger.root] },
		]);
	});

	it("lists every checkout of a package that the workspace holds twice", () => {
		const model = new WorkspaceModel([
			consumer("/consumer", "Nebula Logger@4.14.0-0", NEBULA_4_14_0),
			nebula("/nebula-old", "4.14.0.NEXT"),
			nebula("/nebula-new"),
		]);
		const [link] = model.links(unitOf(model, "/consumer/app/A.cls"));
		expect(link.sources.map((unit) => unit.versionNumber).sort()).toEqual([
			"4.14.0.NEXT",
			"4.19.5.NEXT",
		]);
		expect(link.compatibility).toBe("unknown");
	});

	it("links no source to an unrelated package", () => {
		const model = new WorkspaceModel([
			// Another package at the same version number, under another ID.
			consumer("/consumer", "Other Logger@4.14.0-0", "04t000000000001AAA"),
			nebula("/nebula"),
		]);
		const app = unitOf(model, "/consumer/app/A.cls");
		const logger = unitOf(model, "/nebula/nebula-logger/core/L.cls");

		expect(model.visibility(app, logger)).toBe("undeclared");
		expect(model.links(app)).toEqual([
			{
				dependency: {
					name: "Other Logger",
					versionId: "04t000000000001",
					version: "4.14.0-0",
				},
				sources: [],
				compatibility: "unknown",
			},
		]);
	});
});
