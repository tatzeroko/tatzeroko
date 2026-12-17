import { Kind, type ReadonlyTokens, tokenize } from "../apex/lexer";
import { matchBrackets } from "../syntax/brackets";
import { isWord, queryEnd, readInlineQuery } from "../syntax/read-bodies";
import { Clause, Flag, Syntax, type SyntaxTree } from "../syntax/tree";

/** What a name in an inline SOQL query stands for. */
export type SoqlPlace =
	| {
			readonly kind: "field";
			/** The queried object, as written after FROM; in a subquery, the relationship. */
			readonly object: string;
			/** Relationships then the field: `Owner.Manager.Name`. */
			readonly path: ReadonlyArray<string>;
			/** Which part of the path the offset is in. */
			readonly segment: number;
			/**
			 * In a child-relationship subquery, the parent object: then `object`
			 * is the relationship (`Kids__r`, or `Contacts` in
			 * `FROM Account.Contacts`), not an object.
			 */
			readonly parent?: string;
	  }
	| { readonly kind: "object"; readonly object: string }
	/** The relationship a child subquery reads: `(SELECT … FROM Kids__r)`. */
	| {
			readonly kind: "relationship";
			readonly parent: string;
			readonly relationship: string;
	  }
	/** In the query, but neither: a keyword, a string, an alias. Not Apex. */
	| { readonly kind: "other" };

/**
 * A `SoqlPlace` read for exactly one text, from the Rust document store:
 * `place` is undefined where the store read the text and no query holds the
 * offset. A caller without an answer reads it with `soqlAt`.
 */
export type SoqlAnswer = {
	readonly place: SoqlPlace | undefined;
};

const OTHER: SoqlPlace = { kind: "other" };

const LPAREN = 40;
const RPAREN = 41;
const DOT = 46;
const LBRACKET = 91;

/** Words of SOQL that are never fields or objects. */
const KEYWORDS = new Set(
	`select from where and or not in includes excludes like order by asc desc
	nulls first last limit offset group having rollup cube with security_enforced
	user_mode system_mode data category above below at above_or_below for view
	reference update tracking viewstat all rows using scope typeof when then else
	end null true false`.split(/\s+/),
);

/**
 * The object or field path at an offset of Apex source, if it is inside an
 * inline SOQL query (`[SELECT … FROM …]`): `other` for strings, keywords,
 * aliases, and wherever the object is not plain (TYPEOF, a dotted FROM outside
 * a child subquery or naming another parent than the outer query's, a FROM
 * left unfinished, or a child-relationship subquery whose parent query has no
 * readable FROM). Undefined outside inline queries, in bind expressions
 * (`:name`), which are Apex, in SOSL, and in an unclosed subquery. A query
 * left unclosed while typing is read up to the end of its statement, so its
 * names are answered from the text it already has; the strict reading of a
 * query submitted for evaluation is unchanged.
 *
 * The query is read from tokens by the body reader, so comments and strings
 * never count as SOQL, and subqueries nest at any depth. `tokens` and
 * `pairs`, when given, must be those of `text`; a caller that has them saves
 * lexing the file and pairing its brackets again.
 */
export function soqlAt(
	text: string,
	offset: number,
	tokens?: ReadonlyTokens,
	pairs?: Int32Array,
): SoqlPlace | undefined {
	// Lexing the file is the cost; without SELECT up to the offset, skip it.
	const firstQuery = /\bselect\b/i.exec(text);
	if (!firstQuery || firstQuery.index > offset) {
		return undefined;
	}

	const lexed = tokens ?? tokenize(text);
	const paired = pairs ?? matchBrackets(lexed);
	const open = queryAround(lexed, paired, offset);
	if (open < 0) {
		return undefined;
	}
	return placeIn(readInlineQuery(lexed, paired, open), offset);
}

/**
 * The `[` of the outermost query holding an offset, either bracket included,
 * or -1. A query in a bind of another is read with it. A query left unclosed
 * while typing is read up to where Apex resumes (`queryEnd`): the end of its
 * statement, the next statement or the next member, as the body reader and
 * the Rust document store end it. A query submitted for evaluation still
 * needs its closing bracket.
 */
