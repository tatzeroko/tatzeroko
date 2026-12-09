import type { ReadonlyTokens } from "../apex/lexer";

/**
 * The syntax of method, constructor, initializer and accessor bodies, and of
 * inline SOQL, as a flat arena of nodes over the lexer's tokens.
 *
 * Nodes are stored in pre-order: a node's children follow it, in source
 * order, and its whole subtree is the contiguous run of nodes up to
 * `end(node)`. Spans are token indexes, inclusive; a node with
 * `last === first - 1` is empty (a missing argument, say). Declarations
 * outside bodies are not here: the facts parser keeps them.
 */

/** Node kinds. Statements below 30, expressions 30–39, SOQL 40–49. */
export const Syntax = {
	/** `a`: the body's kind (`BodyKind`); `b`: its `{`. Children: parameters, then the block. */
	Body: 1,
	Block: 2,
	/** `a`/`b`: first and last token of the type. Children: declarators. */
	LocalDeclaration: 3,
	/**
	 * `a`: the name token; `b`: first token of its type, or -1. In a local
	 * declaration it spans the name and initializer; for a parameter, `for`
	 * variable, `catch` or `when` variable, the type (if read) and the name.
	 */
	Declarator: 4,
	If: 5,
	For: 6,
	/** `for (T x : xs)`: a declarator child, then the iterated expression and body. */
	ForEach: 7,
	While: 8,
	Do: 9,
	/** `switch on x { … }`: children are the expression's nodes, then `When` clauses. */
	Switch: 10,
	/** `when …`; `when T x` has a declarator child. */
	When: 11,
	Try: 12,
	Catch: 13,
	Finally: 14,
	Return: 15,
	Throw: 16,
	Break: 17,
	Continue: 18,
	/** `insert x;` and the other DML statements. */
	Dml: 19,
	/** A call followed by a block, as `System.runAs(u) { … }`. */
	RunAs: 20,
	Expression: 21,
	Empty: 22,

	/** `first`: the callee's name; `a`: `(`; `b`: first token of the receiver, or -1. Children: arguments. */
	Call: 30,
	/** `first`: `new`; `a`: `(`, `[` or `{`, or -1; `b`: last token of the type. Children: arguments or elements. */
	New: 31,
	/** One argument or initializer element; `b`: the comma after it, or -1. */
	Argument: 32,
	/** `.name` or `?.name` that is not a call; `a`: first token of the receiver; `b`: the dot. */
	Member: 33,

	/** `[SELECT …]` or a `(SELECT …)` subquery. `a`/`b`: FROM object and alias tokens, or -1. */
	Query: 40,
	/** A clause of a query; `a`: its `Clause` code. */
	Clause: 41,
	/** One item of a SELECT list; `b`: the comma after it, or -1. */
	SelectItem: 42,
	/** `:expression` in a query, which is Apex. */
	Bind: 43,
	/** `[FIND …]`: only its binds are read. */
	Search: 44,

	/** Tokens that fit nowhere: a stray `)` or `else`, leftovers in a group. */
	Error: 60,
} as const;

export const BodyKind = {
	Method: 1,
	Initializer: 2,
	Accessor: 3,
	Trigger: 4,
} as const;

export const Clause = {
	Select: 1,
	From: 2,
	Where: 3,
	With: 4,
	GroupBy: 5,
	Having: 6,
	OrderBy: 7,
	Limit: 8,
	Offset: 9,
	For: 10,
	Update: 11,
	AllRows: 12,
	UsingScope: 13,
} as const;

/** Flags; several may be set. */
export const Flag = {
	/** The closing bracket or brace is missing: the node ends where its group was cut off. */
	Unclosed: 1,
	/** Something required is missing: a name after `.`, a `;`, an argument, FROM's object, a query's FROM. */
	Missing: 2,
	/** A query in parentheses. */
	Subquery: 4,
	/** A subquery after `IN`/`NOT IN`, which reads an object, not a relationship. */
	SemiJoin: 8,
	/** The query returns `AggregateResult` rows. */
	Aggregate: 16,
	/** `SELECT COUNT() FROM …`, which returns an Integer. */
	RowCount: 32,
} as const;

const INITIAL_CAPACITY = 64;

/**
 * The nodes of one document version. Seven parallel arrays, 22 bytes per
 * node at capacity; the arrays double when full.
 */
export class SyntaxTree {
	count = 0;
	kind = new Uint8Array(INITIAL_CAPACITY);
	flags = new Uint8Array(INITIAL_CAPACITY);
	first = new Int32Array(INITIAL_CAPACITY);
	last = new Int32Array(INITIAL_CAPACITY);
	parent = new Int32Array(INITIAL_CAPACITY);
	a = new Int32Array(INITIAL_CAPACITY);
	b = new Int32Array(INITIAL_CAPACITY);

	readonly tokens: ReadonlyTokens;

	constructor(tokens: ReadonlyTokens) {
		this.tokens = tokens;
	}

	/** Appends a node that starts at a token; its `last` is set when it ends. */
	add(kind: number, first: number, parent: number): number {
		if (this.count === this.kind.length) {
			this.grow();
		}
		const node = this.count++;
		this.kind[node] = kind;
		this.flags[node] = 0;
		this.first[node] = first;
		this.last[node] = first - 1;
		this.parent[node] = parent;
		this.a[node] = -1;
		this.b[node] = -1;
		return node;
	}

	/** After `seal`, the node after each node's subtree. */
	private ends: Int32Array | undefined;

	/**
	 * Marks the tree complete and indexes subtree ends in one backward pass,
	 * which pre-order allows: a parent's subtree ends where its last child's does.
	 */
	seal() {
		const ends = new Int32Array(this.count);
		for (let node = this.count - 1; node >= 0; node--) {
			ends[node] = Math.max(ends[node], node + 1);
			const parent = this.parent[node];
			if (parent >= 0 && ends[parent] < ends[node]) {
				ends[parent] = ends[node];
			}
		}
		this.ends = ends;
	}

	/** The node after this one's subtree. While reading, a walk; once sealed, a lookup. */
	end(node: number): number {
		if (this.ends) {
			return this.ends[node];
		}
		let next = node + 1;
		while (next < this.count && this.isInside(next, node)) {
			next++;
		}
		return next;
	}

	/** Children in source order. */
	*children(node: number): Generator<number> {
		const end = this.end(node);
		for (let child = node + 1; child < end; child++) {
			if (this.parent[child] === node) {
				yield child;
			}
		}
	}

	has(node: number, flag: number): boolean {
		return (this.flags[node] & flag) !== 0;
	}

	/** Whether `node` is in the subtree of `ancestor`. */
	isInside(node: number, ancestor: number): boolean {
		for (
			let current = this.parent[node];
			current >= 0;
			current = this.parent[current]
		) {
			if (current === ancestor) {
				return true;
			}
		}
		return false;
	}

	/** Bytes held by the node arrays at their current capacity, and the subtree index. */
	get retainedBytes(): number {
		return this.kind.length * 22 + (this.ends?.byteLength ?? 0);
	}

	private grow() {
		const capacity = this.kind.length * 2;
		const grown = <T extends Uint8Array | Int32Array>(array: T): T => {
			const copy = new (array.constructor as new (length: number) => T)(
				capacity,
			);
			copy.set(array);
			return copy;
		};
		this.kind = grown(this.kind);
		this.flags = grown(this.flags);
		this.first = grown(this.first);
		this.last = grown(this.last);
		this.parent = grown(this.parent);
		this.a = grown(this.a);
		this.b = grown(this.b);
	}
}
