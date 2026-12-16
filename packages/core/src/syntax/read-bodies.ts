import type { ReadonlyTokens } from "../apex/lexer";
import { matchBrackets } from "./brackets";
import { BodyKind, Clause, Flag, Syntax, SyntaxTree } from "./tree";

/*
 * Reads the bodies of an Apex file into a `SyntaxTree`: statements as spans,
 * and inside expressions only calls, `new`, member accesses and inline SOQL.
 * There is no operator precedence: between those, tokens are left as they are.
 *
 * Tolerance follows the lexer's: never throws, and every token of a body
 * belongs to exactly one statement. A group whose closing bracket is missing
 * ends before the next `;`, `{` or `}` at its level, and is flagged
 * `Unclosed`; tokens that fit nowhere become `Error` nodes. Brackets are
 * paired by `matchBrackets`, as the resolver pairs them, so a missing `)`
 * spoils only the block around it.
 */

const LPAREN = 40;
const AT = 64;
const RPAREN = 41;
const COMMA = 44;
const DOT = 46;
const COLON = 58;
const SEMI = 59;
const LT = 60;
const EQ = 61;
const GT = 62;
const QUESTION = 63;
const LBRACKET = 91;
const RBRACKET = 93;
const LBRACE = 123;
const RBRACE = 125;
const IDENT = 1;
const NUMBER = 2;
const STRING = 3;

/** Nesting beyond this reads the rest of the group as one `Error` node. */
const MAX_DEPTH = 256;

/** Lookahead bound for an annotation's arguments in `startsDeclaration`. */
const MAX_ANNOTATION_SCAN = 256;

/** Lookahead bound for a type in `startsDeclaration`, as the Rust parser's. */
const MAX_TYPE_SCAN = 256;

/**
 * Words that start an Apex statement or expression and never belong to a
 * query outside its binds: the Rust parser's statement keywords, less the
 * words queries share with Apex (`null`, `true`, `false`, `ELSE` of
 * `TYPEOF`, `UPDATE` of `FOR UPDATE`). `for` resumes Apex only as `for (`.
 */
const RESUMES_APEX = new Set([
	"if",
	"while",
	"do",
	"try",
	"return",
	"throw",
	"break",
	"continue",
	"switch",
	"new",
	"this",
	"super",
	"insert",
	"upsert",
	"delete",
	"undelete",
	"merge",
	"catch",
	"finally",
	"instanceof",
]);

/** Modifiers of a member declaration; `final`, `static` and `transient` are also read inside bodies. */
const MEMBER_MODIFIERS = new Set([
	"public",
	"private",
	"protected",
	"global",
	"static",
	"final",
	"abstract",
	"virtual",
	"override",
	"transient",
	"testmethod",
	"webservice",
]);

/** Lookahead bound for `nextStatementStart`; a longer argument is taken as one. */
const MAX_ARGUMENT_SCAN = 1024;

/** Words before `(` that open a statement header or are operators, never a call. */
const NOT_CALLED = new Set([
	"if",
	"while",
	"for",
	"catch",
	"switch",
	"return",
	"throw",
	"else",
	"instanceof",
	"on",
	"when",
	"and",
	"or",
	"not",
	"in",
]);
/** Words that cannot start a declaration's type. */
const NOT_A_TYPE = new Set([
	"new",
	"return",
	"throw",
	"instanceof",
	"else",
	"insert",
	"update",
	"upsert",
	"delete",
	"undelete",
	"merge",
	"when",
	"in",
	"and",
	"or",
	"not",
	"if",
	"for",
	"while",
	"do",
	"try",
	"catch",
	"finally",
	"switch",
	"break",
	"continue",
	"this",
	"super",
	"null",
	"true",
	"false",
]);
const DML = new Set([
	"insert",
	"update",
	"upsert",
	"delete",
	"undelete",
	"merge",
]);
const AGGREGATE_FUNCTIONS = new Set([
	"avg",
	"count",
	"count_distinct",
	"max",
	"min",
	"sum",
]);
/** Words after FROM's object that start a clause, so they are not its alias. */
const NOT_AN_ALIAS = new Set([
	"where",
	"with",
	"order",
	"group",
	"limit",
	"offset",
	"for",
	"using",
	"update",
	"having",
	"all",
]);

type Reader = {
	readonly tokens: ReadonlyTokens;
	readonly pairs: Int32Array;
	readonly tree: SyntaxTree;
	depth: number;
	/** The offset whose member alone is read, or -1 to read every member. */
	readonly focus: number;
	/** Where an unclosed list ended before the next statement, or -1. */
	stopAt: number;
};

/**
 * Reads every body and inline query of a file's tokens. `pairs` are the
 * tokens' bracket pairs, when the caller has them already.
 */
export function readBodies(
	tokens: ReadonlyTokens,
	pairs: Int32Array = matchBrackets(tokens),
): SyntaxTree {
	return readMembersAround(tokens, pairs, -1);
}

/**
 * Reads only the body or field initializer whose member spans an offset, and
 * the types around it: every node that holds the offset, as `readBodies`
 * gives it, without reading the rest of a large file. Other members' bodies
 * are passed over by their bracket pairs.
 */
export function readBodyAt(
	tokens: ReadonlyTokens,
	pairs: Int32Array,
	offset: number,
): SyntaxTree {
	return readMembersAround(tokens, pairs, offset);
}

function readMembersAround(
	tokens: ReadonlyTokens,
	pairs: Int32Array,
	focus: number,
): SyntaxTree {
	const reader: Reader = {
		tokens,
		pairs,
		tree: new SyntaxTree(tokens),
		depth: 0,
		focus,
		stopAt: -1,
	};
	readMembers(reader, 0, tokens.count, -1);
	reader.tree.seal();
	return reader.tree;
}

/**
 * Reads one inline query alone: the `[` at `open` with all it holds. A
 * question about a single query need not read the whole file.
 */
export function readInlineQuery(
	tokens: ReadonlyTokens,
	pairs: Int32Array,
	open: number,
): SyntaxTree {
	const reader: Reader = {
		tokens,
		pairs,
		tree: new SyntaxTree(tokens),
		depth: 0,
		focus: -1,
		stopAt: -1,
	};
	readQuery(reader, open, tokens.count, -1, 0);
	reader.tree.seal();
	return reader.tree;
}

// ---------------------------------------------------------------- members

/**
 * Finds bodies among the members between two tokens: a type's body, or the
 * whole file. A member ends at `;` or at its brace group; what precedes the
 * `{` decides what the group is.
 */
function readMembers(reader: Reader, from: number, to: number, parent: number) {
	const { pairs } = reader;
	let headerStart = from;
	for (let i = from; i < to; i++) {
		const tokenKind = kindAt(reader, i);
		if (tokenKind === SEMI || tokenKind === RBRACE) {
			headerStart = i + 1;
			continue;
		}
		if (tokenKind === LPAREN || tokenKind === LBRACKET) {
			// Annotations' and parameters' parentheses, as one unit.
			if (pairs[i] > i && pairs[i] < to) {
				i = pairs[i];
			}
			continue;
		}
		if (tokenKind === EQ) {
			// A field initializer runs to its `;`.
			const end = skipFieldInitializer(reader, i + 1, to);
			i = isAround(reader, headerStart, end)
				? readFieldInitializer(reader, i, to, parent)
				: end;
			headerStart = i + 1;
			continue;
		}
		if (tokenKind !== LBRACE) {
			continue;
		}

		const close = pairs[i] > i && pairs[i] < to ? pairs[i] : to;
		if (!isAround(reader, headerStart, close)) {
			i = close;
			headerStart = close + 1;
			continue;
		}
		const headerEnd = i - 1;
		if (headerHas(reader, headerStart, headerEnd, "trigger")) {
			readBody(reader, BodyKind.Trigger, headerStart, i, to, parent);
		} else if (
			headerHas(reader, headerStart, headerEnd, "class") ||
			headerHas(reader, headerStart, headerEnd, "interface")
		) {
			// Apex nests types one level deep; past the limit, bodies go unread.
			if (enter(reader)) {
				readMembers(reader, i + 1, close, parent);
			}
			leave(reader);
		} else if (headerHas(reader, headerStart, headerEnd, "enum")) {
			// Values only.
		} else if (kindAt(reader, headerEnd) === RPAREN) {
			readBody(reader, BodyKind.Method, headerStart, i, to, parent);
		} else if (headerEnd < headerStart || isWord(reader, headerEnd, "static")) {
			readBody(reader, BodyKind.Initializer, headerStart, i, to, parent);
		} else {
			readAccessors(reader, i + 1, close, parent);
		}
		i = close;
		headerStart = close + 1;
	}
}

