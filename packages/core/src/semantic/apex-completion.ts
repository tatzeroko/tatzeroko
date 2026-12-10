import type { FileResolver } from "../index/infer";
import type { SObjectIndex, SObjectView } from "../metadata/sobject-index";
import {
	type CompletionContext,
	completionAt,
	nodeAt,
	tokenBefore,
} from "../syntax/positions";
import { readBodies } from "../syntax/read-bodies";
import { Clause, Flag, Syntax, type SyntaxTree } from "../syntax/tree";
import type { WorkspaceIndexes } from "./types";

const IDENT = 1;
const LPAREN = 40;
const COMMA = 44;
const DOT = 46;
const COLON = 58;

/** One completion item in Apex. */
export type ApexCompletionItem = {
	readonly label: string;
	readonly kind: "object" | "field" | "relationship" | "variable";
	/** A field's metadata or Apex type, a variable's type. */
	readonly detail?: string;
};

/** What `SemanticWorkspace.apexCompletion` answers. */
export type ApexCompletion = {
	/**
	 * Where the items apply. Salesforce's Apex server offers none of the
	 * first three (the `salesforce-coverage` suite), and Apex variables in
	 * binds like any Apex variables.
	 */
	readonly context: "soql-object" | "soql-field" | "constructor-field" | "bind";
	/** The word being typed, replaced by the chosen item. */
	readonly replace: { readonly offset: number; readonly length: number };
	readonly items: ReadonlyArray<ApexCompletionItem>;
	/**
	 * Set when the syntax was read but metadata did not decide the items: the
	 * object, or a step of the path, is not known. `items` is then empty.
	 */
	readonly unresolved?: string;
};

/** Clauses whose items are fields of the query's object. */
const FIELD_CLAUSES: ReadonlySet<number> = new Set([
	Clause.Select,
	Clause.Where,
	Clause.GroupBy,
	Clause.Having,
	Clause.OrderBy,
]);

/**
 * Completion in an Apex file at an offset, for the contexts Tatzeroko
 * answers: in inline SOQL, the object after FROM (child relationships in a
 * relationship subquery) and fields along a relationship path; field names
 * of `new SObject(`; variables in a bind. Undefined anywhere else, and where
 * the syntax does not decide the context.
 */
export function apexCompletionAt(
	indexes: Pick<WorkspaceIndexes, "apex" | "sobjects">,
	file: string,
	resolver: FileResolver,
	offset: number,
): ApexCompletion | undefined {
	const tree = readBodies(resolver.tokens, resolver.pairs);
	const context = completionAt(tree, offset);
	const replace = wordBefore(tree, offset);
	const { sobjects } = indexes;

	switch (context.kind) {
		case "soql-object":
			return soqlObjects(sobjects, tree, context, file, replace);
		case "soql-field":
			return soqlFields(sobjects, tree, context, file, replace);
		case "argument":
			return constructorFields(indexes, tree, context, file, offset, replace);
		case "statement":
		case "member":
			return isInBind(tree, offset)
				? bindVariables(resolver, context, offset, replace)
				: undefined;
		default:
			return undefined;
	}
}

type Replace = ApexCompletion["replace"];

function soqlObjects(
	sobjects: SObjectIndex,
	tree: SyntaxTree,
	context: Extract<CompletionContext, { kind: "soql-object" }>,
	file: string,
	replace: Replace,
): ApexCompletion {
	if (!context.isRelationship) {
		return {
			context: "soql-object",
			replace,
			items: sobjects
				.objectNames(file)
				.map((label) => ({ label, kind: "object" as const })),
		};
	}
	const outer = outerQuery(tree, context.query);
	const parent = outer >= 0 ? textOf(tree, tree.a[outer]) : undefined;
	const view = parent && sobjects.object(parent, file);
	if (!view) {
		return unresolved(
			"soql-object",
			replace,
			parent ?? "the outer query's object",
		);
	}
	return {
		context: "soql-object",
		replace,
		items: sobjects
			.childRelationshipNames(view.name, file)
			.map((label) => ({ label, kind: "relationship" as const })),
	};
}

function soqlFields(
	sobjects: SObjectIndex,
	tree: SyntaxTree,
	context: Extract<CompletionContext, { kind: "soql-field" }>,
	file: string,
	replace: Replace,
): ApexCompletion | undefined {
	if (!FIELD_CLAUSES.has(context.clause) || context.object < 0) {
		return undefined;
	}
	let objectName = textOf(tree, context.object);
	if (context.relationshipOf >= 0) {
		// `(SELECT … FROM Children__r)`: the child object of that relationship.
		const parent = textOf(tree, context.relationshipOf);
		const child = sobjects.childRelationship(parent, objectName, file);
		if (!child) {
			return unresolved("soql-field", replace, `${parent}.${objectName}`);
		}
		objectName = child.object;
	}
	let view = sobjects.object(objectName, file);
	if (!view) {
		return unresolved("soql-field", replace, objectName);
	}

	// `Account.Owner.|`: walk the path's relationships from the query's object.
	for (const step of pathBefore(tree, replace.offset)) {
		const field = sobjects.field(view.name, step, file);
		const target = field ? sobjects.target(field, file) : "";
		const next = target ? sobjects.object(target, file) : undefined;
		if (!next) {
			return unresolved("soql-field", replace, `${view.name}.${step}`);
		}
		view = next;
	}
	return { context: "soql-field", replace, items: fieldItems(view) };
}