function queryAround(
	tokens: ReadonlyTokens,
	pairs: Int32Array,
	offset: number,
): number {
	const { count, kind, start, end } = tokens;
	for (let i = 0; i < count && start[i] <= offset; i++) {
		if (kind[i] !== LBRACKET) {
			continue;
		}
		const close = pairs[i];
		if (close > i) {
			const holdsOffset = offset <= start[close];
			if (holdsOffset && isWord({ tokens }, i + 1, "select")) {
				return i;
			}
			// Nothing inside a group that ends before the offset holds it.
			if (!holdsOffset) {
				i = close;
			}
			continue;
		}
		if (!isWord({ tokens }, i + 1, "select")) {
			continue;
		}
		// No closing bracket yet: the query ends where Apex resumes.
		const boundary = queryEnd({ tokens, pairs }, i + 1, count);
		const last = boundary - 1;
		if (offset <= end[last]) {
			return i;
		}
		i = last;
	}
	return -1;
}

/** The place at an offset of the query that is the tree's root. */
function placeIn(tree: SyntaxTree, offset: number): SoqlPlace | undefined {
	const { tokens } = tree;
	const query = innermostAt(tree, offset);
	if (query < 0) {
		return undefined;
	}
	// A root query left unclosed while typing is answered from the text it
	// has; an unclosed subquery has no certain end, so nothing inside it is.
	if (query !== 0 && tree.has(query, Flag.Unclosed)) {
		return undefined;
	}
	let top = query;
	for (let node = tree.parent[query]; node >= 0; node = tree.parent[node]) {
		if (tree.kind[node] === Syntax.Bind) {
			break;
		}
		if (tree.kind[node] === Syntax.Query) {
			top = node;
		}
	}

	const token = nameAt(tree, query, offset);
	const objectToken = tree.a[query];
	if (token < 0 || objectToken < 0 || hasTypeof(tree, query)) {
		return OTHER;
	}
	// `FROM Account.` while typing: the object is not known yet.
	if (tokens.kind[objectToken + 1] === DOT) {
		return OTHER;
	}

	// A dotted FROM names the relationship last (`Account.Contacts`), and is
	// only written in a child subquery.
	let fromStart = objectToken;
	while (
		tokens.kind[fromStart - 1] === DOT &&
		tokens.kind[fromStart - 2] === Kind.Ident
	) {
		fromStart -= 2;
	}
	const isDotted = fromStart < objectToken;
	const readsObject =
		!tree.has(query, Flag.Subquery) || tree.has(query, Flag.SemiJoin);
	if (
		isDotted &&
		(readsObject || !isAdjacentRun(tree, fromStart, objectToken))
	) {
		return OTHER;
	}
	const object = textOf(tree, objectToken);

	// A child-relationship subquery reads a relationship of the outer
	// query's object, which a dotted FROM names again.
	const outer = top === query ? -1 : tree.a[top];
	const outerObject =
		outer < 0 ||
		tokens.kind[outer - 1] === DOT ||
		tokens.kind[outer + 1] === DOT
			? undefined
			: textOf(tree, outer);
	let parent: string | undefined;
	if (isDotted) {
		parent = textOf(tree, fromStart, objectToken - 2);
		if (
			outerObject !== undefined &&
			parent.toLowerCase() !== outerObject.toLowerCase()
		) {
			return OTHER;
		}
	} else if (!readsObject) {
		parent = outerObject;
		if (parent === undefined) {
			return OTHER;
		}
	}

	if (token >= fromStart && token <= objectToken) {
		if (parent === undefined) {
			return { kind: "object", object };
		}
		if (token === objectToken) {
			return { kind: "relationship", parent, relationship: object };
		}
		// Only the first part of a dotted FROM names an object on its own.
		return token === fromStart
			? { kind: "object", object: textOf(tree, fromStart) }
			: OTHER;
	}
	if (token === tree.b[query]) {
		return OTHER;
	}

	return fieldAt(tree, token, query, object, parent);
}

/**
 * The innermost query holding an offset, or -1 when a bind holds it. A
 * subquery holds offsets after its `(` up to its `)`; a bind, those after its
 * `:` up to its end; the root, all from its `[` to its `]`.
 */