/** `{ get { … } set; }`: each accessor with a block is a body. */
function readAccessors(
	reader: Reader,
	from: number,
	to: number,
	parent: number,
) {
	let headerStart = from;
	for (let i = from; i < to; i++) {
		const tokenKind = kindAt(reader, i);
		if (tokenKind === SEMI || tokenKind === RBRACE) {
			headerStart = i + 1;
		} else if (tokenKind === LBRACE) {
			readBody(reader, BodyKind.Accessor, headerStart, i, to, parent);
			const close = reader.pairs[i];
			i = close > i && close < to ? close : to;
			headerStart = i + 1;
		}
	}
}

/** Whether the focus, if any, lies in the tokens `first` to `last` (either may be past the end). */
function isAround(reader: Reader, first: number, last: number): boolean {
	const { focus, tokens } = reader;
	if (focus < 0) {
		return true;
	}
	const start =
		first < tokens.count ? tokens.start[first] : Number.POSITIVE_INFINITY;
	const end = last < tokens.count ? tokens.end[last] : Number.POSITIVE_INFINITY;
	return start <= focus && focus <= end;
}

/** The `;` ending a field initializer, or the `}` ending the type, without reading it. */
function skipFieldInitializer(
	reader: Reader,
	from: number,
	to: number,
): number {
	for (let i = from; i < to; i++) {
		const tokenKind = kindAt(reader, i);
		if (tokenKind === SEMI || tokenKind === RBRACE) {
			return i;
		}
		if (
			tokenKind === LPAREN ||
			tokenKind === LBRACKET ||
			tokenKind === LBRACE
		) {
			const close = reader.pairs[i];
			if (close > i && close < to) {
				i = close;
			}
		}
	}
	return to;
}

/**
 * Reads a field initializer, from its `=`, as a body of kind `Field` holding
 * an expression, so its calls, `new` and queries get nodes as they do in a
 * body; returns its `;`, or the `}` ending the type when the `;` is missing.
 * A stray closer is passed over.
 */
function readFieldInitializer(
	reader: Reader,
	equals: number,
	to: number,
	parent: number,
): number {
	const { tree } = reader;
	const body = tree.add(Syntax.Body, equals, parent);
	tree.a[body] = BodyKind.Field;
	let i = equals + 1;
	while (i < to) {
		i = readExpression(reader, i, to, body, false);
		const tokenKind = kindAt(reader, i);
		if (tokenKind === SEMI || tokenKind === RBRACE) {
			break;
		}
		const close = reader.pairs[i];
		i = tokenKind === LBRACE && close > i && close < to ? close + 1 : i + 1;
	}
	const end = Math.min(i, to);
	tree.last[body] = end - 1;
	return end;
}

/**
 * A body: its parameters, if the header ends with them, then its block. The
 * node spans from the parameters' `(` (or the `{`) to the block's end.
 */
function readBody(
	reader: Reader,
	bodyKind: number,
	headerStart: number,
	open: number,
	to: number,
	parent: number,
) {
	const { tree, pairs } = reader;
	const parametersClose = open - 1;
	const parametersOpen =
		bodyKind === BodyKind.Method && kindAt(reader, parametersClose) === RPAREN
			? pairs[parametersClose]
			: -1;
	const body = tree.add(
		Syntax.Body,
		parametersOpen >= headerStart ? parametersOpen : open,
		parent,
	);
	tree.a[body] = bodyKind;
	tree.b[body] = open;
	if (parametersOpen >= headerStart) {
		readParameters(reader, parametersOpen, parametersClose, body);
	}
	// Read first: the arena may grow while reading, replacing `tree.last`.
	const next = readBlock(reader, open, to, body);
	tree.last[body] = next - 1;
}

/** `(Integer a, final List<X> b)`: one declarator per parameter, named by its last word. */
function readParameters(
	reader: Reader,
	open: number,
	close: number,
	body: number,
) {
	const { tree } = reader;
	let first = open + 1;
	for (let i = open + 1; i <= close; i++) {
		const tokenKind = kindAt(reader, i);
		const typeArgumentsEnd =
			tokenKind === LT ? skipTypeArguments(reader, i, close) : -1;
		if (typeArgumentsEnd > i) {
			// `Map<K, V>`: its comma does not end the parameter. An unclosed `<` skips nothing.
			i = typeArgumentsEnd - 1;
		} else if (tokenKind === COMMA || i === close) {
			const name = i - 1;
			if (name >= first && kindAt(reader, name) === IDENT) {
				const declarator = tree.add(Syntax.Declarator, name, body);
				tree.last[declarator] = name;
				tree.a[declarator] = name;
				tree.b[declarator] = isWord(reader, first, "final") ? first + 1 : first;
			}
			first = i + 1;
		}
	}
}

// ---------------------------------------------------------------- statements

/** Reads `{ … }`; returns the token after it. `to` bounds a block whose `}` is missing. */
function readBlock(
	reader: Reader,
	open: number,
	to: number,
	parent: number,
): number {
	const { tree, pairs } = reader;
	const block = tree.add(Syntax.Block, open, parent);
	const close = pairs[open] > open && pairs[open] < to ? pairs[open] : -1;
	const stop = close >= 0 ? close : to;
	let i = open + 1;
	if (!enter(reader)) {
		i = readError(reader, i, stop, block);
	}
	while (i < stop) {
		i = readStatement(reader, i, stop, block);
	}
	leave(reader);
	if (close < 0) {
		tree.flags[block] |= Flag.Unclosed;
		tree.last[block] = stop - 1;
		return stop;
	}
	tree.last[block] = close;
	return close + 1;
}

/** Reads one statement starting at a token; returns the token after it, always past `i`. */
function readStatement(
	reader: Reader,
	i: number,
	stop: number,
	parent: number,
): number {
	const { tree } = reader;
	reader.stopAt = -1;
	const tokenKind = kindAt(reader, i);
	if (tokenKind === LBRACE) {
		return readBlock(reader, i, stop, parent);
	}
	if (tokenKind === SEMI) {
		const empty = tree.add(Syntax.Empty, i, parent);
		tree.last[empty] = i;
		return i + 1;
	}
	if (tokenKind === RBRACE || tokenKind === RPAREN || tokenKind === RBRACKET) {
		return readError(reader, i, i + 1, parent);
	}

	const word = tokenKind === IDENT ? lowerWord(reader, i) : "";
	switch (word) {
		case "if":
			return readIf(reader, i, stop, parent);
		case "for":
			return readFor(reader, i, stop, parent);
		case "while":
			return readWhile(reader, i, stop, parent);
		case "do":
			return readDo(reader, i, stop, parent);
		case "try":
			return readTry(reader, i, stop, parent);
		case "switch":
			if (isWord(reader, i + 1, "on")) {
				return readSwitch(reader, i, stop, parent);
			}
			break;
		case "return":
			return readSimple(reader, Syntax.Return, i, i + 1, stop, parent);
		case "throw":
			return readSimple(reader, Syntax.Throw, i, i + 1, stop, parent);
		case "break":
			return readSimple(reader, Syntax.Break, i, i + 1, stop, parent);
		case "continue":
			return readSimple(reader, Syntax.Continue, i, i + 1, stop, parent);
		case "else":
		case "catch":
		case "finally":
		case "when":
			// Left over from a statement whose start was lost.
			return readError(reader, i, i + 1, parent);
	}
	if (DML.has(word) && isDmlOperand(reader, i + 1)) {
		return readSimple(reader, Syntax.Dml, i, i + 1, stop, parent);
	}
	if (isLocalDeclaration(reader, i, stop)) {
		return readLocalDeclaration(reader, i, stop, parent, false);
	}

	const statement = tree.add(Syntax.Expression, i, parent);
	let next = readExpression(reader, i, stop, statement, false);
	if (
		kindAt(reader, next) === LBRACE &&
		next < stop &&
		kindAt(reader, next - 1) === RPAREN
	) {
		tree.kind[statement] = Syntax.RunAs;
		next = readBlock(reader, next, stop, statement);
		tree.last[statement] = next - 1;
		return next;
	}
	return endStatement(reader, statement, next, stop);
}

