import { describe, expect, it } from "vitest";
import { parseProject, WorkspaceModel } from "../src";
import type { NamedKind } from "../src/metadata/named";
import { type IndexedNamed, NamedIndex } from "../src/metadata/named-index";

const project = (root: string, manifest: object) =>
	parseProject(`${root}/sfdx-project.json`, JSON.stringify(manifest));

/**
 * `/a` declares a dependency on `/b`'s package; `/c` is an unrelated project
 * of the same (empty) namespace; `/n` is namespaced.
 */
function model({ aDependsOnB = true } = {}) {
	return new WorkspaceModel([
		project("/a", {
			packageDirectories: [
				{
					path: "app",
					package: "App",
					dependencies: aDependsOnB ? [{ package: "Base" }] : [],
				},
			],
		}),
		project("/b", { packageDirectories: [{ path: "src", package: "Base" }] }),
		project("/c", { packageDirectories: [{ path: "src", package: "Other" }] }),
		project("/n", {
			namespace: "ns",
			packageDirectories: [{ path: "src", package: "Managed" }],
		}),
	]);
}

const labels = (...names: string[]) =>
	`<CustomLabels>${names
		.map((name) => {
			const [fullName, isProtected] = name.split(":");
			return `<labels><fullName>${fullName}</fullName>${
				isProtected ? "<protected>true</protected>" : ""
			}<value>v</value></labels>`;
		})
		.join("")}</CustomLabels>`;

const A_LABELS = "/a/app/labels/CustomLabels.labels-meta.xml";
const A_MORE = "/a/app/labels/More.labels-meta.xml";
const B_LABELS = "/b/src/labels/CustomLabels.labels-meta.xml";
const C_LABELS = "/c/src/labels/CustomLabels.labels-meta.xml";
const N_LABELS = "/n/src/labels/CustomLabels.labels-meta.xml";
const OUTSIDE_LABELS = "/elsewhere/labels/CustomLabels.labels-meta.xml";
const FROM_A = "/a/app/classes/X.cls";
const FROM_B = "/b/src/classes/X.cls";
const FROM_C = "/c/src/classes/X.cls";
const FROM_N = "/n/src/classes/X.cls";

/** File and offset of each answer, which says which definition it is. */
const where = (found: IndexedNamed[]) =>
	found.map(({ file, offset }) => `${file}@${offset}`);

const label = (
	index: NamedIndex,
	name: string,
	from: string,
	namespace?: string,
) => index.resolve("label", namespace, name, from);

/**
 * What `resolve` answered before it had an index by name: a filter over every
 * definition. Kept to check that the index changes no answer, order included.
 */
function resolveByScanning(
	index: NamedIndex,
	workspaceModel: WorkspaceModel,
	kind: NamedKind,
	namespace: string | undefined,
	name: string,
	from: string,
): IndexedNamed[] {
	const project = workspaceModel.projectOf(from);
	if (!project) {
		return [];
	}

	const ownNamespace = project.namespace.toLowerCase();
	const wantedNamespace =
		namespace === undefined || namespace.toLowerCase() === "c"
			? ownNamespace
			: namespace.toLowerCase();
	const found = [...index.all()].filter(
		(definition) =>
			definition.kind === kind &&
			definition.name.toLowerCase() === name.toLowerCase() &&
			definition.project.namespace.toLowerCase() === wantedNamespace &&
			(wantedNamespace !== ownNamespace ||
				workspaceModel.reaches(project, definition.file)) &&
			!(definition.protected === true && wantedNamespace !== ownNamespace),
	);
	const foundInProject = found.filter(
		(definition) => definition.project === project,
	);
	return foundInProject.length > 0 ? foundInProject : found;
}

