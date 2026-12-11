import type { ReadonlyTokens } from "../apex/lexer";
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
	return lastTokenBefore(tree.tokens, offset);
}

/** The last of the tokens that starts before an offset, or -1. */
export function lastTokenBefore(
	tokens: ReadonlyTokens,
	offset: number,
): number {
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

/** A range of the text in UTF-16 offsets: start inclusive, end exclusive. */
export type TextRange = readonly [start: number, end: number];

/** The call whose argument list holds a position, by its text. */
export type CallSyntax = {
	readonly isNew: boolean;
	/** The callee's name; for `new`, the type's last name. */
	readonly name: TextRange;
	/** For `new`, the type's dotted names, when it ends in a name. */
	readonly type?: TextRange;
	/** Offset of the `(`. */
	readonly open: number;
	/** Zero-based index of the argument the position is in. */
	readonly activeParameter: number;
	readonly isClosed: boolean;
};

/** What kind of completion applies at a position, by the text it needs. */
export type CompletionSyntax =
	| {
			readonly kind: "member";
			/** The receiver before the dot, from its first token to its last. */
			readonly receiver: TextRange;
	  }
	| { readonly kind: "argument" }
	| {
			readonly kind: "soql-field";
			/** The clause's `Clause` code; `Select` before any clause is read. */
			readonly clause: number;
			/** The FROM object, when the query has one yet. */
			readonly object?: TextRange;
			/** In a relationship subquery: the outer query's FROM object. */
			readonly relationshipOf?: TextRange;
	  }
	| {
			readonly kind: "soql-object";
			readonly isRelationship: boolean;
			/** In a relationship subquery: the outer query's FROM object. */
			readonly outerObject?: TextRange;
	  }
	| { readonly kind: "statement" }
	| { readonly kind: "none" };

/**
 * What completion and signature help need to know about the syntax at a
 * position, without a tree: the answer either syntax representation, this
 * module's or the Rust document's, can give alike.
 */
export type PositionSyntax = {
	readonly completion: CompletionSyntax;
	/** The innermost call holding the position, as `openCallAt` finds it. */
	readonly call?: CallSyntax;
	/** Whether the position is in a bind of an inline query. */
	readonly isInBind: boolean;
};

/** `positionSyntaxAt`'s answer where there is nothing to complete. */
const NO_POSITION: PositionSyntax = {
	completion: { kind: "none" },
	isInBind: false,
};

/** The position's syntax as this module's tree reads it. */
export function positionSyntaxAt(
	tree: SyntaxTree,
	offset: number,
): PositionSyntax {
	const context = completionAt(tree, offset);
	const call = openCallAt(tree, offset);
	const isInBind = isInBindAt(tree, offset);
	if (context.kind === "none" && !call && !isInBind) {
		return NO_POSITION;
	}
	return {
		completion: toCompletionSyntax(tree, context),
		call: call && toCallSyntax(tree, call),
		isInBind,
	};
}

function toCompletionSyntax(
	tree: SyntaxTree,
	context: CompletionContext,
): CompletionSyntax {
	switch (context.kind) {
		case "member":
			return {
				kind: "member",
				receiver: [
					tree.tokens.start[context.receiver[0]],
					tree.tokens.end[context.receiver[1]],
				],
			};
		case "argument":
			return { kind: "argument" };
		case "soql-field":
			return {
				kind: "soql-field",
				clause: context.clause,
				object: spanOf(tree, context.object),
				relationshipOf: spanOf(tree, context.relationshipOf),
			};
		case "soql-object": {
			const outer = context.isRelationship
				? outerQueryOf(tree, context.query)
				: -1;
			return {
				kind: "soql-object",
				isRelationship: context.isRelationship,
				outerObject: outer >= 0 ? spanOf(tree, tree.a[outer]) : undefined,
			};
		}
		default:
			return context;
	}
}

function toCallSyntax(tree: SyntaxTree, call: OpenCall): CallSyntax {
	const { tokens } = tree;
	const isNew = tree.kind[call.node] === Syntax.New;
	return {
		isNew,
		name: [tokens.start[call.name], tokens.end[call.name]],
		type: isNew ? typeOfNew(tree, call.node) : undefined,
		open: tokens.start[tree.a[call.node]],
		activeParameter: call.activeParameter,
		isClosed: call.isClosed,
	};
}

/** A token's span, or undefined for -1. */
function spanOf(tree: SyntaxTree, token: number): TextRange | undefined {
	return token < 0
		? undefined
		: [tree.tokens.start[token], tree.tokens.end[token]];
}

/** The query a subquery is in, or -1. */
function outerQueryOf(tree: SyntaxTree, query: number): number {
	let outer = tree.parent[query];
	while (outer >= 0 && tree.kind[outer] !== Syntax.Query) {
		outer = tree.parent[outer];
	}
	return outer;
}

/** The dotted names of a `New` node's type, when it ends in a name. */
function typeOfNew(tree: SyntaxTree, node: number): TextRange | undefined {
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
	return [tokens.start[first], tokens.end[last]];
}

/** Whether an offset is in a bind of an inline query. */
function isInBindAt(tree: SyntaxTree, offset: number): boolean {
	const before = tokenBefore(tree, offset);
	let node = nodeAt(tree, before);
	// `:` with nothing after it yet starts a bind.
	if (tree.tokens.kind[before] === COLON) {
		for (let current = node; current >= 0; current = tree.parent[current]) {
			if (tree.kind[current] === Syntax.Query) {
				return true;
			}
		}
		return false;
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