/** `return x;`, `insert x;`, `break;`: a keyword, an optional expression and `;`. */
function readSimple(
	reader: Reader,
	kind: number,
	i: number,
	expressionStart: number,
	stop: number,
	parent: number,
): number {
	const statement = reader.tree.add(kind, i, parent);
	const next = readExpression(reader, expressionStart, stop, statement, false);
	return endStatement(reader, statement, next, stop);
}

/** Takes the `;` at `next` into the statement, or flags it missing. */
function endStatement(
	reader: Reader,
	statement: number,
	end: number,
	stop: number,
): number {
	let next = end;
	const { tree } = reader;
	if (next < stop && kindAt(reader, next) === SEMI) {
		tree.last[statement] = next;
		return next + 1;
	}
	tree.flags[statement] |= Flag.Missing;
	// Every statement reader takes a first token today, but the loops that
	// call this one advance only by what it returns: a statement that took
	// nothing would repeat forever, so it takes its first token as an error.
	if (next === tree.first[statement]) {
		tree.kind[statement] = Syntax.Error;
		next++;
	}
	tree.last[statement] = next - 1;
	return next;
}

/**
 * `if (…) … else if (…) … else …`. Each `else if` is a child of the `if`
 * before it, but the chain is read in a loop, so that no length of chain
 * exhausts the stack or counts as nesting.
 */
function readIf(
	reader: Reader,
	i: number,
	stop: number,
	parent: number,
): number {
	const { tree } = reader;
	const first = tree.add(Syntax.If, i, parent);
	let statement = first;
	let next: number;
	for (;;) {
		next = readHeader(reader, tree.first[statement] + 1, stop, statement);
		next = readSubstatement(reader, next, stop, statement);
		if (next >= stop || !isWord(reader, next, "else")) {
			break;
		}
		if (next + 1 < stop && isWord(reader, next + 1, "if")) {
			statement = tree.add(Syntax.If, next + 1, statement);
			continue;
		}
		next = readSubstatement(reader, next + 1, stop, statement);
		break;
	}

	// The whole chain ends where its last statement does.
	for (let node = statement; ; node = tree.parent[node]) {
		tree.last[node] = next - 1;
		if (node === first) {
			break;
		}
	}
	return next;
}

function readWhile(
	reader: Reader,
	i: number,
	stop: number,
	parent: number,
): number {
	const { tree } = reader;
	const statement = tree.add(Syntax.While, i, parent);
	let next = readHeader(reader, i + 1, stop, statement);
	next = readSubstatement(reader, next, stop, statement);
	tree.last[statement] = next - 1;
	return next;
}

function readDo(
	reader: Reader,
	i: number,
	stop: number,
	parent: number,
): number {
	const { tree } = reader;
	const statement = tree.add(Syntax.Do, i, parent);
	let next = readSubstatement(reader, i + 1, stop, statement);
	if (next < stop && isWord(reader, next, "while")) {
		next = readHeader(reader, next + 1, stop, statement);
		return endStatement(reader, statement, next, stop);
	}
	tree.flags[statement] |= Flag.Missing;
	tree.last[statement] = next - 1;
	return next;
}

/**
 * `for (init; condition; update)` or `for (T x : xs)`, then its statement.
 * A header with a top-level `:` is the second form.
 */
function readFor(
	reader: Reader,
	i: number,
	stop: number,
	parent: number,
): number {
	const { tree, pairs } = reader;
	const statement = tree.add(Syntax.For, i, parent);
	const open = i + 1;
	if (kindAt(reader, open) !== LPAREN || open >= stop) {
		tree.flags[statement] |= Flag.Missing;
		return finish(
			reader,
			statement,
			readSubstatement(reader, open, stop, statement),
		);
	}
	const close = pairs[open] > open && pairs[open] < stop ? pairs[open] : -1;
	const headerStop = close >= 0 ? close : groupEnd(reader, open + 1, stop);

	let next: number;
	const colon = topLevelToken(reader, open + 1, headerStop, COLON);
	if (colon >= 0) {
		tree.kind[statement] = Syntax.ForEach;
		const name = colon - 1;
		if (kindAt(reader, name) === IDENT && name > open + 1) {
			const declarator = tree.add(Syntax.Declarator, open + 1, statement);
			tree.a[declarator] = name;
			tree.b[declarator] = isWord(reader, open + 1, "final")
				? open + 2
				: open + 1;
			tree.last[declarator] = name;
			next = colon + 1;
		} else {
			next = readError(reader, open + 1, colon + 1, statement);
		}
		next = readExpression(reader, next, headerStop, statement, false);
	} else {
		next = open + 1;
		if (isLocalDeclaration(reader, next, headerStop)) {
			next = readLocalDeclaration(reader, next, headerStop, statement, true);
		} else {
			next = readExpression(reader, next, headerStop, statement, false);
		}
		while (next < headerStop && kindAt(reader, next) === SEMI) {
			next = readExpression(reader, next + 1, headerStop, statement, false);
		}
	}
	if (next < headerStop) {
		next = readError(reader, next, headerStop, statement);
	}
	if (close >= 0) {
		next = close + 1;
	} else {
		tree.flags[statement] |= Flag.Unclosed;
	}
	return finish(
		reader,
		statement,
		readSubstatement(reader, next, stop, statement),
	);
}

/** `try { } catch (T e) { } finally { }`. */
function readTry(
	reader: Reader,
	i: number,
	stop: number,
	parent: number,
): number {
	const { tree } = reader;
	const statement = tree.add(Syntax.Try, i, parent);
	let next = readSubstatement(reader, i + 1, stop, statement);
	while (next < stop && isWord(reader, next, "catch")) {
		const clause = tree.add(Syntax.Catch, next, statement);
		next = readCatchHeader(reader, next + 1, stop, clause);
		next = readSubstatement(reader, next, stop, clause);
		tree.last[clause] = next - 1;
	}
	if (next < stop && isWord(reader, next, "finally")) {
		const clause = tree.add(Syntax.Finally, next, statement);
		next = readSubstatement(reader, next + 1, stop, clause);
		tree.last[clause] = next - 1;
	}
	return finish(reader, statement, next);
}

/** `(Type name)` of a catch: a declarator, or an error node for anything else. */
function readCatchHeader(
	reader: Reader,
	open: number,
	stop: number,
	clause: number,
): number {
	const { tree, pairs } = reader;
	if (kindAt(reader, open) !== LPAREN || open >= stop) {
		tree.flags[clause] |= Flag.Missing;
		return open;
	}
	const close = pairs[open] > open && pairs[open] < stop ? pairs[open] : -1;
	const headerStop = close >= 0 ? close : groupEnd(reader, open + 1, stop);
	const name = headerStop - 1;
	if (name > open + 1 && kindAt(reader, name) === IDENT) {
		const declarator = tree.add(Syntax.Declarator, open + 1, clause);
		tree.a[declarator] = name;
		tree.b[declarator] = open + 1;
		tree.last[declarator] = name;
	} else if (headerStop > open + 1) {
		readError(reader, open + 1, headerStop, clause);
	}
	if (close < 0) {
		tree.flags[clause] |= Flag.Unclosed;
		return headerStop;
	}
	return close + 1;
}

