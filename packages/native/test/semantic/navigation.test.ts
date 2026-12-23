import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	type HostWorkspace,
	parseProject,
	WorkspaceModel,
} from "../../../core/src";
import {
	type Certainty,
	describeQuery,
	type ExpectedItem,
	type Feature,
	type Fixture,
	fixtureDirectories,
	loadFixture,
	type PlaceQuery,
	parseExpectations,
	type Query,
	stripMarkers,
} from "../navigation/format";
import { BUILD, createWorkspace } from "./host";

/*
 * Runs the navigation expectations of test/navigation/fixtures on the build
 * under test. A query whose feature has a checker below is checked against
 * today's answer; any other query is pending specification. README.md beside
 * the fixtures describes the format and how a feature becomes checked.
 */

const FIXTURES = join(__dirname, "..", "navigation", "fixtures");

/** A fixture indexed by the build under test. */
type Loaded = {
	readonly fixture: Fixture;
	readonly workspace: HostWorkspace;
	/** Marker names by `file\0offset`, to name what an answer points at. */
	readonly markerNames: ReadonlyMap<string, string>;
};

/** What an answer says, in the terms of the expectation. */
type Observed = {
	readonly items: ReadonlyArray<ExpectedItem>;
	readonly complete?: boolean;
};

/**
 * A feature the engine or core answers today, and how its answer reads as
 * an expectation. `declines` says why a query cannot be checked this way,
 * which keeps it as specification.
 */
type Checker = {
	/** Says how the answer is obtained when it only approximates the feature. */
	readonly approximation?: string;
	readonly declines?: (query: PlaceQuery, loaded: Loaded) => string | undefined;
	readonly observe: (query: PlaceQuery, loaded: Loaded) => Promise<Observed>;
};

function load(directory: string): Loaded {
	const name = directory.split(/[\\/]/).pop() ?? directory;
	const fixture = loadFixture(directory, `/fixtures/${name}`);
	const workspace = createWorkspace();
	workspace.setModel(
		new WorkspaceModel(
			[...fixture.projects].map(([path, text]) => parseProject(path, text)),
		),
	);
	for (const [path, text] of fixture.sources) {
		workspace.update(path, text);
	}

	const markerNames = new Map<string, string>();
	for (const [markerName, marker] of fixture.markers) {
		markerNames.set(`${marker.file}\0${marker.offset}`, markerName);
	}
	return { fixture, workspace, markerNames };
}

/** The asked marker's file, text and offset. */
function placeOf(loaded: Loaded, markerName: string) {
	const marker = loaded.fixture.markers.get(markerName);
	const text = marker && loaded.fixture.sources.get(marker.file);
	if (!marker || text === undefined) {
		throw new Error(`no marker ${markerName}`);
	}
	return { file: marker.file, text, offset: marker.offset };
}

/**
 * The marker at a place an answer gives, or the place itself when no marker
 * stands there, so that an unexpected answer reads in the failure.
 */
function nameOf(loaded: Loaded, file: string, offset: number): string {
	const markerName = loaded.markerNames.get(`${file}\0${offset}`);
	if (markerName) {
		return markerName;
	}
	const text = loaded.fixture.sources.get(file) ?? "";
	const word = /^[A-Za-z0-9_]*/.exec(text.slice(offset))?.[0];
	return `${file.slice(loaded.fixture.root.length + 1)}@${offset} "${word}"`;
}

function apexOf(loaded: Loaded) {
	const apex = loaded.workspace.apex;
	if (!apex) {
		throw new Error(`the ${BUILD} build loaded no Apex engine`);
	}
	return apex;
}

