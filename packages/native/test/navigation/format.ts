import { readdirSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";

/*
 * The navigation expectation format: fixture workspaces of Apex whose
 * expected answers, with their certainty, are written down beside them.
 * README.md describes it; this module reads it and nothing else, so a
 * runner, a future diagnostics suite or a CLI can share it.
 */

/**
 * How far the files decide an item. `incomplete` is a place whose only
 * candidate is unfinished: one candidate is not several the files do not
 * choose between, but the files do not decide it either.
 */
export type Certainty =
	| "confirmed"
	| "possible"
	| "ambiguous"
	| "incomplete"
	| "unresolved";

export type Feature =
	| "definition"
	| "references"
	| "implementations"
	| "typeHierarchy"
	| "incomingCalls"
	| "outgoingCalls"
	| "documentSymbols"
	| "workspaceSymbols";

/** How a use reaches the declaration asked about, as references label it. */
export type ReferenceRelation = "direct" | "mayDispatch" | "override";

/**
 * One expected item. `at` names the item's declaration, or, for an
 * `unresolved` item, the place that could not be decided.
 */
export type ExpectedItem = {
	readonly at: string;
	readonly class: Certainty;
	/** Call features: the call site. */
	readonly from?: string;
	/** A `possible` call: the declaration the site resolves to statically. */
	readonly via?: string;
	/** References: how the use reaches the declaration. */
	readonly relation?: ReferenceRelation;
};

export type SymbolKind =
	| "class"
	| "interface"
	| "enum"
	| "enumMember"
	| "field"
	| "property"
	| "constructor"
	| "method"
	| "event";

/** A document symbol and the symbols declared inside it. */
export type ExpectedSymbol = {
	readonly at: string;
	readonly class: "confirmed";
	readonly name: string;
	readonly kind: SymbolKind;
	readonly detail?: string;
	readonly children?: ReadonlyArray<ExpectedSymbol>;
};

/** A workspace symbol with the identity that keeps projects apart. */
export type ExpectedWorkspaceSymbol = {
	readonly at: string;
	readonly class: "confirmed";
	readonly name: string;
	readonly kind: SymbolKind;
	/** The project's root, relative to the fixture: `.` for the fixture's own. */
	readonly project: string;
	/** Empty for no namespace. */
	readonly namespace: string;
	/** The package directory, relative to the fixture. */
	readonly packageDirectory?: string;
	/** The declaring type, for a member or an inner type. */
	readonly container?: string;
};

/** The shared answer shape of the plan: `{items, complete, outside}`. */
export type ExpectedAnswer = {
	readonly items: ReadonlyArray<ExpectedItem>;
	/** False when the answer may miss items it cannot list. */
	readonly complete?: boolean;
	/** Names as written that lie outside the workspace. */
	readonly outside?: ReadonlyArray<string>;
};

type QueryCommon = {
	/** Why the expectation is what it is. */
	readonly note?: string;
};

export type PlaceQuery = QueryCommon & {
	readonly feature: Exclude<Feature, "documentSymbols" | "workspaceSymbols">;
	readonly at: string;
	readonly direction?: "supertypes" | "subtypes";
	readonly expect: ExpectedAnswer;
	/**
	 * Set when today's answer differs from the expectation: why, and whether
	 * it is a defect. Always set together with `observed`.
	 */
	readonly divergence?: string;
	/** Today's answer, in the shape of `expect`, while `divergence` is set. */
	readonly observed?: ExpectedAnswer;
	/**
	 * Why a query of a feature that has a checker is not checked, as when the
	 * checker cannot express its classes. Without it, such a query fails.
	 */
	readonly unchecked?: string;
};

export type DocumentSymbolsQuery = QueryCommon & {
	readonly feature: "documentSymbols";
	/** Relative to the fixture. */
	readonly file: string;
	readonly expect: { readonly symbols: ReadonlyArray<ExpectedSymbol> };
};

export type WorkspaceSymbolsQuery = QueryCommon & {
	readonly feature: "workspaceSymbols";
	readonly query: string;
	/** In the expected order. */
	readonly expect: {
		readonly items: ReadonlyArray<ExpectedWorkspaceSymbol>;
		readonly complete: boolean;
	};
};

export type Query = PlaceQuery | DocumentSymbolsQuery | WorkspaceSymbolsQuery;

/** Where a marker stands: the offset of the token after it, markers removed. */
export type Marker = { readonly file: string; readonly offset: number };

/** A fixture as the engine sees it. */
export type Fixture = {
	readonly name: string;
	readonly description: string;
	/** Virtual root every path below starts with. */
	readonly root: string;
	/** Apex files without their markers, by path. */
	readonly sources: ReadonlyMap<string, string>;
	/** `sfdx-project.json` texts, by path. */
	readonly projects: ReadonlyMap<string, string>;
	readonly markers: ReadonlyMap<string, Marker>;
	readonly queries: ReadonlyArray<Query>;
};

const MARKER = /\/\*@([A-Za-z0-9_.:-]+)\*\//y;

/**
 * Removes markers from an Apex text and says where each stood. A marker
 * names the token that follows it directly; the text the engine reads holds
 * no trace of it. A marker inside a string literal or a comment would
 * change what the engine reads, and two markers in a row would name one
 * offset twice, so both are refused.
 */
export function stripMarkers(
	text: string,
	file: string,
): { text: string; markers: Map<string, Marker> } {
	const markers = new Map<string, Marker>();
	const refuse = (problem: string): never => {
		throw new Error(`${file}: ${problem}`);
	};
	let stripped = "";
	let copied = 0;
	let i = 0;
	while (i < text.length) {
		// A string literal, which ends at its quote or at the end of the line.
		if (text[i] === "'") {
			i++;
			while (i < text.length && text[i] !== "'" && text[i] !== "\n") {
				if (text.startsWith("/*@", i)) {
					refuse("a marker is inside a string literal");
				}
				i += text[i] === "\\" ? 2 : 1;
			}
			i++;
			continue;
		}
		// A line comment.
		if (text.startsWith("//", i)) {
			const newline = text.indexOf("\n", i);
			const stop = newline < 0 ? text.length : newline;
			if (text.slice(i, stop).includes("/*@")) {
				refuse("a marker is inside a comment");
			}
			i = stop;
			continue;
		}
		// A marker.
		if (text.startsWith("/*@", i)) {
			MARKER.lastIndex = i;
			const match = MARKER.exec(text);
			if (!match) {
				return refuse("a marker is malformed");
			}
			const name = match[1];
			const end = i + match[0].length;
			if (text.startsWith("/*@", end)) {
				refuse(`marker ${name} and the next share an offset`);
			}
			if (
				end >= text.length ||
				/\s/.test(text[end]) ||
				text.startsWith("/*", end) ||
				text.startsWith("//", end)
			) {
				refuse(`marker ${name} is not directly before a token`);
			}
			if (markers.has(name)) {
				refuse(`marker ${name} appears twice`);
			}
			stripped += text.slice(copied, i);
			copied = end;
			markers.set(name, { file, offset: stripped.length });
			i = end;
			continue;
		}
		// A block comment, which may not hold a marker.
		if (text.startsWith("/*", i)) {
			const close = text.indexOf("*/", i + 2);
			const stop = close < 0 ? text.length : close + 2;
			if (text.slice(i + 2, stop).includes("/*@")) {
				refuse("a marker is inside a comment");
			}
			i = stop;
			continue;
		}
		i++;
	}
	stripped += text.slice(copied);

	return { text: stripped, markers };
}

const CERTAINTIES: ReadonlySet<string> = new Set([
	"confirmed",
	"possible",
	"ambiguous",
	"incomplete",
	"unresolved",
]);
const RELATIONS: ReadonlySet<string> = new Set([
	"direct",
	"mayDispatch",
	"override",
]);
const KINDS: ReadonlySet<string> = new Set([
	"class",
	"interface",
	"enum",
	"enumMember",
	"field",
	"property",
	"constructor",
	"method",
	"event",
]);
const PLACE_FEATURES: ReadonlySet<string> = new Set([
	"definition",
	"references",
	"implementations",
	"typeHierarchy",
	"incomingCalls",
	"outgoingCalls",
]);
const CALL_FEATURES: ReadonlySet<string> = new Set([
	"incomingCalls",
	"outgoingCalls",
]);
/** Features whose answers can say they are incomplete, and must. */
const COMPLETENESS_FEATURES: ReadonlySet<string> = new Set([
	"references",
	"implementations",
	"typeHierarchy",
	"incomingCalls",
	"outgoingCalls",
]);

type Json = Record<string, unknown>;

/** Checks a value against the format; throws naming the first problem. */
class Validator {
	constructor(
		private readonly markers: ReadonlyMap<string, Marker>,
		private readonly files: ReadonlySet<string>,
	) {}

	query(value: unknown, where: string): Query {
		const query = this.object(value, where);
		const feature = query.feature;
		if (feature === "documentSymbols") {
			this.fields(query, where, ["feature", "file", "expect"]);
			if (typeof query.file !== "string" || !this.files.has(query.file)) {
				throw new Error(`${where}: no Apex file ${String(query.file)}`);
			}
			const expect = this.object(query.expect, `${where}.expect`);
			this.fields(expect, `${where}.expect`, [], ["symbols"]);
			this.symbols(expect.symbols, `${where}.expect.symbols`);
			return query as DocumentSymbolsQuery;
		}
		if (feature === "workspaceSymbols") {
			this.fields(query, where, ["feature", "query", "expect"]);
			if (typeof query.query !== "string") {
				throw new Error(`${where}: query must be a string`);
			}
			const expect = this.object(query.expect, `${where}.expect`);
			this.fields(expect, `${where}.expect`, [], ["items", "complete"]);
			this.boolean(expect.complete, `${where}.expect.complete`);
			this.array(expect.items, `${where}.expect.items`).forEach((item, i) => {
				this.workspaceSymbol(item, `${where}.expect.items[${i}]`);
			});
			return query as WorkspaceSymbolsQuery;
		}
		if (typeof feature !== "string" || !PLACE_FEATURES.has(feature)) {
			throw new Error(`${where}: unknown feature ${String(feature)}`);
		}

		const optional =
			feature === "typeHierarchy" ? ["direction"] : ([] as string[]);
		this.fields(query, where, [
			"feature",
			"at",
			"expect",
			"divergence",
			"observed",
			"unchecked",
			...optional,
		]);
		this.marker(query.at, `${where}.at`);
		if (
			feature === "typeHierarchy" &&
			query.direction !== "supertypes" &&
			query.direction !== "subtypes"
		) {
			throw new Error(`${where}: direction must be supertypes or subtypes`);
		}
		this.answer(query.expect, feature, `${where}.expect`);
		if ((query.divergence === undefined) !== (query.observed === undefined)) {
			throw new Error(`${where}: divergence and observed come together`);
		}
		if (query.unchecked !== undefined) {
			this.string(query.unchecked, `${where}.unchecked`);
			if (query.divergence !== undefined) {
				throw new Error(`${where}: an unchecked query has no divergence`);
			}
		}
		if (query.divergence !== undefined) {
			this.string(query.divergence, `${where}.divergence`);
			this.answer(query.observed, feature, `${where}.observed`);
		}
		return query as PlaceQuery;
	}

	private answer(value: unknown, feature: string, where: string) {
		const answer = this.object(value, where);
		const hasCompleteness = COMPLETENESS_FEATURES.has(feature);
		this.fields(
			answer,
			where,
			hasCompleteness ? ["outside"] : [],
			hasCompleteness ? ["items", "complete"] : ["items"],
		);
		if (hasCompleteness) {
			this.boolean(answer.complete, `${where}.complete`);
		}
		if (answer.outside !== undefined) {
			for (const name of this.array(answer.outside, `${where}.outside`)) {
				if (typeof name !== "string") {
					throw new Error(`${where}.outside: names must be strings`);
				}
			}
		}
		this.array(answer.items, `${where}.items`).forEach((item, i) => {
			this.item(item, feature, `${where}.items[${i}]`);
		});
	}

	private item(value: unknown, feature: string, where: string) {
		const item = this.object(value, where);
		const isCall = CALL_FEATURES.has(feature);
		const isUnresolved = item.class === "unresolved";
		const optional: string[] = [];
		if (isCall && !isUnresolved) {
			optional.push("from", "via");
		}
		if (feature === "references" && !isUnresolved) {
			optional.push("relation");
		}
		this.fields(item, where, optional, ["at", "class"]);
		this.marker(item.at, `${where}.at`);
		if (typeof item.class !== "string" || !CERTAINTIES.has(item.class)) {
			throw new Error(`${where}: unknown class ${String(item.class)}`);
		}
		if (isCall && !isUnresolved) {
			this.marker(item.from, `${where}.from`);
		}
		if (item.via !== undefined) {
			if (item.class !== "possible") {
				throw new Error(`${where}: only a possible call has via`);
			}
			this.marker(item.via, `${where}.via`);
		}
		if (feature === "references" && !isUnresolved) {
			if (typeof item.relation !== "string" || !RELATIONS.has(item.relation)) {
				throw new Error(`${where}: relation must be one of ${[...RELATIONS]}`);
			}
		}
	}

	private symbols(value: unknown, where: string) {
		this.array(value, where).forEach((symbol, i) => {
			const node = this.object(symbol, `${where}[${i}]`);
			this.fields(
				node,
				`${where}[${i}]`,
				["detail", "children"],
				["at", "class", "name", "kind"],
			);
			this.declared(node, `${where}[${i}]`);
			if (node.children !== undefined) {
				this.symbols(node.children, `${where}[${i}].children`);
			}
		});
	}

	private workspaceSymbol(value: unknown, where: string) {
		const symbol = this.object(value, where);
		this.fields(
			symbol,
			where,
			["packageDirectory", "container"],
			["at", "class", "name", "kind", "project", "namespace"],
		);
		this.declared(symbol, where);
		for (const key of [
			"project",
			"namespace",
			"packageDirectory",
			"container",
		]) {
			if (key in symbol) {
				this.string(symbol[key], `${where}.${key}`);
			}
		}
	}

	/** The fields a listed declaration shares: always confirmed. */
	private declared(value: Json, where: string) {
		this.marker(value.at, `${where}.at`);
		if (value.class !== "confirmed") {
			throw new Error(`${where}: a listed declaration is confirmed`);
		}
		if (typeof value.name !== "string") {
			throw new Error(`${where}: name must be a string`);
		}
		if (typeof value.kind !== "string" || !KINDS.has(value.kind)) {
			throw new Error(`${where}: unknown kind ${String(value.kind)}`);
		}
		if ("detail" in value) {
			this.string(value.detail, `${where}.detail`);
		}
	}

	private string(value: unknown, where: string) {
		if (typeof value !== "string") {
			throw new Error(`${where}: expected a string`);
		}
	}

	private marker(value: unknown, where: string) {
		if (typeof value !== "string" || !this.markers.has(value)) {
			throw new Error(`${where}: no marker ${String(value)}`);
		}
	}

	/** Rejects missing required fields and any field not listed. */
	private fields(
		value: Json,
		where: string,
		optional: ReadonlyArray<string>,
		required: ReadonlyArray<string> = [],
	) {
		const common = ["note"];
		const known = new Set([...optional, ...required, ...common]);
		for (const key of Object.keys(value)) {
			if (!known.has(key)) {
				throw new Error(`${where}: unknown field ${key}`);
			}
		}
		for (const key of required) {
			if (!(key in value)) {
				throw new Error(`${where}: missing ${key}`);
			}
		}
		for (const key of common) {
			if (key in value && typeof value[key] !== "string") {
				throw new Error(`${where}.${key} must be a string`);
			}
		}
	}

	private object(value: unknown, where: string): Json {
		if (typeof value !== "object" || value === null || Array.isArray(value)) {
			throw new Error(`${where}: expected an object`);
		}
		return value as Json;
	}

	private array(value: unknown, where: string): ReadonlyArray<unknown> {
		if (!Array.isArray(value)) {
			throw new Error(`${where}: expected an array`);
		}
		return value;
	}

	private boolean(value: unknown, where: string) {
		if (typeof value !== "boolean") {
			throw new Error(`${where}: expected true or false`);
		}
	}
}

/**
 * Validates parsed expectations against a fixture's markers and Apex files
 * (relative paths). Unknown fields are refused, so a misspelt key fails
 * instead of being ignored.
 */
export function parseExpectations(
	json: unknown,
	markers: ReadonlyMap<string, Marker>,
	files: ReadonlySet<string>,
): { description: string; queries: Query[] } {
	if (typeof json !== "object" || json === null || Array.isArray(json)) {
		throw new Error("expectations: expected an object");
	}
	const { description, queries, ...rest } = json as Json;
	const unknown = Object.keys(rest);
	if (unknown.length > 0) {
		throw new Error(`expectations: unknown field ${unknown[0]}`);
	}
	if (typeof description !== "string") {
		throw new Error("expectations: description must be a string");
	}
	if (!Array.isArray(queries) || queries.length === 0) {
		throw new Error("expectations: queries must be a non-empty array");
	}

	const validator = new Validator(markers, files);
	return {
		description,
		queries: queries.map((query, i) => validator.query(query, `queries[${i}]`)),
	};
}

const APEX = /\.(cls|trigger)$/;

function filesBelow(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true, recursive: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name))
		.sort();
}