/** `switch on x { when a, b { } when T t { } when else { } }`. */
function readSwitch(
	reader: Reader,
	i: number,
	stop: number,
	parent: number,
): number {
	const { tree, pairs } = reader;
	const statement = tree.add(Syntax.Switch, i, parent);
	let next = readExpression(reader, i + 2, stop, statement, false);
	if (next >= stop || kindAt(reader, next) !== LBRACE) {
		tree.flags[statement] |= Flag.Missing;
		return endStatement(reader, statement, next, stop);
	}
	const open = next;
	const close = pairs[open] > open && pairs[open] < stop ? pairs[open] : -1;
	const bodyStop = close >= 0 ? close : stop;
	next = open + 1;
	while (next < bodyStop) {
		if (!isWord(reader, next, "when")) {
			next = readStatementError(reader, next, bodyStop, statement);
			continue;
		}
		const clause = tree.add(Syntax.When, next, statement);
		let label = next + 1;
		const name = typeEnd(reader, label, bodyStop);
		if (
			name > label &&
			kindAt(reader, name) === IDENT &&
			kindAt(reader, name + 1) === LBRACE
		) {
			// `when Account a {`, `when Schema.Topic t {`
			const declarator = tree.add(Syntax.Declarator, label, clause);
			tree.a[declarator] = name;
			tree.b[declarator] = label;
			tree.last[declarator] = name;
			label = name + 1;
		} else {
			label = readExpression(reader, label, bodyStop, clause, false);
		}
		next = readSubstatement(reader, label, bodyStop, clause);
		tree.last[clause] = next - 1;
	}
	if (close < 0) {
		tree.flags[statement] |= Flag.Unclosed;
		return finish(reader, statement, bodyStop);
	}
	return finish(reader, statement, close + 1);
}

/** In a switch body, anything but `when` up to the next `when` is an error. */
function readStatementError(
	reader: Reader,
	i: number,
	stop: number,
	parent: number,
): number {
	let end = i + 1;
	while (end < stop && !isWord(reader, end, "when")) {
		const close = reader.pairs[end];
		end = close > end && close < stop ? close + 1 : end + 1;
	}
	return readError(reader, i, end, parent);
}

/** The statement of an `if`, loop or clause; flags the parent when it is missing. */
function readSubstatement(
	reader: Reader,
	i: number,
	stop: number,
	parent: number,
): number {
	const tokenKind = kindAt(reader, i);
	if (i >= stop || tokenKind === RBRACE) {
		reader.tree.flags[parent] |= Flag.Missing;
		return i;
	}
	// A block counts its own depth; a statement without braces
	// (`if (a) for (;;) do …`) nests too.
	if (tokenKind === LBRACE) {
		return readBlock(reader, i, stop, parent);
	}
	if (!enter(reader)) {
		leave(reader);
		return readError(reader, i, stop, parent);
	}
	const next = readStatement(reader, i, stop, parent);
	leave(reader);
	return next;
}

/** `(condition)` of `if`/`while`/`do`; returns the token after it. */
function readHeader(
	reader: Reader,
	open: number,
	stop: number,
	parent: number,
): number {
	if (open >= stop || kindAt(reader, open) !== LPAREN) {
		reader.tree.flags[parent] |= Flag.Missing;
		return open;
	}
	return readGroup(reader, open, stop, parent);
}

function finish(reader: Reader, node: number, next: number): number {
	reader.tree.last[node] = next - 1;
	return next;
}

// ---------------------------------------------------------------- declarations

/**
 * Whether a statement starting at a token declares locals: an optional
 * `final`, a type, a name, then `=`, `;`, `,`, `:` or nothing more.
 */
function isLocalDeclaration(reader: Reader, i: number, stop: number): boolean {
	let typeStart = i;
	if (isWord(reader, typeStart, "final")) {
		typeStart++;
	}
	if (
		kindAt(reader, typeStart) !== IDENT ||
		NOT_A_TYPE.has(lowerWord(reader, typeStart))
	) {
		return false;
	}
	const name = typeEnd(reader, typeStart, stop);
	if (name < 0 || name >= stop || kindAt(reader, name) !== IDENT) {
		return false;
	}
	if (name + 1 >= stop) {
		return true;
	}
	const after = kindAt(reader, name + 1);
	return (
		after === EQ ||
		after === SEMI ||
		after === COMMA ||
		after === COLON ||
		after === RBRACE
	);
}

/** `T a = x, b;`; in a `for` header the `;` is left to the header. */
function readLocalDeclaration(
	reader: Reader,
	i: number,
	stop: number,
	parent: number,
	isInHeader: boolean,
): number {
	const { tree } = reader;
	const statement = tree.add(Syntax.LocalDeclaration, i, parent);
	const typeStart = isWord(reader, i, "final") ? i + 1 : i;
	let name = typeEnd(reader, typeStart, stop);
	tree.a[statement] = typeStart;
	tree.b[statement] = name - 1;

	let next = name;
	while (name < stop && kindAt(reader, name) === IDENT) {
		const declarator = tree.add(Syntax.Declarator, name, statement);
		tree.a[declarator] = name;
		tree.b[declarator] = typeStart;
		next = name + 1;
		if (next < stop && kindAt(reader, next) === EQ) {
			next = readExpression(reader, next + 1, stop, declarator, true);
		}
		tree.last[declarator] = next - 1;
		if (next >= stop || kindAt(reader, next) !== COMMA) {
			break;
		}
		name = next + 1;
		next = name;
	}
	if (next < stop && kindAt(reader, next) === COMMA) {
		// `T a, ` with no name after the comma.
		tree.flags[statement] |= Flag.Missing;
		next++;
	}
	if (isInHeader) {
		tree.last[statement] = next - 1;
		return next;
	}
	return endStatement(reader, statement, next, stop);
}

/**
 * The token after a type starting at `i` (`a.B<C, D<E>>[]`), or -1 when the
 * tokens there do not form one.
 */
function typeEnd(reader: Reader, i: number, stop: number): number {
	if (kindAt(reader, i) !== IDENT) {
		return -1;
	}
	let next = i + 1;
	while (
		next + 1 < stop &&
		kindAt(reader, next) === DOT &&
		kindAt(reader, next + 1) === IDENT
	) {
		next += 2;
	}
	if (next < stop && kindAt(reader, next) === LT) {
		next = skipTypeArguments(reader, next, stop);
		if (next < 0) {
			return -1;
		}
	}
	while (
		next + 1 < stop &&
		kindAt(reader, next) === LBRACKET &&
		kindAt(reader, next + 1) === RBRACKET
	) {
		next += 2;
	}
	return next;
}

/** The token after `<…>` starting at `open`, or -1 when it is not type arguments. */
function skipTypeArguments(reader: Reader, open: number, stop: number): number {
	let depth = 0;
	for (let i = open; i < stop; i++) {
		const tokenKind = kindAt(reader, i);
		if (tokenKind === LT) {
			depth++;
		} else if (tokenKind === GT) {
			depth--;
			if (depth === 0) {
				return i + 1;
			}
		} else if (
			tokenKind !== IDENT &&
			tokenKind !== DOT &&
			tokenKind !== COMMA &&
			tokenKind !== LBRACKET &&
			tokenKind !== RBRACKET
		) {
			return -1;
		}
	}
	return -1;
}

// ---------------------------------------------------------------- expressions

/**
 * Reads tokens of an expression up to `stop`, a top-level `;`, `{` or `}`,
 * an unmatched closer, or, in a list, a top-level `,`. Operands get nodes for
 * their calls, `new`, members and queries; operators are passed over.
 * Returns the token where it stopped.
 */
function readExpression(
	reader: Reader,
	from: number,
	stop: number,
	parent: number,
	isList: boolean,
): number {
	let i = from;
	while (i < stop) {
		if (i === reader.stopAt) {
			return i;
		}
		const tokenKind = kindAt(reader, i);
		if (
			tokenKind === SEMI ||
			tokenKind === LBRACE ||
			tokenKind === RBRACE ||
			tokenKind === RPAREN ||
			tokenKind === RBRACKET ||
			(isList && tokenKind === COMMA)
		) {
			return i;
		}
		if (
			tokenKind === IDENT ||
			tokenKind === LPAREN ||
			tokenKind === LBRACKET ||
			tokenKind === STRING ||
			tokenKind === NUMBER
		) {
			i = readOperand(reader, i, stop, parent);
		} else {
			i++;
		}
	}
	return i;
}

/**
 * One operand and its postfix chain: `a.b(c)[d].e`. Each call and each
 * member access that is not called gets a node that records where its
 * receiver starts.
 */