const CHECKERS: Partial<Record<Feature, Checker>> = {
	/*
	 * Definitions carry no certainty, so it is read from how many candidates
	 * there are: one is confirmed, several are ambiguous, none leaves the
	 * asked place unresolved.
	 */
	definition: {
		observe: async (query, loaded) => {
			const { file, text, offset } = placeOf(loaded, query.at);
			const spans = loaded.workspace.definitions(file, text, offset);
			if (spans.length === 0) {
				return { items: [{ at: query.at, class: "unresolved" }] };
			}
			const certainty: Certainty =
				spans.length === 1 ? "confirmed" : "ambiguous";
			return {
				items: spans.map((span) => ({
					at: nameOf(loaded, span.file, span.offset),
					class: certainty,
				})),
			};
		},
	},

	/*
	 * A certain direct use is confirmed; a certain use through dispatch or an
	 * override reaches the declaration only possibly; a use that also fits
	 * an unrelated declaration is ambiguous; an undecided one is unresolved.
	 */
	references: {
		observe: async (query, loaded) => {
			const { file, text, offset } = placeOf(loaded, query.at);
			const report = await loaded.workspace.references(
				file,
				text,
				offset,
				async (path) => loaded.fixture.sources.get(path),
			);
			const items: ExpectedItem[] = report.references.map((reference) => {
				let certainty: Certainty = "ambiguous";
				if (reference.certain) {
					certainty =
						reference.relation === "direct" ? "confirmed" : "possible";
				}
				return {
					at: nameOf(loaded, reference.file, reference.offset),
					class: certainty,
					relation: reference.relation,
				};
			});
			for (const span of report.undecided) {
				items.push({
					at: nameOf(loaded, span.file, span.offset),
					class: "unresolved",
				});
			}
			return { items, complete: report.complete };
		},
	},

	/*
	 * The engine's `relations` lists, for a method, the declarations that
	 * override it (`override`), which are its implementations other than
	 * itself, and whether the family may extend outside the workspace. It
	 * has no certainty classes and never lists the method itself.
	 */
	implementations: {
		approximation: "approximated by relations",
		declines: (query, loaded) => {
			const { file, text, offset } = placeOf(loaded, query.at);
			const isMethod = apexOf(loaded)
				.namesAt(file, text, offset)
				.names.some(
					(name) =>
						name.kind === "declared" &&
						name.file === file &&
						name.offset === offset &&
						name.member?.kind === "method",
				);
			if (!isMethod) {
				return "relations answers only for methods";
			}
			if (query.expect.items.some((item) => item.class !== "confirmed")) {
				return "relations has no certainty classes";
			}
			if (query.expect.items.some((item) => item.at === query.at)) {
				return "relations never lists the method itself";
			}
			if (query.expect.outside?.length) {
				return "relations lists no outside names";
			}
			return undefined;
		},
		observe: async (query, loaded) => {
			const { file, offset } = placeOf(loaded, query.at);
			const relations = apexOf(loaded).relations([{ file, offset }]);
			return {
				items: relations.related
					.filter((related) => related.relation === "override")
					.map((related) => ({
						at: nameOf(loaded, related.file, related.offset),
						class: "confirmed" as const,
					})),
				complete: relations.isComplete,
			};
		},
	},
};

/** One line per item, sorted, so that a wrong class or place shows in a diff. */
function itemLines(items: ReadonlyArray<ExpectedItem>): string[] {
	return items
		.map((item) =>
			[
				item.class,
				item.at,
				item.relation && `relation ${item.relation}`,
				item.from && `from ${item.from}`,
				item.via && `via ${item.via}`,
			]
				.filter(Boolean)
				.join(" "),
		)
		.sort();
}

/** Throws when today's answer differs from the expectation. */
async function check(checker: Checker, query: PlaceQuery, loaded: Loaded) {
	const observed = await checker.observe(query, loaded);
	expect(
		{ items: itemLines(observed.items), complete: observed.complete },
		`${loaded.fixture.name}: ${describeQuery(query)}`,
	).toEqual({
		items: itemLines(query.expect.items),
		complete: query.expect.complete,
	});
}

/** How a query runs: checked by a checker, or pending with a reason. */
type Plan =
	| { readonly checker: Checker; readonly query: PlaceQuery }
	| { readonly pending: string };