describe("named index", () => {
	it("follows a file's definitions as it changes", () => {
		const index = new NamedIndex(model());
		index.update(A_LABELS, labels("Greeting"));
		expect(where(label(index, "GREETING", FROM_A))).toHaveLength(1);

		// Renamed: the old name is gone, the new one is found.
		index.update(A_LABELS, labels("Welcome"));
		expect(label(index, "Greeting", FROM_A)).toEqual([]);
		expect(label(index, "welcome", FROM_A)).toMatchObject([
			{ name: "Welcome", file: A_LABELS },
		]);

		// Emptied, then filled again.
		index.update(A_LABELS, labels());
		expect(label(index, "Welcome", FROM_A)).toEqual([]);
		index.update(A_LABELS, labels("Welcome"));
		expect(label(index, "Welcome", FROM_A)).toHaveLength(1);

		// A name of another kind is not a label.
		index.update(
			"/a/app/customPermissions/Welcome.customPermission-meta.xml",
			"<CustomPermission/>",
		);
		expect(label(index, "Welcome", FROM_A)).toMatchObject([{ kind: "label" }]);
		expect(
			index.resolve("customPermission", undefined, "welcome", FROM_A),
		).toMatchObject([{ kind: "customPermission" }]);
	});

	it("forgets removed files, and only them", () => {
		const index = new NamedIndex(model());
		index.update(A_LABELS, labels("Greeting", "Farewell"));
		index.update(A_MORE, labels("Greeting"));

		expect(index.remove(A_LABELS)).toBe(true);
		expect(index.remove(A_LABELS)).toBe(false);
		expect(where(label(index, "Greeting", FROM_A))).toEqual([
			`${A_MORE}@${labels("Greeting").indexOf("Greeting")}`,
		]);
		expect(label(index, "Farewell", FROM_A)).toEqual([]);

		expect(index.remove(A_MORE)).toBe(true);
		expect(label(index, "Greeting", FROM_A)).toEqual([]);
		expect([...index.all()]).toEqual([]);
	});

	it("keeps every duplicate, in file order and then offset order", () => {
		const index = new NamedIndex(model());
		index.update(A_LABELS, labels("Twice", "twice"));
		index.update(A_MORE, labels("TWICE"));
		const firstOrder = where(label(index, "Twice", FROM_A));
		expect(firstOrder).toHaveLength(3);
		expect(firstOrder.slice(0, 2).every((at) => at.startsWith(A_LABELS))).toBe(
			true,
		);

		// A file indexed again keeps its place; one removed and added goes last.
		index.update(A_LABELS, labels("Twice", "twice"));
		expect(where(label(index, "Twice", FROM_A))).toEqual(firstOrder);
		index.remove(A_LABELS);
		index.update(A_LABELS, labels("Twice", "twice"));
		expect(where(label(index, "Twice", FROM_A))).toEqual([
			...firstOrder.slice(2),
			...firstOrder.slice(0, 2),
		]);
	});

	it("answers only from projects a file can see", () => {
		const index = new NamedIndex(model());
		index.update(B_LABELS, labels("Shared", "Base"));
		index.update(C_LABELS, labels("Shared", "Base"));
		index.update(N_LABELS, labels("Shared", "Hidden:protected"));
		index.update(OUTSIDE_LABELS, labels("Shared"));

		// `/a` sees `/b`, which it declares, but not `/c`.
		expect(where(label(index, "Base", FROM_A))).toEqual(
			where(label(index, "Base", FROM_B)),
		);
		expect(label(index, "Base", FROM_A)).toMatchObject([{ file: B_LABELS }]);
		expect(label(index, "Base", FROM_C)).toMatchObject([{ file: C_LABELS }]);

		// A project's own definition outranks one it depends on.
		index.update(A_LABELS, labels("Base"));
		expect(label(index, "Base", FROM_A)).toMatchObject([{ file: A_LABELS }]);

		// Another namespace, written out; its protected labels stay inside it.
		expect(label(index, "Shared", FROM_A, "ns")).toMatchObject([
			{ file: N_LABELS },
		]);
		expect(label(index, "Hidden", FROM_A, "NS")).toEqual([]);
		expect(label(index, "Hidden", FROM_N, "c")).toMatchObject([
			{ file: N_LABELS },
		]);
		expect(label(index, "Hidden", FROM_N)).toHaveLength(1);

		// Files outside every project declare nothing and ask nothing.
		expect(where(label(index, "Shared", FROM_C)).includes(OUTSIDE_LABELS)).toBe(
			false,
		);
		expect(label(index, "Shared", "/elsewhere/X.cls")).toEqual([]);
	});

	it("answers from the current model, keeping its definitions", () => {
		const index = new NamedIndex(model());
		index.update(B_LABELS, labels("Base"));
		index.update(OUTSIDE_LABELS, labels("Base"));
		expect(label(index, "Base", FROM_A)).toHaveLength(1);

		index.setModel(model({ aDependsOnB: false }));
		expect(label(index, "Base", FROM_A)).toEqual([]);

		// A project appears around a file that was outside every project.
		index.setModel(
			new WorkspaceModel([
				...model().projects,
				project("/elsewhere", { packageDirectories: [{ path: "labels" }] }),
			]),
		);
		expect(label(index, "Base", "/elsewhere/labels/X.cls")).toMatchObject([
			{ file: OUTSIDE_LABELS },
		]);
	});

	it("answers as a scan over every definition would", () => {
		const workspaceModel = model();
		const index = new NamedIndex(workspaceModel);
		const files = [A_LABELS, A_MORE, B_LABELS, C_LABELS, N_LABELS];
		const names = ["One", "two", "Three:protected"];
		const asked = [FROM_A, FROM_B, FROM_C, FROM_N, "/elsewhere/X.cls"];

		// Updates, renames and removals in a fixed, varied order.
		for (let step = 0; step < 60; step++) {
			const file = files[(step * 7) % files.length];
			if (step % 5 === 4) {
				index.remove(file);
			} else {
				index.update(
					file,
					labels(...names.filter((_, i) => (step + i) % 3 !== 0)),
				);
			}

			for (const from of asked) {
				for (const namespace of [undefined, "c", "ns", "NS"]) {
					for (const name of ["one", "TWO", "three", "four"]) {
						expect(
							where(index.resolve("label", namespace, name, from)),
							`step ${step} ${from} ${namespace}.${name}`,
						).toEqual(
							where(
								resolveByScanning(
									index,
									workspaceModel,
									"label",
									namespace,
									name,
									from,
								),
							),
						);
					}
				}
			}
		}
	});
});