function readOperand(
	reader: Reader,
	i: number,
	stop: number,
	parent: number,
): number {
	const { tree } = reader;
	const receiverStart = i;
	let next = readPrimary(reader, i, stop, parent);

	while (next < stop) {
		const tokenKind = kindAt(reader, next);
		const isSafeDot =
			tokenKind === QUESTION && kindAt(reader, next + 1) === DOT;
		if (tokenKind === DOT || isSafeDot) {
			const dot = isSafeDot ? next + 1 : next;
			const name = dot + 1;
			if (name < stop && kindAt(reader, name) === IDENT) {
				if (name + 1 < stop && kindAt(reader, name + 1) === LPAREN) {
					next = readCall(reader, name, receiverStart, stop, parent);
					continue;
				}
				const member = tree.add(Syntax.Member, next, parent);
				tree.a[member] = receiverStart;
				tree.b[member] = dot;
				tree.last[member] = name;
				next = name + 1;
				continue;
			}
			// `obj.` with nothing after it yet.
			const member = tree.add(Syntax.Member, next, parent);
			tree.a[member] = receiverStart;
			tree.b[member] = dot;
			tree.last[member] = dot;
			tree.flags[member] |= Flag.Missing;
			return dot + 1;
		}
		if (tokenKind === LBRACKET && !isQueryStart(reader, next)) {
			next = readGroup(reader, next, stop, parent);
			continue;
		}
		return next;
	}
	return next;
}

function readPrimary(
	reader: Reader,
	i: number,
	stop: number,
	parent: number,
): number {
	const tokenKind = kindAt(reader, i);
	if (tokenKind === LPAREN) {
		return readGroup(reader, i, stop, parent);
	}
	if (tokenKind === LBRACKET) {
		return readBracketed(reader, i, stop, parent);
	}
	if (tokenKind !== IDENT) {
		return i + 1;
	}
	if (isWord(reader, i, "new")) {
		return readNew(reader, i, stop, parent);
	}
	const next = kindAt(reader, i + 1);
	if (
		next === LPAREN &&
		i + 1 < stop &&
		!NOT_CALLED.has(lowerWord(reader, i))
	) {
		return readCall(reader, i, -1, stop, parent);
	}
	if (next === LT) {
		// `List<String>.class`; otherwise `<` is a comparison.
		const end = typeEnd(reader, i, stop);
		if (
			end > i + 1 &&
			kindAt(reader, end) === DOT &&
			isWord(reader, end + 1, "class")
		) {
			return end;
		}
	}
	return i + 1;
}

/** `[SELECT …]`, `[FIND …]`, or a bracketed expression. */
function readBracketed(
	reader: Reader,
	open: number,
	stop: number,
	parent: number,
): number {
	if (isWord(reader, open + 1, "select")) {
		return readQuery(reader, open, stop, parent, 0);
	}
	if (isWord(reader, open + 1, "find")) {
		return readSearch(reader, open, stop, parent);
	}
	return readGroup(reader, open, stop, parent);
}

function readCall(
	reader: Reader,
	name: number,
	receiverStart: number,
	stop: number,
	parent: number,
): number {
	const { tree } = reader;
	const call = tree.add(Syntax.Call, name, parent);
	tree.a[call] = name + 1;
	tree.b[call] = receiverStart === name ? -1 : receiverStart;
	return readArguments(reader, call, name + 1, stop);
}

/** `new T(…)`, `new T[n]`, `new T[]{…}`, `new T<…>{…}`. */
function readNew(
	reader: Reader,
	i: number,
	stop: number,
	parent: number,
): number {
	const { tree } = reader;
	const node = tree.add(Syntax.New, i, parent);
	let next = typeEndInNew(reader, i + 1, stop);
	if (next < 0) {
		tree.flags[node] |= Flag.Missing;
		tree.last[node] = i;
		return i + 1;
	}
	tree.b[node] = next - 1;
	if (next < stop && kindAt(reader, next) === LBRACKET) {
		// Array size or `[]`, then an optional initializer.
		next = readGroup(reader, next, stop, node);
	}
	const open = kindAt(reader, next);
	if (next < stop && (open === LPAREN || open === LBRACE)) {
		tree.a[node] = next;
		// `new T(Name = value)` names fields; an unclosed list keeps such an
		// argument rather than reading it as the next statement.
		return readArguments(reader, node, next, stop, open === LPAREN);
	}
	if (tree.b[node] === next - 1) {
		// `new Foo` with nothing after the type yet.
		tree.flags[node] |= Flag.Missing;
	}
	tree.last[node] = next - 1;
	return next;
}

/** Like `typeEnd`, without the `[]` suffix, which `new` reads as a size. */
function typeEndInNew(reader: Reader, i: number, stop: number): number {
	if (i >= stop || kindAt(reader, i) !== IDENT) {
		return -1;
	}
	let next = i + 1;
	while (
		next + 1 < stop &&
		kindAt(reader, next) === DOT &&
		kindAt(reader, next + 1) === IDENT
	) {
		next += 2;
	}
	if (next < stop && kindAt(reader, next) === LT) {
		const end = skipTypeArguments(reader, next, stop);
		if (end >= 0) {
			return end;
		}
		// `new Map<String, ` while typing: the type runs as far as type tokens go.
		while (next < stop && isTypeToken(kindAt(reader, next))) {
			next++;
		}
	}
	return next;
}

function isTypeToken(tokenKind: number): boolean {
	return (
		tokenKind === IDENT ||
		tokenKind === DOT ||
		tokenKind === COMMA ||
		tokenKind === LT ||
		tokenKind === GT ||
		tokenKind === LBRACKET ||
		tokenKind === RBRACKET
	);
}

/**
 * Where the next statement starts when the argument at `from` is one after an
 * unclosed argument list, as while `call(` is typed above `x.y = z;`, or -1
 * when it is an argument. Up to `stop` the argument holds an assignment
 * outside brackets of its own and reaches `;` or the enclosing block's `}`
 * before a `,` or `)`. An argument of a closed list ends at `,` or `)`, so a
 * caller asks only for an unclosed one.
 *
 * The scan stops at `{`: a block re-parsed alone must not change what was
 * decided before it, so nothing here may depend on a block's contents. An
 * argument with braces (`new List<Id>{ a }`) is therefore taken as one.
 */
export function nextStatementStart(
	tokens: ReadonlyTokens,
	from: number,
	stop: number,
): number {
	const end = Math.min(stop, from + MAX_ARGUMENT_SCAN);
	let brackets = 0;
	let assigns = false;
	for (let i = from; i < end; i++) {
		const tokenKind = tokens.kind[i];
		if (tokenKind === LBRACE) {
			return -1;
		}
		if (tokenKind === RBRACE) {
			return assigns ? from : -1;
		}
		if (tokenKind === LPAREN || tokenKind === LBRACKET) {
			brackets++;
			continue;
		}
		if (tokenKind === RPAREN || tokenKind === RBRACKET) {
			if (brackets === 0) {
				return -1;
			}
			brackets--;
			continue;
		}
		if (brackets > 0) {
			continue;
		}
		if (tokenKind === COMMA) {
			return -1;
		}
		if (tokenKind === SEMI) {
			return assigns ? from : -1;
		}
		if (tokenKind === EQ) {
			assigns = true;
		}
	}
	// Reaching the bound is not reaching the group's end: a long argument is
	// taken as one, since nothing here may scan without limit.
	if (end < stop) {
		return -1;
	}
	const isAtBlockEnd = stop >= tokens.count || tokens.kind[stop] === RBRACE;
	return isAtBlockEnd && assigns ? from : -1;
}

/**
 * The arguments (or initializer elements) of `node` in the group opening at
 * `open`, split at top-level commas. An empty argument, as after a trailing
 * comma, is an empty node flagged `Missing`. Returns the token after the group.
 */