/**
 * Reads a fixture directory: its Apex files without markers, its
 * `sfdx-project.json` files and its `expectations.json`. Paths become
 * `<parent>/<fixture name>/<relative path>`, so answers do not depend on the
 * checkout.
 */
export function loadFixture(directory: string, parent: string): Fixture {
	const name = basename(directory);
	const root = `${parent}/${name}`;
	const sources = new Map<string, string>();
	const projects = new Map<string, string>();
	const markers = new Map<string, Marker>();
	const apexFiles = new Set<string>();
	let expectations: unknown;
	for (const absolute of filesBelow(directory)) {
		const path = relative(directory, absolute).split("\\").join("/");
		const text = readFileSync(absolute, "utf8");
		const virtual = `${root}/${path}`;
		if (APEX.test(path)) {
			const stripped = stripMarkers(text, virtual);
			for (const [name, marker] of stripped.markers) {
				if (markers.has(name)) {
					throw new Error(`${virtual}: marker ${name} appears twice`);
				}
				markers.set(name, marker);
			}
			sources.set(virtual, stripped.text);
			apexFiles.add(path);
		} else if (path.endsWith("sfdx-project.json")) {
			projects.set(virtual, text);
		} else if (path === "expectations.json") {
			expectations = JSON.parse(text);
		} else {
			throw new Error(`${virtual}: not part of the format`);
		}
	}
	if (expectations === undefined) {
		throw new Error(`${directory}: no expectations.json`);
	}
	if (projects.size === 0) {
		throw new Error(`${directory}: no sfdx-project.json`);
	}

	const { description, queries } = parseExpectations(
		expectations,
		markers,
		apexFiles,
	);
	return { name, description, root, sources, projects, markers, queries };
}

/** Every fixture directory below `directory`, by name. */
export function fixtureDirectories(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => join(directory, entry.name))
		.sort();
}

/** A short title for a query. */
export function describeQuery(query: Query): string {
	switch (query.feature) {
		case "documentSymbols":
			return `documentSymbols of ${query.file}`;
		case "workspaceSymbols":
			return `workspaceSymbols for "${query.query}"`;
		case "typeHierarchy":
			return `typeHierarchy ${query.direction} of ${query.at}`;
		default:
			return `${query.feature} at ${query.at}`;
	}
}
