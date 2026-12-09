import { type ReadonlyTokens, tokenize } from "../apex/lexer";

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

const OTHER: SoqlPlace = { kind: "other" };

const LBRACKET = 91;
const RBRACKET = 93;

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
 * a child subquery, or a child-relationship subquery whose parent query has no
 * readable FROM). Undefined outside queries
 * and in bind expressions (`:name`), which are Apex, and in SOSL.
 *
 * Needs no index, only the text and its tokens. Strings and nested SELECTs are blanked with spaces of
 * the same length, so offsets into the query stay valid throughout. `tokens`,
 * when given, must be those of `text`; a caller that has them saves lexing
 * the file again.
 */
export function soqlAt(
	text: string,
	offset: number,
	tokens?: ReadonlyTokens,
): SoqlPlace | undefined {
	// Lexing the file is the cost; without `[SELECT` up to the offset, skip it.
	const firstQuery = /\[\s*select\b/i.exec(text);
	if (!firstQuery || firstQuery.index > offset) {
		return undefined;
	}

	const brackets = bracketsAround(tokens ?? tokenize(text), offset);
	if (!brackets) {
		return undefined;
	}

	const [open, close] = brackets;
	const query = blankStrings(text.slice(open + 1, close));
	const queryOffset = offset - open - 1;
	if (!/^\s*select\b/i.test(query) || isInBind(query, queryOffset)) {
		return undefined;
	}

	// The innermost SELECT holding the offset, with its own subqueries blanked.
	// Parentheses close inner first, so once a subquery is chosen, `from >= start`
	// keeps the enclosing ones from replacing it.
	let start = 0;
	let end = query.length;
	const openParens: number[] = [];
	for (let i = 0; i < query.length; i++) {
		if (query[i] === "(") {
			openParens.push(i);
		} else if (query[i] === ")") {
			const from = openParens.pop();
			if (
				from !== undefined &&
				from < queryOffset &&
				queryOffset <= i &&
				from >= start
			) {
				if (/^\(\s*select\b/i.test(query.slice(from))) {
					start = from + 1;
					end = i;
				}
			}
		}
	}
	const ownQuery = blankSubqueries(query.slice(start, end));
	const localOffset = queryOffset - start;

	// The object after FROM, which may name a parent and a relationship
	// (`Account.Contacts`), and an optional alias that is not a clause keyword.
	const fromClause =
		/\bfrom\s+([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)(?:\s+(?!(?:where|with|order|group|limit|offset|for|using|update)\b)([A-Za-z_]\w*))?/i.exec(
			ownQuery,
		);
	if (!fromClause) {
		return OTHER;
	}
	const object = fromClause[1];
	const fromParts = object.split(".");
	// A dotted FROM names the relationship last (`Account.Contacts`).
	const relationship =
		fromParts.length > 1
			? {
					parent: fromParts.slice(0, -1).join("."),
					name: fromParts[fromParts.length - 1],
				}
			: undefined;
	const alias = fromClause[2];
	const objectOffset = fromClause.index + fromClause[0].indexOf(object, 4);
	// The alias is the clause's last word, whatever whitespace precedes it.
	const aliasOffset =
		alias === undefined
			? -1
			: fromClause.index + fromClause[0].length - alias.length;

	// The dotted name around the offset.
	const isNameCharacter = (character: string | undefined) =>
		character !== undefined && /[\w.]/.test(character);
	let left = localOffset;
	while (left > 0 && isNameCharacter(ownQuery[left - 1])) {
		left--;
	}
	let right = localOffset;
	while (right < ownQuery.length && isNameCharacter(ownQuery[right])) {
		right++;
	}
	const name = ownQuery.slice(left, right);
	if (!/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(name)) {
		return OTHER;
	}

	const before = ownQuery.slice(0, left).trimEnd();
	if (/\btypeof\b/i.test(ownQuery)) {
		return OTHER;
	}

	// The top-level query and semi-joins (`Id IN (SELECT …)`) read an object.
	const readsObject =
		start === 0 || /\bin\s*\(\s*$/i.test(query.slice(0, start));
	// `Parent.Relationship` is only written in a child subquery.
	if (readsObject && relationship !== undefined) {
		return OTHER;
	}
	// A child-relationship subquery reads a relationship of the parent's object.
	// A dotted FROM names both; one whose outer FROM is dotted has no object to
	// read, because the relationship's child object is not in the text.
	const outerFrom = readsObject
		? undefined
		: /\bfrom\s+([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)/i.exec(
				blankSubqueries(query),
			)?.[1];
	const parent =
		relationship?.parent ??
		(outerFrom === undefined || outerFrom.includes(".")
			? undefined
			: outerFrom);
	if (!readsObject && parent === undefined) {
		return OTHER;
	}

	// Which segment of a dotted FROM the offset is in, counting dots before it.
	const fromSegment =
		left === objectOffset && name === object
			? ownQuery.slice(left, localOffset).split(".").length - 1
			: -1;

	if (left === objectOffset && name === object) {
		if (relationship !== undefined) {
			if (ownQuery[localOffset] === ".") {
				return OTHER;
			}
			if (fromSegment === fromParts.length - 1) {
				return {
					kind: "relationship",
					parent: relationship.parent,
					relationship: relationship.name,
				};
			}
			// Only the first segment names an object on its own.
			return fromSegment === 0
				? { kind: "object", object: fromParts[0] }
				: OTHER;
		}
		return parent === undefined
			? { kind: "object", object }
			: { kind: "relationship", parent, relationship: object };
	}

	// The object's alias itself.
	if (alias !== undefined && left === aliasOffset) {
		return OTHER;
	}
	// Aliases of aggregates (`COUNT(Id) total`).
	if (before.endsWith(")")) {
		return OTHER;
	}
	const parts = name.split(".");
	if (KEYWORDS.has(parts[0].toLowerCase())) {
		return OTHER;
	}
	// A function, not a field: `COUNT(`, `toLabel(`.
	if (/^\s*\(/.test(ownQuery.slice(right))) {
		return OTHER;
	}

	// `a.Owner.Name` with alias `a` is the path `Owner.Name` of the object.
	const path =
		alias !== undefined &&
		parts.length > 1 &&
		parts[0].toLowerCase() === alias.toLowerCase()
			? parts.slice(1)
			: parts;
	// Dots after the offset count back from the last segment; on an alias it is -1.
	const segment =
		path.length -
		(ownQuery.slice(localOffset, right).match(/\./g)?.length ?? 0) -
		1;
	if (segment < 0) {
		return OTHER;
	}

	if (relationship !== undefined) {
		return {
			kind: "field",
			object: relationship.name,
			path,
			segment,
			parent: relationship.parent,
		};
	}
	return parent === undefined
		? { kind: "field", object, path, segment }
		: { kind: "field", object, path, segment, parent };
}

/**
 * Offsets of the innermost `[` and its matching `]` around an offset, either
 * one included. Brackets are paired as Apex tokens, so a bracket in a string
 * or a comment counts for nothing, and one in a bind expression (`:ids[0]`)
 * pairs inside the query. A stray `]` pairs with nothing. Undefined when no
 * pair holds the offset, as while a query is still unclosed.
 */
function bracketsAround(
	{ count, kind, start }: ReadonlyTokens,
	offset: number,
): [open: number, close: number] | undefined {
	const openers: number[] = [];
	for (let i = 0; i < count; i++) {
		if (kind[i] === LBRACKET) {
			openers.push(start[i]);
		} else if (kind[i] === RBRACKET) {
			const open = openers.pop();
			// Pairs close innermost first: the first around the offset is it.
			if (open !== undefined && open <= offset && offset <= start[i]) {
				return [open, start[i]];
			}
		}
	}
	return undefined;
}

/**
 * Whether an offset of a query is in a bind expression, which is Apex: from
 * `:` through a dotted name with its calls and indexes, as in
 * `:records[i].Name` or `:m.get(key)`, whatever precedes the `:` (`IN:ids`).
 * It may start with a parenthesis (`:('x' + y)`) or an inline query
 * (`:[SELECT … ].Name`). An operator outside parentheses ends it: in
 * `:i + 1`, the `+ 1` is read as the query's. One that starts with a string
 * (`:'ab'.left(1)`) is not recognised, because a quote in a comment inside
 * the query would make the rest of it a bind.
 * A number after `:` is part of a date literal (`LAST_N_DAYS:7`), not a
 * bind. Brackets of a bind left unclosed while typing run to the end of the
 * query.
 */
function isInBind(query: string, offset: number): boolean {
	for (const bind of query.matchAll(/:\s*(?=[A-Za-z_([])/g)) {
		let end = bind.index + bind[0].length;
		let depth = 0;
		for (; end < query.length; end++) {
			const character = query[end];
			if (character === "(" || character === "[") {
				depth++;
			} else if (character === ")" || character === "]") {
				if (depth === 0) {
					break;
				}
				depth--;
			} else if (depth === 0 && !/[\w.]/.test(character)) {
				break;
			}
		}
		if (bind.index < offset && offset <= end) {
			return true;
		}
	}
	return false;
}

/**
 * Replaces the contents of quoted strings with spaces, keeping the quotes and
 * the length. An unterminated string runs to the end of the text.
 */
function blankStrings(text: string): string {
	return text.replace(/'(?:\\.|[^'\\])*'?/g, (literal) =>
		`'${" ".repeat(Math.max(0, literal.length - 2))}'`.slice(0, literal.length),
	);
}

/**
 * Replaces parenthesized SELECTs with spaces, keeping offsets, and repeats
 * until none matches. A SELECT matches when the parentheses inside it nest at
 * most one level: one holding a subquery without parentheses of its own is
 * blanked whole with it, and one holding a subquery with its own parentheses
 * matches only after that subquery is blanked. A SELECT holding deeper
 * parentheses that are not a SELECT, as in `WHERE (a AND (b))`, never matches
 * and stays.
 */
function blankSubqueries(text: string): string {
	let blanked = text;
	for (;;) {
		const subquery = /\(\s*select\b[^()]*(?:\([^()]*\)[^()]*)*\)/i.exec(
			blanked,
		);
		if (!subquery) {
			return blanked;
		}
		blanked =
			blanked.slice(0, subquery.index) +
			" ".repeat(subquery[0].length) +
			blanked.slice(subquery.index + subquery[0].length);
	}
}