function constructorFields(
	{ apex, sobjects }: Pick<WorkspaceIndexes, "apex" | "sobjects">,
	tree: SyntaxTree,
	context: Extract<CompletionContext, { kind: "argument" }>,
	file: string,
	offset: number,
	replace: Replace,
): ApexCompletion | undefined {
	const { call } = context;
	if (tree.kind[call.node] !== Syntax.New) {
		return undefined;
	}
	// Only where a field name goes: right after `(` or `,`, not after `=`.
	const { tokens } = tree;
	const before = tokenBefore(tree, replace.offset);
	if (
		before < 0 ||
		(tokens.kind[before] !== LPAREN && tokens.kind[before] !== COMMA) ||
		tokens.end[before] > offset
	) {
		return undefined;
	}
	const type = typeOfNew(tree, call.node);
	if (!type || apex.resolveType(type, file).length > 0) {
		return undefined;
	}
	// Unknown here may be a platform class (`new Http(`), not an SObject.
	const view = sobjects.object(type, file);
	if (!view) {
		return undefined;
	}
	return {
		context: "constructor-field",
		replace,
		// `new Child__c(Parent__r = parent)` sets the relationship: both kinds.
		items: fieldItems(view),
	};
}

function bindVariables(
	resolver: FileResolver,
	context: CompletionContext,
	offset: number,
	replace: Replace,
): ApexCompletion | undefined {
	if (context.kind !== "statement") {
		// Members of a bind's receiver need Apex member completion.
		return undefined;
	}
	return {
		context: "bind",
		replace,
		items: resolver.variablesAt(offset).map(({ name, type }) => ({
			label: name,
			kind: "variable" as const,
			detail: type,
		})),
	};
}

/** A view's fields, then the relationship of each lookup that names one. */
function fieldItems(view: SObjectView): ApexCompletionItem[] {
	const items: ApexCompletionItem[] = [];
	for (const field of view.fields.values()) {
		items.push({
			label: field.name,
			kind: "field",
			detail: field.type || field.apexType,
		});
		if (field.referenceTo && /__c$/i.test(field.name)) {
			items.push({
				label: `${field.name.slice(0, -1)}r`,
				kind: "relationship",
				detail: field.referenceTo,
			});
		}
	}
	return items.sort((a, b) => a.label.localeCompare(b.label));
}

function unresolved(
	context: ApexCompletion["context"],
	replace: Replace,
	what: string,
): ApexCompletion {
	return { context, replace, items: [], unresolved: what };
}

/** The identifier being typed at an offset: from its start to the offset. */
function wordBefore(tree: SyntaxTree, offset: number): Replace {
	const { tokens } = tree;
	const before = tokenBefore(tree, offset);
	if (
		before >= 0 &&
		tokens.kind[before] === IDENT &&
		tokens.end[before] >= offset
	) {
		return {
			offset: tokens.start[before],
			length: offset - tokens.start[before],
		};
	}
	return { offset, length: 0 };
}

/** `a.b.` before the word at `start`: the names of the path, in order. */
function pathBefore(tree: SyntaxTree, start: number): string[] {
	const { tokens } = tree;
	const path: string[] = [];
	let dot = tokenBefore(tree, start);
	while (
		dot > 0 &&
		tokens.kind[dot] === DOT &&
		tokens.kind[dot - 1] === IDENT
	) {
		path.unshift(textOf(tree, dot - 1));
		dot -= 2;
	}
	return path;
}

/** The type of a `New` node, dotted names joined, or undefined. */
function typeOfNew(tree: SyntaxTree, node: number): string | undefined {
	const { tokens } = tree;
	const last = tree.b[node];
	if (last < 0 || tokens.kind[last] !== IDENT) {
		return undefined;
	}
	let first = last;
	while (
		first >= 2 &&
		tokens.kind[first - 1] === DOT &&
		tokens.kind[first - 2] === IDENT
	) {
		first -= 2;
	}
	return tokens.text.slice(tokens.start[first], tokens.end[last]);
}

/** The query a subquery is in, or -1. */
function outerQuery(tree: SyntaxTree, query: number): number {
	let outer = tree.parent[query];
	while (outer >= 0 && tree.kind[outer] !== Syntax.Query) {
		outer = tree.parent[outer];
	}
	return outer;
}

/** Whether an offset is in a bind of an inline query. */
function isInBind(tree: SyntaxTree, offset: number): boolean {
	const before = tokenBefore(tree, offset);
	let node = nodeAt(tree, before);
	// `:` with nothing after it yet starts a bind.
	if (tree.tokens.kind[before] === COLON) {
		return isInQuery(tree, node);
	}
	for (; node >= 0; node = tree.parent[node]) {
		if (tree.kind[node] === Syntax.Bind) {
			return true;
		}
		if (tree.kind[node] === Syntax.Query && !tree.has(node, Flag.Unclosed)) {
			return false;
		}
	}
	return false;
}

function isInQuery(tree: SyntaxTree, node: number): boolean {
	for (let current = node; current >= 0; current = tree.parent[current]) {
		if (tree.kind[current] === Syntax.Query) {
			return true;
		}
	}
	return false;
}

function textOf(tree: SyntaxTree, token: number): string {
	return tree.tokens.text.slice(
		tree.tokens.start[token],
		tree.tokens.end[token],
	);
}
