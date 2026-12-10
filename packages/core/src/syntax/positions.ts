import { Clause, Flag, Syntax, type SyntaxTree } from "./tree";

/*
 * Questions an editor feature asks about one position of a `SyntaxTree`:
 * which call's arguments it is in, and what kind of completion applies.
 * Each reads the tree and its tokens and keeps no state. Offsets are UTF-16,
 * as the lexer's.
 */

const IDENT = 1;
const STRING = 3;
const QUOTE = 39;
const BACKSLASH = 92;
const LPAREN = 40;
const DOT = 46;
const COLON = 58;
const SLASH = 47;
const STAR = 42;

/** The call whose argument list holds an offset, for signature help. */
export type OpenCall = {
	/** The `Call` or `New` node. */
	readonly node: number;
	/** The callee's name token; for `new`, the type's last token. */
	readonly name: number;
	/** First token of the receiver (`a` in `a.b.c(`), or -1 for a bare call or `new`. */
	readonly receiver: number;
	/** Zero-based index of the argument the offset is in. */
	readonly activeParameter: number;
	readonly isClosed: boolean;
};

/**
 * The innermost call or `new T(` whose parentheses hold an offset: after its
 * `(` and up to its `)`, or, for an unclosed call, up to the start of the
 * token after its last one. Undefined outside calls, and in a comment or
 * literal.
 */
export function openCallAt(
	tree: SyntaxTree,
	offset: number,
): OpenCall | undefined {
	if (isInsideCommentOrLiteral(tree, offset)) {
		return undefined;
	}
	const { tokens } = tree;
	let found = -1;
	// Pre-order: of nested calls holding the offset, the innermost comes last.
	for (let node = 0; node < tree.count; node++) {
		const kind = tree.kind[node];
		if (kind !== Syntax.Call && kind !== Syntax.New) {
			continue;
		}
		if (tokens.start[tree.first[node]] > offset) {
			break;
		}
		const open = tree.a[node];
		if (open < 0 || tokens.kind[open] !== LPAREN || tokens.end[open] > offset) {
			continue;
		}
		if (offset <= limitOf(tree, node)) {
			found = node;
		}
	}
	if (found < 0) {
		return undefined;
	}

	let activeParameter = 0;
	for (const child of tree.children(found)) {
		const comma = tree.b[child];
		if (
			tree.kind[child] === Syntax.Argument &&
			comma >= 0 &&
			tokens.end[comma] <= offset
		) {
			activeParameter++;
		}
	}
	const isNew = tree.kind[found] === Syntax.New;
	return {
		node: found,
		name: isNew ? tree.b[found] : tree.first[found],
		receiver: isNew ? -1 : tree.b[found],
		activeParameter,
		isClosed: !tree.has(found, Flag.Unclosed),
	};
}

/** What kind of completion applies at an offset, with the context it needs. */
export type CompletionContext =
	| {
			readonly kind: "member";
			/** First and last token of the receiver, before the dot. */
			readonly receiver: readonly [first: number, last: number];
	  }
	| { readonly kind: "argument"; readonly call: OpenCall }
	| {
			readonly kind: "soql-field";
			/** The `Query` node. */
			readonly query: number;
			/** The clause's `Clause` code; `Select` before any clause is read. */
			readonly clause: number;
			/** The FROM object's token, or -1 when the query has none yet. */
			readonly object: number;
			/** In a relationship subquery: the outer query's FROM object token. */
			readonly relationshipOf: number;
	  }
	| {
			readonly kind: "soql-object";
			readonly query: number;
			readonly isRelationship: boolean;
	  }
	| { readonly kind: "statement" }
	| { readonly kind: "none" };

const NONE: CompletionContext = { kind: "none" };

/**
 * The completion context at an offset in typed or half-typed source. Member
 * access wins over an enclosing call; in a query, a bind is Apex again. The
 * token before the offset decides: a word being typed, a `.`, or other
 * punctuation. Outside bodies, and in comments and literals, there is none.
 */
export function completionAt(
	tree: SyntaxTree,
	offset: number,
): CompletionContext {
	const { tokens } = tree;
	const before = tokenBefore(tree, offset);
	if (before < 0 || isInsideCommentOrLiteral(tree, offset)) {
		return NONE;
	}
	// A word the cursor is in or at the end of is being typed: the token before it decides.
	const isTyping =
		tokens.kind[before] === IDENT && tokens.end[before] >= offset;
	const anchor = isTyping && before > 0 ? before - 1 : before;
	const node = nodeAt(tree, before);
	if (node < 0) {
		return NONE;
	}

	// `obj.`, `obj.na`: a member node at the dot, or a call being named after it.
	let dot = -1;
	if (tokens.kind[anchor] === DOT) {
		dot = anchor;
	} else if (tokens.kind[before] === DOT) {
		dot = before;
	}
	if (dot >= 0) {
		const isMember = tree.kind[node] === Syntax.Member && tree.b[node] === dot;
		const isCallee =
			tree.kind[node] === Syntax.Call &&
			tree.first[node] === dot + 1 &&
			tree.b[node] >= 0;
		if (isMember || isCallee) {
			return {
				kind: "member",
				receiver: [isMember ? tree.a[node] : tree.b[node], dot - 1],
			};
		}
		if (dot > 0 && tokens.kind[dot - 1] === IDENT && !isInQuery(tree, node)) {
			// The tree read `obj.` and the next line's `Integer x` as one
			// qualified type: still a member of the dotted names before it.
			let receiverStart = dot - 1;
			while (
				receiverStart >= 2 &&
				tokens.kind[receiverStart - 1] === DOT &&
				tokens.kind[receiverStart - 2] === IDENT
			) {
				receiverStart -= 2;
			}
			return { kind: "member", receiver: [receiverStart, dot - 1] };
		}
	}

	const soql = soqlContextAt(tree, node, before, anchor);
	if (soql) {
		return soql;
	}
	const call = openCallAt(tree, offset);
	if (call) {
		return { kind: "argument", call };
	}
	for (let current = node; current >= 0; current = tree.parent[current]) {
		if (tree.kind[current] === Syntax.Body) {
			return { kind: "statement" };
		}
	}
	return NONE;
}