function readArguments(
	reader: Reader,
	node: number,
	open: number,
	stop: number,
	fieldAssignments = false,
): number {
	const { tree, pairs } = reader;
	const close = pairs[open] > open && pairs[open] < stop ? pairs[open] : -1;
	const innerStop = close >= 0 ? close : stop;
	let next = open + 1;
	if (!enter(reader)) {
		next = readError(reader, next, innerStop, node);
	} else if (next !== close) {
		for (;;) {
			if (close < 0) {
				// `new T(` above `x.y = z;`: the statement is not an argument.
				const isFieldAssignment =
					fieldAssignments &&
					kindAt(reader, next) === IDENT &&
					kindAt(reader, next + 1) === EQ;
				if (
					!isFieldAssignment &&
					nextStatementStart(reader.tokens, next, innerStop) === next
				) {
					// The expression around this list ends here too: the token
					// starts a statement, not an operand.
					reader.stopAt = next;
					break;
				}
			}
			const argument = tree.add(Syntax.Argument, next, node);
			const end = readExpression(reader, next, innerStop, argument, true);
			tree.last[argument] = end - 1;
			if (end === next) {
				tree.flags[argument] |= Flag.Missing;
			}
			if (end < innerStop && kindAt(reader, end) === COMMA) {
				tree.b[argument] = end;
				next = end + 1;
				continue;
			}
			next = end;
			break;
		}
	}
	leave(reader);
	return closeGroup(reader, node, next, close);
}

/** A bracketed group without a node of its own: `(x)`, `a[i]`, `[n]`. */
function readGroup(
	reader: Reader,
	open: number,
	stop: number,
	parent: number,
): number {
	const { pairs } = reader;
	const close = pairs[open] > open && pairs[open] < stop ? pairs[open] : -1;
	const innerStop = close >= 0 ? close : stop;
	let next = open + 1;
	if (!enter(reader)) {
		next = readError(reader, next, innerStop, parent);
	} else {
		next = readExpression(reader, next, innerStop, parent, false);
	}
	leave(reader);
	if (close < 0) {
		// The group ends where its expression stopped; the caller continues there.
		return next;
	}
	if (next < close) {
		readError(reader, next, close, parent);
	}
	return close + 1;
}

/**
 * Ends a node's group: at its closer when there is one, after wrapping any
 * tokens left before it in an error node; otherwise where reading stopped,
 * flagged `Unclosed`.
 */
function closeGroup(
	reader: Reader,
	node: number,
	next: number,
	close: number,
): number {
	const { tree } = reader;
	if (close < 0) {
		tree.flags[node] |= Flag.Unclosed;
		tree.last[node] = next - 1;
		return next;
	}
	if (next < close) {
		readError(reader, next, close, node);
	}
	tree.last[node] = close;
	return close + 1;
}

/**
 * Where an unclosed group's content ends: before a `;`, `{` or `}` at its
 * level. A `{` after `>` or `]` opens `new T<…>{…}` or `new T[]{…}` values
 * (the resolver's `isInitializer` rule), which belong to the group.
 */
function groupEnd(
	group: { readonly tokens: ReadonlyTokens; readonly pairs: Int32Array },
	from: number,
	stop: number,
): number {
	const { tokens, pairs } = group;
	for (let i = from; i < stop; i++) {
		const tokenKind = tokens.kind[i];
		const previousKind = tokens.kind[i - 1];
		const isInitializer =
			tokenKind === LBRACE &&
			(previousKind === GT || previousKind === RBRACKET);
		if (
			!isInitializer &&
			(tokenKind === SEMI || tokenKind === LBRACE || tokenKind === RBRACE)
		) {
			return i;
		}
		const close = pairs[i];
		if (
			close > i &&
			close < stop &&
			(tokenKind === LPAREN || tokenKind === LBRACKET || isInitializer)
		) {
			i = close;
		}
	}
	return stop;
}

/**
 * Where an unclosed inline query's content ends: where `groupEnd` ends a
 * group, or earlier, before a token where Apex resumes. That is a statement's
 * keyword, or the start of the next member's declaration
 * (`startsDeclaration`). A query has no closing bracket while it is typed,
 * and what follows it is the method's next statement or the type's next
 * member, which no query holds.
 *
 * The Rust parser ends an unclosed query by the same rule (`resumes_apex`),
 * so core and the Rust document store read one extent. A word right after a
 * bind's `:` is the bind's operand (`:new Set<Id>{…}`, `:this.ids`).
 */
export function queryEnd(
	group: { readonly tokens: ReadonlyTokens; readonly pairs: Int32Array },
	from: number,
	stop: number,
): number {
	const { tokens, pairs } = group;
	for (let i = from; i < stop; i++) {
		const tokenKind = tokens.kind[i];
		const previousKind = tokens.kind[i - 1];
		const isInitializer =
			tokenKind === LBRACE &&
			(previousKind === GT || previousKind === RBRACKET);
		if (
			!isInitializer &&
			(tokenKind === SEMI || tokenKind === LBRACE || tokenKind === RBRACE)
		) {
			return i;
		}
		if (previousKind !== COLON && resumesApex(tokens, i)) {
			return i;
		}
		const close = pairs[i];
		if (close > i && close < stop && isInitializer) {
			// A bind's `new T<…>{` whose `}` is still to be typed pairs with
			// a later block's: Apex resumes inside, and the query ends there.
			const resume = resumeInInitializer(tokens, i + 1, close);
			if (resume >= 0) {
				return resume;
			}
			i = close;
		} else if (
			close > i &&
			close < stop &&
			(tokenKind === LPAREN || tokenKind === LBRACKET)
		) {
			i = close;
		}
	}
	return stop;
}

/** Statement keywords that are also expressions, so an initializer's values may hold them. */
const EXPRESSION_KEYWORDS = new Set(["new", "this", "super", "instanceof"]);

/**
 * The first token between an initializer's braces where Apex resumes, or -1:
 * a `;`, a statement keyword no expression holds, or a member declaration.
 * The Rust parser reads the values as expressions and stops there.
 */
function resumeInInitializer(
	tokens: ReadonlyTokens,
	from: number,
	to: number,
): number {
	for (let i = from; i < to; i++) {
		if (tokens.kind[i] === SEMI) {
			return i;
		}
		if (
			tokens.kind[i - 1] !== COLON &&
			!EXPRESSION_KEYWORDS.has(lowerWordOf(tokens, i)) &&
			resumesApex(tokens, i)
		) {
			return i;
		}
	}
	return -1;
}

/** Whether Apex resumes at a token of an unclosed query (see `queryEnd`). */
function resumesApex(tokens: ReadonlyTokens, i: number): boolean {
	if (tokens.kind[i] === AT) {
		return startsDeclaration(tokens, i);
	}
	if (tokens.kind[i] !== IDENT) {
		return false;
	}
	const word = lowerWordOf(tokens, i);
	if (word === "for") {
		return tokenKindOf(tokens, i + 1) === LPAREN;
	}
	return RESUMES_APEX.has(word) || startsDeclaration(tokens, i);
}

/**
 * Whether a member declaration starts at a token: annotations and modifiers,
 * at least one of which cannot appear inside a body, then a type keyword and
 * a name, a constructor, or a type and a member name. The Rust parser's
 * `starts_declaration`, over core's tokens.
 */
function startsDeclaration(tokens: ReadonlyTokens, from: number): boolean {
	let i = from;
	let isMemberOnly = false;
	for (;;) {
		if (tokenKindOf(tokens, i) === AT && tokenKindOf(tokens, i + 1) === IDENT) {
			i += 2;
			while (
				tokenKindOf(tokens, i) === DOT &&
				tokenKindOf(tokens, i + 1) === IDENT
			) {
				i += 2;
			}
			if (tokenKindOf(tokens, i) === LPAREN) {
				const limit = i + MAX_ANNOTATION_SCAN;
				let depth = 0;
				for (;;) {
					const tokenKind = tokenKindOf(tokens, i);
					if (tokenKind === LPAREN) {
						depth++;
					} else if (tokenKind === RPAREN) {
						depth--;
						if (depth === 0) {
							i++;
							break;
						}
					} else if (
						tokenKind === 0 ||
						tokenKind === LBRACE ||
						tokenKind === RBRACE ||
						tokenKind === SEMI
					) {
						return false;
					}
					i++;
					if (i >= limit) {
						return false;
					}
				}
			}
			isMemberOnly = true;
			continue;
		}
		const word = lowerWordOf(tokens, i);
		if (
			(word === "with" || word === "without" || word === "inherited") &&
			lowerWordOf(tokens, i + 1) === "sharing"
		) {
			i += 2;
			isMemberOnly = true;
			continue;
		}
		if (MEMBER_MODIFIERS.has(word)) {
			isMemberOnly ||=
				word !== "final" && word !== "static" && word !== "transient";
			i++;
			continue;
		}
		break;
	}
	if (!isMemberOnly) {
		return false;
	}

	const word = lowerWordOf(tokens, i);
	if (word === "class" || word === "interface" || word === "enum") {
		return tokenKindOf(tokens, i + 1) === IDENT;
	}
	if (
		tokenKindOf(tokens, i) === IDENT &&
		tokenKindOf(tokens, i + 1) === LPAREN
	) {
		return true;
	}
	const end = scanType(tokens, i);
	if (end < 0 || tokenKindOf(tokens, end) !== IDENT) {
		return false;
	}
	const after = tokenKindOf(tokens, end + 1);
	return (
		after === LPAREN ||
		after === LBRACE ||
		after === EQ ||
		after === SEMI ||
		after === COMMA
	);
}