function innermostAt(tree: SyntaxTree, offset: number): number {
	const { start, end } = tree.tokens;
	let innermost = 0;
	for (let node = 1; node < tree.count; node++) {
		const kind = tree.kind[node];
		const first = tree.first[node];
		const last = tree.last[node];
		if (kind === Syntax.Query) {
			const limit = tree.has(node, Flag.Unclosed) ? end[last] : start[last];
			if (start[first] < offset && offset <= limit) {
				innermost = node;
			}
		} else if (kind === Syntax.Bind || kind === Syntax.Search) {
			if (start[first] < offset && offset <= end[last]) {
				innermost = node;
			}
		}
	}
	return tree.kind[innermost] === Syntax.Query ? innermost : -1;
}

/** The identifier an offset is in or touches, in a query, or -1. */
function nameAt(tree: SyntaxTree, query: number, offset: number): number {
	const { kind, start, end } = tree.tokens;
	for (let i = tree.first[query]; i <= tree.last[query]; i++) {
		if (start[i] > offset) {
			return -1;
		}
		if (kind[i] === Kind.Ident && offset <= end[i]) {
			return i;
		}
	}
	return -1;
}

/** A name in a query that is not its FROM: a field path, or `other`. */
function fieldAt(
	tree: SyntaxTree,
	token: number,
	query: number,
	object: string,
	parent: string | undefined,
): SoqlPlace {
	const { kind } = tree.tokens;
	// The dotted name around the token, written without spaces.
	let first = token;
	while (
		kind[first - 1] === DOT &&
		kind[first - 2] === Kind.Ident &&
		isAdjacentRun(tree, first - 2, first)
	) {
		first -= 2;
	}
	let last = token;
	while (
		kind[last + 1] === DOT &&
		kind[last + 2] === Kind.Ident &&
		isAdjacentRun(tree, last, last + 2)
	) {
		last += 2;
	}
	// A dot left over at either end (`Owner.`), or an aggregate's alias
	// (`COUNT(Id) total`).
	if (
		(kind[first - 1] === DOT && isAdjacentRun(tree, first - 1, first)) ||
		(kind[last + 1] === DOT && isAdjacentRun(tree, last, last + 1)) ||
		kind[first - 1] === RPAREN
	) {
		return OTHER;
	}

	const parts: string[] = [];
	for (let i = first; i <= last; i += 2) {
		parts.push(textOf(tree, i));
	}
	// A keyword, or a function rather than a field: `COUNT(`, `toLabel(`.
	if (KEYWORDS.has(parts[0].toLowerCase()) || kind[last + 1] === LPAREN) {
		return OTHER;
	}

	// `a.Owner.Name` with alias `a` is the path `Owner.Name` of the object.
	const alias = tree.b[query];
	const path =
		alias >= 0 &&
		parts.length > 1 &&
		parts[0].toLowerCase() === textOf(tree, alias).toLowerCase()
			? parts.slice(1)
			: parts;
	// Parts after the token count back from the last; on an alias it is -1.
	const segment = path.length - (last - token) / 2 - 1;
	if (segment < 0) {
		return OTHER;
	}
	return parent === undefined
		? { kind: "field", object, path, segment }
		: { kind: "field", object, path, segment, parent };
}

/** Whether a query's own SELECT has a TYPEOF item. */
function hasTypeof(tree: SyntaxTree, query: number): boolean {
	for (const clause of tree.children(query)) {
		if (
			tree.kind[clause] !== Syntax.Clause ||
			tree.a[clause] !== Clause.Select
		) {
			continue;
		}
		for (const item of tree.children(clause)) {
			if (isWord(tree, tree.first[item], "typeof")) {
				return true;
			}
		}
	}
	return false;
}

/** Whether tokens from `first` to `last` are written with nothing between them. */
function isAdjacentRun(tree: SyntaxTree, first: number, last: number): boolean {
	const { start, end } = tree.tokens;
	for (let i = first; i < last; i++) {
		if (end[i] !== start[i + 1]) {
			return false;
		}
	}
	return true;
}

/** The text from one token through another. */
function textOf(tree: SyntaxTree, first: number, last = first): string {
	const { text, start, end } = tree.tokens;
	return text.slice(start[first], end[last]);
}