/** The SOQL context of a node, or undefined outside queries and in a bind. */
function soqlContextAt(
	tree: SyntaxTree,
	node: number,
	before: number,
	anchor: number,
): CompletionContext | undefined {
	let query = -1;
	let clause = -1;
	for (let current = node; current >= 0; current = tree.parent[current]) {
		const kind = tree.kind[current];
		if (kind === Syntax.Bind) {
			return undefined;
		}
		if (kind === Syntax.Clause && clause < 0) {
			clause = current;
		}
		if (kind === Syntax.Query) {
			query = current;
			break;
		}
	}
	if (query < 0) {
		return undefined;
	}
	// Right after a bind's `:`, before its expression is typed: Apex.
	if (
		tree.tokens.kind[anchor] === COLON ||
		tree.tokens.kind[before] === COLON
	) {
		return undefined;
	}
	// Just after a query's closing bracket is Apex again.
	if (tree.last[query] === before && !tree.has(query, Flag.Unclosed)) {
		return undefined;
	}

	const isRelationship =
		tree.has(query, Flag.Subquery) && !tree.has(query, Flag.SemiJoin);
	const clauseCode = clause >= 0 ? tree.a[clause] : Clause.Select;
	if (
		clauseCode === Clause.From &&
		(anchor === tree.first[clause] || before === tree.first[clause])
	) {
		return { kind: "soql-object", query, isRelationship };
	}
	let relationshipOf = -1;
	if (isRelationship) {
		let outer = tree.parent[query];
		while (outer >= 0 && tree.kind[outer] !== Syntax.Query) {
			outer = tree.parent[outer];
		}
		relationshipOf = outer >= 0 ? tree.a[outer] : -1;
	}
	return {
		kind: "soql-field",
		query,
		clause: clauseCode,
		object: tree.a[query],
		relationshipOf,
	};
}

function isInQuery(tree: SyntaxTree, node: number): boolean {
	for (let current = node; current >= 0; current = tree.parent[current]) {
		const kind = tree.kind[current];
		if (kind === Syntax.Bind) {
			return false;
		}
		if (kind === Syntax.Query) {
			return true;
		}
	}
	return false;
}

/** The innermost node whose span holds a token, or -1. */
export function nodeAt(tree: SyntaxTree, token: number): number {
	let found = -1;
	for (let node = 0; node < tree.count; node++) {
		if (tree.first[node] > token) {
			break;
		}
		if (tree.last[node] >= token) {
			found = node;
		}
	}
	return found;
}

/** The last token that starts before an offset, or -1. */
export function tokenBefore(tree: SyntaxTree, offset: number): number {
	const { tokens } = tree;
	let low = 0;
	let high = tokens.count - 1;
	let found = -1;
	while (low <= high) {
		const middle = (low + high) >> 1;
		if (tokens.start[middle] < offset) {
			found = middle;
			low = middle + 1;
		} else {
			high = middle - 1;
		}
	}
	return found;
}

/**
 * Whether an offset is inside a string or number literal, or inside a
 * comment. Comments are not tokens, so the gap between the token before the
 * offset and the offset is read for one.
 */
function isInsideCommentOrLiteral(tree: SyntaxTree, offset: number): boolean {
	const { tokens } = tree;
	const before = tokenBefore(tree, offset);
	if (
		before >= 0 &&
		tokens.kind[before] !== IDENT &&
		tokens.end[before] - tokens.start[before] > 1 &&
		tokens.end[before] > offset
	) {
		// Inside a literal, or between the characters of `!=`.
		return true;
	}
	if (
		before >= 0 &&
		tokens.kind[before] === STRING &&
		tokens.end[before] === offset &&
		!isClosedString(tokens.text, tokens.start[before], tokens.end[before])
	) {
		// At the end of a string still being typed: `'abc|`.
		return true;
	}
	const text = tokens.text;
	let at = before >= 0 ? tokens.end[before] : 0;
	while (at < offset) {
		const code = text.charCodeAt(at);
		if (code === SLASH && text.charCodeAt(at + 1) === SLASH) {
			const lineEnd = text.indexOf("\n", at);
			if (lineEnd < 0 || lineEnd >= offset) {
				return true;
			}
			at = lineEnd + 1;
		} else if (code === SLASH && text.charCodeAt(at + 1) === STAR) {
			const close = text.indexOf("*/", at + 2);
			if (close < 0 || close + 2 > offset) {
				return true;
			}
			at = close + 2;
		} else {
			at++;
		}
	}
	return false;
}

/** The last offset inside a node's group: its `)`, or the start of the token after an unclosed one. */
function limitOf(tree: SyntaxTree, node: number): number {
	const { tokens } = tree;
	if (!tree.has(node, Flag.Unclosed)) {
		return tokens.start[tree.last[node]];
	}
	const after = tree.last[node] + 1;
	return after < tokens.count ? tokens.start[after] : tokens.text.length;
}

/** Whether a string token ends with its closing quote, not an escaped one. */
function isClosedString(text: string, start: number, end: number): boolean {
	if (end - start < 2 || text.charCodeAt(end - 1) !== QUOTE) {
		return false;
	}
	let backslashes = 0;
	for (let i = end - 2; i > start && text.charCodeAt(i) === BACKSLASH; i--) {
		backslashes++;
	}
	return backslashes % 2 === 0;
}