function planOf(query: Query, loaded: Loaded): Plan {
	if (
		query.feature === "documentSymbols" ||
		query.feature === "workspaceSymbols"
	) {
		return { pending: `no ${query.feature} yet` };
	}
	const checker = CHECKERS[query.feature];
	if (!checker) {
		return { pending: `no ${query.feature} yet` };
	}
	const declined = checker.declines?.(query, loaded);
	return declined === undefined ? { checker, query } : { pending: declined };
}

function register(query: Query, loaded: Loaded) {
	const title = describeQuery(query);
	const plan = planOf(query, loaded);
	if ("pending" in plan) {
		if (query.divergence) {
			it(`${title}: a divergence needs a checked query`, () => {
				throw new Error(`${title} is not checked (${plan.pending})`);
			});
			return;
		}
		it.todo(`${title}: specification, ${plan.pending}`);
		return;
	}

	const { checker } = plan;
	const label = checker.approximation ? ` (${checker.approximation})` : "";
	if (query.divergence) {
		it.fails(`${title}${label}: known divergence`, () =>
			check(checker, plan.query, loaded));
		return;
	}
	it(`${title}${label}`, () => check(checker, plan.query, loaded));
}

describe(`navigation expectations on the ${BUILD} build`, () => {
	for (const directory of fixtureDirectories(FIXTURES)) {
		const loaded = load(directory);
		describe(loaded.fixture.name, () => {
			for (const query of loaded.fixture.queries) {
				register(query, loaded);
			}
		});
	}
});

describe("the expectation format", () => {
	it("removes markers, so the engine reads text without them", () => {
		const { text, markers } = stripMarkers(
			"class /*@A*/A { void /*@A.m*/m() {} }",
			"/f/A.cls",
		);
		expect(text).toBe("class A { void m() {} }");
		expect(markers.get("A")).toEqual({ file: "/f/A.cls", offset: 6 });
		expect(markers.get("A.m")).toEqual({ file: "/f/A.cls", offset: 15 });
	});

	it("refuses a marker that is not directly before a token", () => {
		expect(() => stripMarkers("class /*@A*/ A {}", "/f/A.cls")).toThrow(
			/not directly before a token/,
		);
	});

	it("refuses unknown fields, markers and classes", () => {
		const markers = new Map([["a", { file: "/f/A.cls", offset: 0 }]]);
		const files = new Set(["A.cls"]);
		const parse = (query: unknown) =>
			parseExpectations({ description: "", queries: [query] }, markers, files);
		const item = { at: "a", class: "confirmed" };
		expect(() =>
			parse({ feature: "definition", at: "a", expect: { items: [item] } }),
		).not.toThrow();
		expect(() =>
			parse({ feature: "definition", at: "b", expect: { items: [item] } }),
		).toThrow(/no marker b/);
		expect(() =>
			parse({
				feature: "definition",
				at: "a",
				expect: { items: [{ ...item, class: "likely" }] },
			}),
		).toThrow(/unknown class likely/);
		expect(() =>
			parse({
				feature: "definition",
				at: "a",
				expect: { items: [], complet: true },
			}),
		).toThrow(/unknown field complet/);
		expect(() =>
			parse({ feature: "references", at: "a", expect: { items: [] } }),
		).toThrow(/missing complete/);
	});

	it("fails a checked query on a wrong certainty class, not only a wrong place", async () => {
		const loaded = load(join(FIXTURES, "overloads"));
		const query = loaded.fixture.queries.find(
			(candidate): candidate is PlaceQuery =>
				candidate.feature === "definition" && candidate.at === "site.null",
		);
		const checker = CHECKERS.definition;
		if (!query || !checker) {
			throw new Error("the overloads fixture lost its null call");
		}
		await check(checker, query, loaded);

		const confirmed: PlaceQuery = {
			...query,
			expect: {
				items: query.expect.items.map((item) => ({
					...item,
					class: "confirmed",
				})),
			},
		};
		await expect(check(checker, confirmed, loaded)).rejects.toThrow();
	});
});