/** The token after a type that starts at `from` (`a.B<C, D[]>[]`), or -1. The Rust parser's `scan_type`. */
function scanType(tokens: ReadonlyTokens, from: number): number {
	if (tokenKindOf(tokens, from) !== IDENT) {
		return -1;
	}
	const limit = from + MAX_TYPE_SCAN;
	let i = from + 1;
	while (
		tokenKindOf(tokens, i) === DOT &&
		tokenKindOf(tokens, i + 1) === IDENT
	) {
		i += 2;
	}
	if (tokenKindOf(tokens, i) === LT) {
		let depth = 0;
		for (;;) {
			if (i >= limit) {
				return -1;
			}
			const tokenKind = tokenKindOf(tokens, i);
			if (tokenKind === LT) {
				// A type argument list is never empty (so `a <> .5` is not a type).
				if (tokenKindOf(tokens, i + 1) !== IDENT) {
					return -1;
				}
				depth++;
			} else if (tokenKind === GT) {
				depth--;
				if (depth === 0) {
					i++;
					break;
				}
			} else if (
				tokenKind !== IDENT &&
				tokenKind !== DOT &&
				tokenKind !== COMMA &&
				tokenKind !== LBRACKET &&
				tokenKind !== RBRACKET
			) {
				return -1;
			}
			i++;
		}
	}
	while (
		tokenKindOf(tokens, i) === LBRACKET &&
		tokenKindOf(tokens, i + 1) === RBRACKET
	) {
		i += 2;
	}
	return i;
}

/** A token's kind, or 0 outside the tokens. */
function tokenKindOf(tokens: ReadonlyTokens, i: number): number {
	return i >= 0 && i < tokens.count ? tokens.kind[i] : 0;
}

/** A word's text in lower case, or "" for any other token or a word too long to be a keyword. */
function lowerWordOf(tokens: ReadonlyTokens, i: number): string {
	if (
		tokenKindOf(tokens, i) !== IDENT ||
		tokens.end[i] - tokens.start[i] > 14
	) {
		return "";
	}
	return tokens.text.slice(tokens.start[i], tokens.end[i]).toLowerCase();
}

/** The first token of a kind at bracket depth 0 between two tokens, or -1. */
function topLevelToken(
	reader: Reader,
	from: number,
	to: number,
	wanted: number,
): number {
	for (let i = from; i < to; i++) {
		const tokenKind = kindAt(reader, i);
		if (tokenKind === wanted) {
			return i;
		}
		const close = reader.pairs[i];
		if (close > i && close < to) {
			i = close;
		}
	}
	return -1;
}

function readError(
	reader: Reader,
	from: number,
	to: number,
	parent: number,
): number {
	if (to <= from) {
		return from;
	}
	const node = reader.tree.add(Syntax.Error, from, parent);
	reader.tree.last[node] = to - 1;
	return to;
}

// ---------------------------------------------------------------- SOQL

/** Words that start a clause at a query's top level, with the word that must follow. */
function clauseAt(
	reader: Reader,
	i: number,
): { clause: number; length: number } | undefined {
	if (kindAt(reader, i) !== IDENT) {
		return undefined;
	}
	switch (lowerWord(reader, i)) {
		case "select":
			return { clause: Clause.Select, length: 1 };
		case "from":
			return { clause: Clause.From, length: 1 };
		case "where":
			return { clause: Clause.Where, length: 1 };
		case "with":
			return { clause: Clause.With, length: 1 };
		case "having":
			return { clause: Clause.Having, length: 1 };
		case "limit":
			return { clause: Clause.Limit, length: 1 };
		case "offset":
			return { clause: Clause.Offset, length: 1 };
		case "group":
			return isWord(reader, i + 1, "by")
				? { clause: Clause.GroupBy, length: 2 }
				: undefined;
		case "order":
			return isWord(reader, i + 1, "by")
				? { clause: Clause.OrderBy, length: 2 }
				: undefined;
		case "for":
			return isWord(reader, i + 1, "view") ||
				isWord(reader, i + 1, "reference") ||
				isWord(reader, i + 1, "update")
				? { clause: Clause.For, length: 2 }
				: undefined;
		case "update":
			return isWord(reader, i + 1, "tracking") ||
				isWord(reader, i + 1, "viewstat")
				? { clause: Clause.Update, length: 2 }
				: undefined;
		case "all":
			return isWord(reader, i + 1, "rows")
				? { clause: Clause.AllRows, length: 2 }
				: undefined;
		case "using":
			return isWord(reader, i + 1, "scope")
				? { clause: Clause.UsingScope, length: 2 }
				: undefined;
	}
	return undefined;
}

/**
 * A query in `[…]` or, for a subquery, `(…)`. Its clauses split the inside at
 * the query's own top level; SELECT is split into items at top-level commas
 * (a TYPEOF item runs to its END). Subqueries and binds are read wherever
 * they appear. An unclosed query ends before the next `;`, `{` or `}`.
 */
function readQuery(
	reader: Reader,
	open: number,
	stop: number,
	parent: number,
	subqueryFlags: number,
): number {
	const { tree, pairs } = reader;
	const query = tree.add(Syntax.Query, open, parent);
	tree.flags[query] |= subqueryFlags;
	const close = pairs[open] > open && pairs[open] < stop ? pairs[open] : -1;
	const innerStop = close >= 0 ? close : queryEnd(reader, open + 1, stop);
	if (!enter(reader)) {
		readError(reader, open + 1, innerStop, query);
		leave(reader);
		return closeGroup(reader, query, innerStop, close);
	}

	let clause = -1;
	let item = -1;
	let parenDepth = 0;
	let isInTypeof = false;
	let i = open + 1;
	if (!isWord(reader, i, "select")) {
		i = readError(reader, i, innerStop, query);
	}
	while (i < innerStop) {
		const tokenKind = kindAt(reader, i);
		const found =
			parenDepth === 0 && !isInTypeof ? clauseAt(reader, i) : undefined;
		if (found) {
			endClause(reader, clause, item, i);
			item = -1;
			clause = tree.add(Syntax.Clause, i, query);
			tree.a[clause] = found.clause;
			i += found.length;
			if (found.clause === Clause.From) {
				i = readFrom(reader, query, clause, i, innerStop);
			}
			continue;
		}
		if (tree.a[clause] === Clause.Select && parenDepth === 0) {
			if (tokenKind === COMMA && !isInTypeof) {
				if (item < 0) {
					item = emptyItem(reader, clause, i);
				}
				tree.last[item] = i - 1;
				tree.b[item] = i;
				item = -1;
				i++;
				continue;
			}
			if (item < 0) {
				item = tree.add(Syntax.SelectItem, i, clause);
			}
			if (isWord(reader, i, "typeof")) {
				isInTypeof = true;
			} else if (isWord(reader, i, "end")) {
				isInTypeof = false;
			}
		}
		const owner = item >= 0 ? item : clause;
		if (tokenKind === LPAREN && isWord(reader, i + 1, "select")) {
			const isSemiJoin = isWord(reader, i - 1, "in");
			i = readQuery(
				reader,
				i,
				innerStop,
				owner,
				Flag.Subquery | (isSemiJoin ? Flag.SemiJoin : 0),
			);
			continue;
		}
		if (tokenKind === COLON && isBindStart(reader, i + 1)) {
			i = readBind(reader, i, innerStop, owner);
			continue;
		}
		if (tokenKind === LPAREN) {
			parenDepth++;
		} else if (tokenKind === RPAREN && parenDepth > 0) {
			parenDepth--;
		}
		i++;
	}
	endClause(reader, clause, item, innerStop);
	markQuery(reader, query);
	leave(reader);
	return closeGroup(reader, query, innerStop, close);
}

