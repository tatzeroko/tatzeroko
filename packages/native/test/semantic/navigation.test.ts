import { join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { TextDocument } from "vscode-languageserver-textdocument";
import {
	type HostWorkspace,
	parseProject,
	type Span,
	WorkspaceModel,
} from "../../../core/src";
import type {
	ApexDocumentSymbol,
	ApexItem,
} from "../../../core/src/apex/engine";
// The language server's own mapping, not a copy: the fixtures state what an
// editor receives (LSP kinds, details, ranges), and a copy here could agree
// with the fixtures while the server drifts from both.
import { toDocumentSymbols } from "../../../language-server/src/document-symbols";
import {
	type Certainty,
	type DocumentSymbolsQuery,
	describeQuery,
	type ExpectedItem,
	type ExpectedSymbol,
	type ExpectedWorkspaceSymbol,
	type Feature,
	type Fixture,
	fixtureDirectories,
	loadFixture,
	type PlaceQuery,
	type Query,
	type SymbolKind,
	type WorkspaceSymbolsQuery,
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
	readonly outside?: ReadonlyArray<string>;
};

/**
 * A feature the engine or core answers today, and how its answer reads as
 * an expectation. `declines` says why a query cannot be checked this way,
 * which keeps it as specification.
 */
type Checker = {
	/**
	 * Says how the answer to a query is obtained when it only approximates
	 * the feature.
	 */
	readonly approximation?: (
		query: PlaceQuery,
		loaded: Loaded,
	) => string | undefined;
	/**
	 * Every item signature (`class`, or `class relation` in references) its
	 * mapping can produce. A query expecting any other could never pass.
	 */
	readonly expresses: ReadonlySet<string>;
	/** Whether its answer names what lies outside the workspace. */
	readonly observesOutside: boolean;
	readonly declines?: (query: PlaceQuery, loaded: Loaded) => string | undefined;
	readonly observe: (query: PlaceQuery, loaded: Loaded) => Promise<Observed>;
};

function load(directory: string): Loaded {
	const fixture = loadFixture(directory, "/fixtures");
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

/**
 * The caller a call hierarchy is prepared from: the engine's `itemsAt` at a
 * marker, which must give one confirmed declaration.
 */
function callerAt(loaded: Loaded, markerName: string): ApexItem {
	const { file, text, offset } = placeOf(loaded, markerName);
	const { items } = apexOf(loaded).itemsAt(file, text, offset);
	const [only] = items;
	if (items.length !== 1 || only.class !== "confirmed") {
		throw new Error(
			`${markerName}: itemsAt gave ${items.length} items, not one confirmed`,
		);
	}
	return only.item;
}

const CHECKERS: Partial<Record<Feature, Checker>> = {
	/*
	 * Definitions carry no certainty, so it is read from how many candidates
	 * there are: one is confirmed, several are ambiguous, none leaves the
	 * asked place unresolved.
	 */
	definition: {
		expresses: new Set(["confirmed", "ambiguous", "unresolved"]),
		observesOutside: false,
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
	 * override reaches the declaration only possibly; a use whose only
	 * candidate is unfinished is incomplete; a use that also fits an
	 * unrelated declaration is ambiguous; an undecided one is unresolved.
	 */
	references: {
		expresses: new Set([
			"confirmed direct",
			"possible mayDispatch",
			"possible override",
			"ambiguous direct",
			"ambiguous mayDispatch",
			"ambiguous override",
			"incomplete direct",
			"unresolved",
		]),
		observesOutside: false,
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
				if (reference.incomplete) {
					// The report's contract: an incomplete use is never certain.
					if (reference.certain) {
						throw new Error(
							`${nameOf(loaded, reference.file, reference.offset)}: an incomplete use is reported certain`,
						);
					}
					certainty = "incomplete";
				} else if (reference.certain) {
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
	 * A type's implementations are the engine's `implementationsAt`, whose
	 * items are all confirmed. A method's are approximated: the engine's
	 * `relations` lists the declarations that override it (`override`),
	 * which are its implementations other than itself, and whether the
	 * family may extend outside the workspace. It has no certainty classes
	 * and never lists the method itself.
	 */
	implementations: {
		approximation: (query, loaded) =>
			isTypeAt(loaded, query.at) ? undefined : "approximated by relations",
		expresses: new Set(["confirmed"]),
		observesOutside: false,
		declines: (query, loaded) => {
			if (isTypeAt(loaded, query.at)) {
				return undefined;
			}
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
			if (query.expect.items.some((item) => item.at === query.at)) {
				return "relations never lists the method itself";
			}
			return undefined;
		},
		observe: async (query, loaded) => {
			const { file, text, offset } = placeOf(loaded, query.at);
			if (isTypeAt(loaded, query.at)) {
				const answer = apexOf(loaded).implementationsAt(file, text, offset);
				if (!answer) {
					throw new Error(`no implementations at ${query.at}`);
				}
				return {
					items: answer.items.map(({ item, class: certainty }) => ({
						at: nameOf(loaded, item.file, item.nameOffset),
						class: certainty,
					})),
					complete: answer.complete,
					outside: answer.outside ?? [],
				};
			}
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

	/*
	 * Outgoing calls are the engine's `callsFrom`, asked of the caller the
	 * query's marker declares. Each callee is an item per call site, with its
	 * class and `via`; each candidate of an ambiguous call is `ambiguous` from
	 * its site; an unresolved call is `unresolved` at its site.
	 */
	outgoingCalls: {
		expresses: new Set([
			"confirmed",
			"possible",
			"ambiguous",
			"incomplete",
			"unresolved",
		]),
		observesOutside: true,
		observe: async (query, loaded) => {
			const caller = callerAt(loaded, query.at);
			const text = loaded.fixture.sources.get(caller.file) ?? "";
			const answer = apexOf(loaded).callsFrom(caller.key, text);
			if (!answer) {
				throw new Error(`${query.at}: no outgoing calls for the indexed text`);
			}
			const at = (item: ApexItem) => nameOf(loaded, item.file, item.nameOffset);
			const from = (site: number) => nameOf(loaded, caller.file, site);
			const items: ExpectedItem[] = [];
			for (const callee of answer.items) {
				for (const site of callee.sites) {
					items.push({
						at: at(callee.item),
						from: from(site),
						class: callee.class,
						...(callee.via ? { via: at(callee.via) } : {}),
					});
				}
			}
			for (const call of answer.ambiguous) {
				for (const candidate of call.candidates) {
					items.push({
						at: at(candidate),
						from: from(call.site),
						class: "ambiguous",
					});
				}
			}
			for (const call of answer.unresolved) {
				items.push({ at: from(call.site), class: "unresolved" });
			}
			return { items, complete: answer.complete, outside: answer.outside };
		},
	},

	/*
	 * Prepared with the engine's `itemsAt` at the asked marker, then its
	 * `supertypes` or `subtypes` of the prepared key: each item as its class
	 * says, a supertype that may mean several types as each candidate,
	 * `ambiguous`, and its names outside the workspace.
	 */
	typeHierarchy: {
		expresses: new Set(["confirmed", "ambiguous"]),
		observesOutside: true,
		observe: async (query, loaded) => {
			const apex = apexOf(loaded);
			const { file, text, offset } = placeOf(loaded, query.at);
			const prepared = preparedAt(loaded, query.at);
			const [found] = apex.itemsAt(file, text, offset).items;
			if (!prepared.startsWith("prepared ") || !found) {
				throw new Error(`no type hierarchy at ${query.at}: ${prepared}`);
			}
			const at = ({ file, nameOffset }: { file: string; nameOffset: number }) =>
				nameOf(loaded, file, nameOffset);
			if (query.direction === "subtypes") {
				const answer = apex.subtypes(found.item.key);
				if (!answer) {
					throw new Error(`no subtypes of ${query.at}`);
				}
				return {
					items: answer.items.map(({ item, class: certainty }) => ({
						at: at(item),
						class: certainty,
					})),
					complete: answer.complete,
				};
			}
			const answer = apex.supertypes(found.item.key);
			if (!answer) {
				throw new Error(`no supertypes of ${query.at}`);
			}
			return {
				items: [
					...answer.items.map(({ item, class: certainty }) => ({
						at: at(item),
						class: certainty,
					})),
					...answer.ambiguous.flatMap(({ candidates }) =>
						candidates.map((item) => ({
							at: at(item),
							class: "ambiguous" as const,
						})),
					),
				],
				complete: answer.complete,
				outside: answer.outside,
			};
		},
	},

	/*
	 * Incoming calls are the host's `incomingCalls`, asked of the callee the
	 * query's marker declares, over every fixture file. Each call is an item
	 * at its caller, from its site, with its class and `via`.
	 */
	incomingCalls: {
		expresses: new Set(["confirmed", "possible", "ambiguous", "incomplete"]),
		observesOutside: false,
		observe: async (query, loaded) => {
			const callee = callerAt(loaded, query.at);
			const answer = await loaded.workspace.incomingCalls(
				callee.key,
				async (file) => loaded.fixture.sources.get(file),
			);
			if (!answer) {
				throw new Error(`${query.at}: no incoming calls`);
			}
			const at = (item: ApexItem) => nameOf(loaded, item.file, item.nameOffset);
			const items: ExpectedItem[] = [];
			for (const caller of answer.callers) {
				const from = (site: Span) => nameOf(loaded, site.file, site.offset);
				const add = (site: Span, itemClass: ExpectedItem["class"]) =>
					items.push({
						at: at(caller.caller),
						from: from(site),
						class: itemClass,
					});
				for (const site of caller.confirmed) {
					add(site, "confirmed");
				}
				for (const { site, via } of caller.possible) {
					items.push({
						at: at(caller.caller),
						from: from(site),
						class: "possible",
						via: typeof via === "string" ? via : at(via),
					});
				}
				for (const site of caller.ambiguous) {
					add(site, "ambiguous");
				}
				for (const site of caller.incomplete) {
					add(site, "incomplete");
				}
			}
			return { items, complete: answer.complete };
		},
	},
};

/** Whether the asked marker names one type that the files decide. */
function isTypeAt(loaded: Loaded, markerName: string): boolean {
	return preparedAt(loaded, markerName) === `prepared ${markerName}`;
}

/** The protocol's `SymbolKind` values (LSP 3.17), by the fixtures' names. */
const FIXTURE_KINDS: Readonly<Record<number, ExpectedSymbol["kind"]>> = {
	5: "class",
	6: "method",
	7: "property",
	8: "field",
	9: "constructor",
	10: "enum",
	11: "interface",
	22: "enumMember",
	24: "event",
};

/** A document symbol as observed: an unexpected kind shows by its number. */
type ObservedSymbol = Omit<ExpectedSymbol, "kind" | "children"> & {
	readonly kind: string;
	readonly children?: ReadonlyArray<ObservedSymbol>;
};

/**
 * Document symbols as the language server answers them: the engine's
 * outline through the server's LSP mapping, with each symbol named by the
 * marker at its selection range. Every symbol is confirmed, as an outline
 * claims only syntax.
 */
function observeDocumentSymbols(
	query: DocumentSymbolsQuery,
	loaded: Loaded,
): ObservedSymbol[] {
	const file = `${loaded.fixture.root}/${query.file}`;
	const text = loaded.fixture.sources.get(file);
	const outline =
		text === undefined
			? undefined
			: loaded.workspace.apexDocumentSymbols(file, text);
	if (text === undefined || !outline) {
		throw new Error(`no outline of ${query.file} on the ${BUILD} build`);
	}
	const document = TextDocument.create("file:///fixture", "apex", 1, text);
	const read = (
		symbols: ReturnType<typeof toDocumentSymbols>,
	): ObservedSymbol[] =>
		symbols.map(({ name, kind, detail, selectionRange, children }) => ({
			at: nameOf(loaded, file, document.offsetAt(selectionRange.start)),
			class: "confirmed",
			name,
			kind: FIXTURE_KINDS[kind] ?? `SymbolKind ${kind}`,
			...(detail === undefined ? {} : { detail }),
			...(children ? { children: read(children) } : {}),
		}));
	return read(
		toDocumentSymbols(outline.items, (offset) => document.positionAt(offset)),
	);
}

function checkDocumentSymbols(query: DocumentSymbolsQuery, loaded: Loaded) {
	expect(
		observeDocumentSymbols(query, loaded),
		`${loaded.fixture.name}: ${describeQuery(query)}`,
	).toEqual(query.expect.symbols);
}

/** As many workspace symbols as the server asks for. */
const WORKSPACE_SYMBOL_LIMIT = 256;

/** The engine's symbol kinds in the fixtures' terms, which are the editor's. */
const WORKSPACE_SYMBOL_KINDS: Readonly<
	Record<ApexDocumentSymbol["kind"], SymbolKind>
> = {
	class: "class",
	interface: "interface",
	enum: "enum",
	trigger: "event",
	constructor: "constructor",
	method: "method",
	property: "property",
	field: "field",
	enumValue: "enumMember",
};

/**
 * The engine's workspace symbols in the expectation's terms, in order. Every
 * entry is a declaration, so `confirmed`. The format lets an expectation
 * leave out `packageDirectory` and `container`; where it does, they are left
 * out of today's answer too, and compared wherever it gives them.
 */
function observeWorkspaceSymbols(
	query: WorkspaceSymbolsQuery,
	loaded: Loaded,
): ExpectedWorkspaceSymbol[] {
	const { root } = loaded.fixture;
	// Fixtures write paths with "/", as `relative` does not on Windows.
	const fromRoot = (path: string) =>
		relative(root, path).split(sep).join("/") || ".";
	const answer = apexOf(loaded).workspaceSymbols(
		query.query,
		WORKSPACE_SYMBOL_LIMIT,
	);
	expect(answer.complete, query.query).toBe(query.expect.complete);
	return answer.items.map((symbol, index) => {
		const expected = query.expect.items[index];
		return {
			at: nameOf(loaded, symbol.file, symbol.nameOffset),
			class: "confirmed",
			name: symbol.name,
			kind: WORKSPACE_SYMBOL_KINDS[symbol.kind],
			project:
				symbol.project === undefined
					? "outside every project"
					: fromRoot(symbol.project),
			namespace: symbol.namespace,
			...(expected?.packageDirectory !== undefined &&
			symbol.packageDirectory !== undefined
				? { packageDirectory: fromRoot(symbol.packageDirectory) }
				: {}),
			...(expected?.container !== undefined && symbol.container !== undefined
				? { container: symbol.container }
				: {}),
		};
	});
}

function checkWorkspaceSymbols(query: WorkspaceSymbolsQuery, loaded: Loaded) {
	expect(
		observeWorkspaceSymbols(query, loaded),
		`${loaded.fixture.name}: ${describeQuery(query)}`,
	).toEqual(query.expect.items);
}

/** The kinds of item a type hierarchy is prepared from and lists. */
const TYPE_KINDS: ReadonlySet<string> = new Set(["class", "interface", "enum"]);

/**
 * The item a type hierarchy is prepared from, as the engine's `itemsAt`
 * answers at a marker: one confirmed type declared there, or a description
 * of what it answered instead.
 */
function preparedAt(loaded: Loaded, markerName: string): string {
	const { file, text, offset } = placeOf(loaded, markerName);
	const { items } = apexOf(loaded).itemsAt(file, text, offset);
	const described = items.map(
		({ item, class: certainty }) =>
			`${certainty} ${item.kind} ${nameOf(loaded, item.file, item.nameOffset)}`,
	);
	const [only] = items;
	return items.length === 1 &&
		only.class === "confirmed" &&
		TYPE_KINDS.has(only.item.kind) &&
		apexOf(loaded).itemOf(only.item.key)?.nameOffset === only.item.nameOffset
		? `prepared ${nameOf(loaded, only.item.file, only.item.nameOffset)}`
		: described.join(", ") || "nothing";
}

/**
 * A type hierarchy query's place, and every type it expects, each prepare
 * one confirmed item: the type declared at that marker.
 */
function checkTypeHierarchyItems(query: PlaceQuery, loaded: Loaded) {
	const markers = [query.at, ...query.expect.items.map((item) => item.at)];
	expect(
		markers.map((marker) => preparedAt(loaded, marker)),
		`${loaded.fixture.name}: ${describeQuery(query)}`,
	).toEqual(markers.map((marker) => `prepared ${marker}`));
}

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

/** An item's class, with its relation in references. */
const signatureOf = (item: ExpectedItem) =>
	item.relation ? `${item.class} ${item.relation}` : item.class;

/** An answer in comparable form: items and outside names sorted, `complete`. */
function comparable(answer: Observed) {
	return {
		items: itemLines(answer.items),
		complete: answer.complete,
		outside: [...(answer.outside ?? [])].sort(),
	};
}

/**
 * Throws when today's answer differs from the expectation. For a known
 * divergence, throws when today's answer differs from `observed`, and when
 * it equals `expect`, so that the divergence is removed.
 */
async function check(checker: Checker, query: PlaceQuery, loaded: Loaded) {
	const title = `${loaded.fixture.name}: ${describeQuery(query)}`;
	const today = comparable(await checker.observe(query, loaded));
	const expected = comparable(query.expect);
	if (!query.observed) {
		expect(today, title).toEqual(expected);
		return;
	}
	if (isDeepStrictEqual(today, expected)) {
		throw new Error(
			`${title}: today's answer equals expect; remove divergence and observed`,
		);
	}
	expect(
		today,
		`${title}: today's answer is not the one recorded in observed`,
	).toEqual(comparable(query.observed));
}

/** How a query runs. */
type Registration =
	| {
			readonly kind: "checked";
			readonly checker: Checker;
			readonly query: PlaceQuery;
	  }
	| { readonly kind: "pending"; readonly reason: string }
	/** A query whose fields contradict how it can run; it fails. */
	| { readonly kind: "refused"; readonly reason: string };

/**
 * The checker that runs a query; or `missing`, when its feature has no
 * checker; or `cannot`, when the feature's checker cannot run this query.
 */
function checkerFor(
	query: Query,
	loaded: Loaded,
):
	| { checker: Checker; query: PlaceQuery }
	| { missing: string }
	| { cannot: string } {
	if (query.feature === "workspaceSymbols") {
		throw new Error("workspace symbols are checked by checkWorkspaceSymbols");
	}
	if (query.feature === "documentSymbols") {
		throw new Error("document symbols are checked by checkDocumentSymbols");
	}
	const checker = CHECKERS[query.feature];
	if (!checker) {
		return { missing: `no ${query.feature} yet` };
	}
	const inexpressible = query.expect.items
		.map(signatureOf)
		.find((signature) => !checker.expresses.has(signature));
	if (inexpressible) {
		return { cannot: `${query.feature} cannot express ${inexpressible}` };
	}
	if (query.expect.outside?.length && !checker.observesOutside) {
		return { cannot: `${query.feature} cannot express outside names` };
	}
	const declined = checker.declines?.(query, loaded);
	return declined === undefined ? { checker, query } : { cannot: declined };
}

/**
 * A query of a feature with a checker becomes pending only when it says so
 * with `unchecked`, so that editing a checked query never silently turns it
 * into specification.
 */
function registrationOf(query: Query, loaded: Loaded): Registration {
	const found = checkerFor(query, loaded);
	const unchecked = "unchecked" in query ? query.unchecked : undefined;
	if ("checker" in found) {
		if (unchecked !== undefined) {
			return {
				kind: "refused",
				reason: "it is marked unchecked, but its checker can run it",
			};
		}
		return { kind: "checked", ...found };
	}
	if ("missing" in found) {
		if ("divergence" in query && query.divergence) {
			return {
				kind: "refused",
				reason: `a divergence needs a checked query, and ${found.missing}`,
			};
		}
		if (unchecked !== undefined) {
			return {
				kind: "refused",
				reason: `unchecked needs a checker, and ${found.missing}`,
			};
		}
		return { kind: "pending", reason: found.missing };
	}
	if (unchecked === undefined) {
		return {
			kind: "refused",
			reason: `${found.cannot}; correct the query, or give it unchecked with a reason`,
		};
	}
	return { kind: "pending", reason: `unchecked, ${found.cannot}` };
}

function register(query: Query, loaded: Loaded) {
	const title = describeQuery(query);
	if (query.feature === "documentSymbols") {
		it(`${title} (as the language server maps it)`, () =>
			checkDocumentSymbols(query, loaded));
		return;
	}
	if (query.feature === "workspaceSymbols") {
		it(title, () => checkWorkspaceSymbols(query, loaded));
		return;
	}
	if (query.feature === "typeHierarchy") {
		it(`${title}: items at its place and its expected types`, () =>
			checkTypeHierarchyItems(query, loaded));
	}
	const registration = registrationOf(query, loaded);
	switch (registration.kind) {
		case "pending":
			it.todo(`${title}: specification, ${registration.reason}`);
			return;
		case "refused":
			it(`${title}: refused`, () => {
				throw new Error(
					`${loaded.fixture.name}: ${title}: ${registration.reason}`,
				);
			});
			return;
		case "checked": {
			const { checker } = registration;
			const approximation = checker.approximation?.(registration.query, loaded);
			const label = approximation ? ` (${approximation})` : "";
			const divergent = registration.query.divergence
				? ": known divergence, today's answer as observed"
				: "";
			it(`${title}${label}${divergent}`, () =>
				check(checker, registration.query, loaded));
		}
	}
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

describe(`the navigation runner on the ${BUILD} build`, () => {
	const queryAt = (loaded: Loaded, feature: Feature, at: string) => {
		const query = loaded.fixture.queries.find(
			(candidate): candidate is PlaceQuery =>
				candidate.feature === feature &&
				"at" in candidate &&
				candidate.at === at,
		);
		const checker = CHECKERS[feature];
		if (!query || !checker) {
			throw new Error(`${loaded.fixture.name} lost ${feature} at ${at}`);
		}
		return { query, checker };
	};
	const withClass = (
		query: PlaceQuery,
		at: string,
		certainty: Certainty,
	): PlaceQuery => ({
		...query,
		expect: {
			...query.expect,
			items: query.expect.items.map((item) =>
				item.at === at ? { ...item, class: certainty } : item,
			),
		},
	});

	it("fails a definition on a wrong certainty class, not only a wrong place", async () => {
		const loaded = load(join(FIXTURES, "overloads"));
		const { query, checker } = queryAt(loaded, "definition", "site.null");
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

	it("fails references on a wrong certainty class", async () => {
		const loaded = load(join(FIXTURES, "interface-implementers"));
		const { query, checker } = queryAt(loaded, "references", "Circle.area");
		await check(checker, query, loaded);
		await expect(
			check(checker, withClass(query, "site.area", "ambiguous"), loaded),
		).rejects.toThrow();
	});

	it("holds a divergence to today's recorded answer", async () => {
		const loaded = load(join(FIXTURES, "truncated-supertypes"));
		const found = queryAt(loaded, "references", "Cut.run");
		const { checker } = found;
		// Today's answer recorded as a divergence from a made-up expectation.
		const observed = found.query.expect;
		const query: PlaceQuery = {
			...found.query,
			expect: { ...observed, complete: !observed.complete },
			divergence: "made up",
			observed,
		};
		await check(checker, query, loaded);

		const changed: PlaceQuery = {
			...query,
			observed: { ...observed, items: [] },
		};
		await expect(check(checker, changed, loaded)).rejects.toThrow(
			/not the one recorded in observed/,
		);
		const agreeing: PlaceQuery = { ...query, expect: observed };
		await expect(check(checker, agreeing, loaded)).rejects.toThrow(
			/remove divergence and observed/,
		);
	});

	it("fails document symbols on a wrong detail, kind or place", () => {
		const loaded = load(join(FIXTURES, "document-symbols"));
		const query = loaded.fixture.queries.find(
			(candidate): candidate is DocumentSymbolsQuery =>
				candidate.feature === "documentSymbols" &&
				candidate.file.endsWith(".trigger"),
		);
		if (!query) {
			throw new Error("document-symbols lost its trigger");
		}
		checkDocumentSymbols(query, loaded);
		const [trigger] = query.expect.symbols;
		for (const changed of [
			{ ...trigger, detail: "Contact" },
			{ ...trigger, kind: "class" as const },
			{ ...trigger, at: "site.on" },
		]) {
			expect(() =>
				checkDocumentSymbols(
					{ ...query, expect: { symbols: [changed] } },
					loaded,
				),
			).toThrow();
		}
	});

	it("fails workspace symbols in another order, project or kind", () => {
		const loaded = load(join(FIXTURES, "duplicate-projects"));
		const query = loaded.fixture.queries.find(
			(candidate): candidate is WorkspaceSymbolsQuery =>
				candidate.feature === "workspaceSymbols" && candidate.query === "Util",
		);
		if (!query) {
			throw new Error("duplicate-projects lost its workspace symbols");
		}
		checkWorkspaceSymbols(query, loaded);
		const [alpha, beta] = query.expect.items;
		for (const items of [
			[beta, alpha],
			[{ ...alpha, project: "beta" }, beta],
			[{ ...alpha, kind: "interface" as const }, beta],
			[alpha],
		]) {
			expect(() =>
				checkWorkspaceSymbols(
					{ ...query, expect: { ...query.expect, items } },
					loaded,
				),
			).toThrow();
		}
		expect(() =>
			checkWorkspaceSymbols(
				{ ...query, expect: { ...query.expect, complete: false } },
				loaded,
			),
		).toThrow();
	});

	it("fails a type hierarchy or a type's implementations on a missing or wrong item", async () => {
		const loaded = load(join(FIXTURES, "interface-implementers"));
		const subtypes = loaded.fixture.queries.find(
			(candidate): candidate is PlaceQuery =>
				candidate.feature === "typeHierarchy" &&
				candidate.direction === "subtypes",
		);
		const implementations = queryAt(loaded, "implementations", "Shape");
		const checker = CHECKERS.typeHierarchy;
		if (!subtypes || !checker) {
			throw new Error("interface-implementers lost its subtypes of Shape");
		}
		await check(checker, subtypes, loaded);
		await check(implementations.checker, implementations.query, loaded);
		for (const [query, check_] of [
			[subtypes, checker],
			[implementations.query, implementations.checker],
		] as const) {
			const [first] = query.expect.items;
			for (const items of [
				query.expect.items.slice(1),
				[...query.expect.items, { at: "Shape", class: "confirmed" as const }],
				[
					{ ...first, class: "ambiguous" as const },
					...query.expect.items.slice(1),
				],
			]) {
				await expect(
					check(
						check_,
						{ ...query, expect: { ...query.expect, items } },
						loaded,
					),
				).rejects.toThrow();
			}
			await expect(
				check(
					check_,
					{ ...query, expect: { ...query.expect, complete: false } },
					loaded,
				),
			).rejects.toThrow();
		}
	});

	it("fails type hierarchy items at a marker that declares no type", () => {
		const loaded = load(join(FIXTURES, "override-chain"));
		const query = loaded.fixture.queries.find(
			(candidate): candidate is PlaceQuery =>
				candidate.feature === "typeHierarchy" && candidate.at === "Puppy",
		);
		if (!query) {
			throw new Error("override-chain lost its supertypes of Puppy");
		}
		checkTypeHierarchyItems(query, loaded);
		for (const at of ["Animal.sound", "site.animalSound"]) {
			expect(() => checkTypeHierarchyItems({ ...query, at }, loaded)).toThrow();
		}
	});

	it("fails outgoing calls on a wrong class, a missing via or a wrong site", async () => {
		const loaded = load(join(FIXTURES, "call-certainty"));
		const { query, checker } = queryAt(loaded, "outgoingCalls", "Caller.run");
		await check(checker, query, loaded);
		const edit = (
			change: (item: ExpectedItem) => ExpectedItem,
		): PlaceQuery => ({
			...query,
			expect: {
				...query.expect,
				items: query.expect.items.map((item) =>
					item.at === "French.greet" ? change(item) : item,
				),
			},
		});
		for (const changed of [
			edit((item) => ({ ...item, class: "confirmed", via: undefined })),
			edit(({ via: _, ...item }) => item),
			edit((item) => ({ ...item, from: "site.concrete" })),
		]) {
			await expect(check(checker, changed, loaded)).rejects.toThrow();
		}
		await expect(
			check(
				checker,
				{ ...query, expect: { ...query.expect, outside: ["Missing"] } },
				loaded,
			),
		).rejects.toThrow();
	});

	it("refuses a divergence on a query no checker runs", () => {
		const loaded = load(join(FIXTURES, "call-certainty"));
		const query = loaded.fixture.queries.find(
			(candidate): candidate is PlaceQuery =>
				candidate.feature === "incomingCalls",
		);
		if (!query) {
			throw new Error("call-certainty lost its incoming calls");
		}
		const divergent: PlaceQuery = {
			...query,
			divergence: "made up",
			observed: { items: [], complete: true },
		};
		// Every place feature has a checker now: take one away to reach the rule.
		const checker = CHECKERS.incomingCalls;
		delete CHECKERS.incomingCalls;
		try {
			expect(registrationOf(query, loaded).kind).toBe("pending");
			expect(registrationOf(divergent, loaded).kind).toBe("refused");
		} finally {
			CHECKERS.incomingCalls = checker;
		}
	});

	it("keeps a query its checker cannot express pending only when marked unchecked", () => {
		const loaded = load(join(FIXTURES, "unfinished-parameters"));
		const { query } = queryAt(loaded, "definition", "site.solo");
		expect(registrationOf(query, loaded)).toEqual({
			kind: "pending",
			reason: "unchecked, definition cannot express incomplete",
		});
		const { unchecked: _, ...unmarked } = query;
		expect(registrationOf(unmarked, loaded).kind).toBe("refused");
	});

	it("refuses unchecked on a query its checker can run", () => {
		const loaded = load(join(FIXTURES, "overloads"));
		const { query } = queryAt(loaded, "definition", "site.null");
		const marked: PlaceQuery = { ...query, unchecked: "made up" };
		expect(registrationOf(marked, loaded).kind).toBe("refused");
	});

	it("refuses an edited class its checker cannot produce", () => {
		const loaded = load(join(FIXTURES, "interface-implementers"));
		const { query } = queryAt(loaded, "references", "Shape.area");
		expect(registrationOf(query, loaded).kind).toBe("checked");
		const edited = withClass(query, "site.area", "possible");
		expect(registrationOf(edited, loaded)).toEqual({
			kind: "refused",
			reason:
				"references cannot express possible direct; correct the query, or give it unchecked with a reason",
		});
	});
});