function emptyItem(reader: Reader, clause: number, at: number): number {
	const item = reader.tree.add(Syntax.SelectItem, at, clause);
	reader.tree.flags[item] |= Flag.Missing;
	return item;
}

/**
 * Ends the open clause and item before `next`. A SELECT list that is empty
 * or ends with a comma (`SELECT a, FROM`) gets an empty item flagged `Missing`.
 */
function endClause(reader: Reader, clause: number, item: number, next: number) {
	const { tree } = reader;
	if (item >= 0) {
		tree.last[item] = next - 1;
	}
	if (clause < 0) {
		return;
	}
	tree.last[clause] = next - 1;
	const isSelectOpen =
		tree.a[clause] === Clause.Select &&
		item < 0 &&
		(next - 1 === tree.first[clause] || kindAt(reader, next - 1) === COMMA);
	if (isSelectOpen) {
		emptyItem(reader, clause, next);
	}
}

/** FROM's object and alias; returns the token after them. */
function readFrom(
	reader: Reader,
	query: number,
	clause: number,
	i: number,
	stop: number,
): number {
	const { tree } = reader;
	if (i >= stop || kindAt(reader, i) !== IDENT || clauseAt(reader, i)) {
		tree.flags[clause] |= Flag.Missing;
		return i;
	}
	// `FROM Account.Contacts` in a child subquery: the relationship is the last name.
	let object = i;
	while (
		object + 2 < stop &&
		kindAt(reader, object + 1) === DOT &&
		kindAt(reader, object + 2) === IDENT
	) {
		object += 2;
	}
	tree.a[query] = object;
	const alias = object + 1;
	if (
		alias < stop &&
		kindAt(reader, alias) === IDENT &&
		!NOT_AN_ALIAS.has(lowerWord(reader, alias))
	) {
		tree.b[query] = alias;
		return alias + 1;
	}
	return object + 1;
}

/**
 * Sets a query's `Missing` (no FROM), `Aggregate` and `RowCount` flags. An
 * aggregate function anywhere in a SELECT item outside subqueries counts, so
 * `FORMAT(MIN(x))` does too.
 */
function markQuery(reader: Reader, query: number) {
	const { tree } = reader;
	if (tree.a[query] < 0) {
		tree.flags[query] |= Flag.Missing;
	}
	// Called as the query ends, so every node after it is its own, and each
	// child's subtree ends where the next child starts.
	let clause = -1;
	for (let node = query + 1; node <= tree.count; node++) {
		const isEnd = node === tree.count;
		if (!isEnd && tree.parent[node] !== query) {
			continue;
		}
		if (clause >= 0) {
			markClause(reader, query, clause, node);
		}
		clause = !isEnd && tree.kind[node] === Syntax.Clause ? node : -1;
	}
}

/** Flags a query for one of its clauses, whose subtree ends before `end`. */
function markClause(
	reader: Reader,
	query: number,
	clause: number,
	end: number,
) {
	const { tree } = reader;

	if (tree.a[clause] === Clause.GroupBy) {
		tree.flags[query] |= Flag.Aggregate;
	}
	if (tree.a[clause] !== Clause.Select) {
		return;
	}
	const first = tree.first[clause];
	if (
		isWord(reader, first + 1, "count") &&
		kindAt(reader, first + 2) === LPAREN &&
		kindAt(reader, first + 3) === RPAREN &&
		isWord(reader, first + 4, "from")
	) {
		tree.flags[query] |= Flag.RowCount;
	}
	if (hasAggregateCall(reader, clause, end)) {
		tree.flags[query] |= Flag.Aggregate;
	}
}

function hasAggregateCall(
	reader: Reader,
	clause: number,
	clauseEnd: number,
): boolean {
	const { tree } = reader;
	let subquery = clause + 1;
	for (let i = tree.first[clause] + 1; i <= tree.last[clause]; i++) {
		// Skip the tokens of nested subqueries.
		while (
			subquery < clauseEnd &&
			(tree.kind[subquery] !== Syntax.Query || tree.last[subquery] < i)
		) {
			subquery++;
		}
		if (subquery < clauseEnd && tree.first[subquery] <= i) {
			i = tree.last[subquery];
			continue;
		}
		if (
			kindAt(reader, i + 1) === LPAREN &&
			AGGREGATE_FUNCTIONS.has(lowerWord(reader, i))
		) {
			return true;
		}
	}
	return false;
}

/** `:x`, `:(…)`, `:[…]`; a number after `:` is a date literal's (`LAST_N_DAYS:7`). */
function isBindStart(reader: Reader, i: number): boolean {
	const tokenKind = kindAt(reader, i);
	return tokenKind === IDENT || tokenKind === LPAREN || tokenKind === LBRACKET;
}

function readBind(
	reader: Reader,
	colon: number,
	stop: number,
	parent: number,
): number {
	const bind = reader.tree.add(Syntax.Bind, colon, parent);
	const next = readOperand(reader, colon + 1, stop, bind);
	reader.tree.last[bind] = next - 1;
	return next;
}

/** `[FIND …]`: binds only. */
function readSearch(
	reader: Reader,
	open: number,
	stop: number,
	parent: number,
): number {
	const { tree, pairs } = reader;
	const search = tree.add(Syntax.Search, open, parent);
	const close = pairs[open] > open && pairs[open] < stop ? pairs[open] : -1;
	const innerStop = close >= 0 ? close : queryEnd(reader, open + 1, stop);
	let i = open + 1;
	while (i < innerStop) {
		if (kindAt(reader, i) === COLON && isBindStart(reader, i + 1)) {
			i = readBind(reader, i, innerStop, search);
		} else {
			i++;
		}
	}
	return closeGroup(reader, search, innerStop, close);
}

function isQueryStart(reader: Reader, open: number): boolean {
	return isWord(reader, open + 1, "select") || isWord(reader, open + 1, "find");
}

// ---------------------------------------------------------------- tokens

/**
 * Whether a DML keyword is followed by its operand: a name, a query, or a
 * parenthesised expression (`insert (a);`; DML words are reserved, so this is
 * never a call).
 */
function isDmlOperand(reader: Reader, i: number): boolean {
	const tokenKind = kindAt(reader, i);
	return tokenKind === IDENT || tokenKind === LBRACKET || tokenKind === LPAREN;
}

function enter(reader: Reader): boolean {
	reader.depth++;
	return reader.depth <= MAX_DEPTH;
}

function leave(reader: Reader) {
	reader.depth--;
}

function headerHas(
	reader: Reader,
	from: number,
	to: number,
	word: string,
): boolean {
	for (let i = from; i <= to; i++) {
		if (isWord(reader, i, word)) {
			return true;
		}
		const close = reader.pairs[i];
		if (close > i && close <= to) {
			i = close;
		}
	}
	return false;
}

function kindAt(reader: Reader, i: number): number {
	return i >= 0 && i < reader.tokens.count ? reader.tokens.kind[i] : 0;
}

/** Whether a token is an identifier spelled `lower`, ignoring case, without allocating. */
export function isWord(
	reader: { tokens: ReadonlyTokens },
	i: number,
	lower: string,
): boolean {
	const { tokens } = reader;
	if (i < 0 || i >= tokens.count || tokens.kind[i] !== IDENT) {
		return false;
	}
	const start = tokens.start[i];
	if (tokens.end[i] - start !== lower.length) {
		return false;
	}
	for (let k = 0; k < lower.length; k++) {
		let code = tokens.text.charCodeAt(start + k);
		if (code >= 65 && code <= 90) {
			code += 32;
		}
		if (code !== lower.charCodeAt(k)) {
			return false;
		}
	}
	return true;
}

/** Lower-case text of an identifier; empty for other tokens and long words, which no keyword is. */
function lowerWord(reader: Reader, i: number): string {
	const { tokens } = reader;
	if (kindAt(reader, i) !== IDENT || tokens.end[i] - tokens.start[i] > 14) {
		return "";
	}
	return tokens.text.slice(tokens.start[i], tokens.end[i]).toLowerCase();
}
