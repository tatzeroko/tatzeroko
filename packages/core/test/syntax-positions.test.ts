import { describe, expect, it } from "vitest";
import { tokenize } from "../src/apex/lexer";
import {
	completionAt,
	openCallAt,
	positionSyntaxAt,
} from "../src/syntax/positions";
import { readBodies } from "../src/syntax/read-bodies";
import { Clause, type SyntaxTree } from "../src/syntax/tree";

// Questions about one position: the open call for signature help, and the
// completion context. `|` marks the position and is removed from the text.

const PREFIX = "class C {\n void m(Integer p, List<String> q) {\n";

function read(body: string, prefix = PREFIX) {
	const cursor = body.indexOf("|");
	const text = prefix + body.replace("|", "");
	return { tree: readBodies(tokenize(text)), cursor: prefix.length + cursor };
}

const tokenText = (tree: SyntaxTree, token: number) =>
	token < 0
		? undefined
		: tree.tokens.text.slice(tree.tokens.start[token], tree.tokens.end[token]);

const contextAt = (body: string, prefix?: string) => {
	const { tree, cursor } = read(body, prefix);
	return { tree, context: completionAt(tree, cursor) };
};

describe("openCallAt", () => {
	it("answers in an unclosed call at end of file", () => {
		const { tree, cursor } = read("x.foo(a, bar(1), |");
		const call = openCallAt(tree, cursor);
		expect(call && tokenText(tree, call.name)).toBe("foo");
		expect(call && tokenText(tree, call.receiver)).toBe("x");
		expect(call?.activeParameter).toBe(2);
		expect(call?.isClosed).toBe(false);
	});

	it("chooses the innermost call and counts its own commas only", () => {
		const { tree, cursor } = read("foo(1, bar(2, |3), 4); }}");
		const call = openCallAt(tree, cursor);
		expect(call && tokenText(tree, call.name)).toBe("bar");
		expect(call?.activeParameter).toBe(1);
		expect(call?.isClosed).toBe(true);
	});

	it("answers right after `(` and up to `)`, not after it", () => {
		const open = read("foo(|); }}");
		expect(openCallAt(open.tree, open.cursor)?.activeParameter).toBe(0);
		const close = read("foo()|; }}");
		expect(openCallAt(close.tree, close.cursor)).toBeUndefined();
	});

	it("names the type of `new T(`, without a receiver", () => {
		const { tree, cursor } = read("Account a = new Account(Name = 'x', |); }}");
		const call = openCallAt(tree, cursor);
		expect(call && tokenText(tree, call.name)).toBe("Account");
		expect(call?.receiver).toBe(-1);
		expect(call?.activeParameter).toBe(1);
	});

	it("does not count commas inside generics", () => {
		const { tree, cursor } = read("foo(new Map<String, Integer>(), |); }}");
		expect(openCallAt(tree, cursor)?.activeParameter).toBe(1);
	});

	it("gives nothing inside a string or a comment in the arguments", () => {
		const literal = read("foo('a, |b'); }}");
		expect(openCallAt(literal.tree, literal.cursor)).toBeUndefined();
		const comment = read("foo(a, // note |\n b); }}");
		expect(openCallAt(comment.tree, comment.cursor)).toBeUndefined();
	});
});

describe("completionAt", () => {
	it("reads a member after a dot, with the whole receiver", () => {
		const { tree, context } = contextAt("a.b(c).d.|");
		expect(context.kind).toBe("member");
		if (context.kind === "member") {
			expect(tokenText(tree, context.receiver[0])).toBe("a");
			expect(tokenText(tree, context.receiver[1])).toBe("d");
		}
	});

	it("reads a member being typed, and a callee being named", () => {
		expect(contextAt("x.fo|").context.kind).toBe("member");
		expect(contextAt("x.fo|(1); }}").context.kind).toBe("member");
	});

	it("reads a dot followed by the next statement as a member", () => {
		const { tree, context } = contextAt("a.b.|\n Integer x = 1; }}");
		expect(context.kind).toBe("member");
		if (context.kind === "member") {
			expect(tokenText(tree, context.receiver[0])).toBe("a");
			expect(tokenText(tree, context.receiver[1])).toBe("b");
		}
	});

	it("reads an argument position, and a statement start", () => {
		expect(contextAt("foo(a, |").context.kind).toBe("argument");
		expect(contextAt("x = 1;\n|").context.kind).toBe("statement");
		expect(contextAt("x = 1;\n co|").context.kind).toBe("statement");
	});

	it("reads the SOQL object after FROM, and fields with their object", () => {
		expect(contextAt("r = [SELECT Id FROM |").context).toMatchObject({
			kind: "soql-object",
			isRelationship: false,
		});
		expect(contextAt("r = [SELECT Id FROM Acc|").context.kind).toBe(
			"soql-object",
		);
		const { tree, context } = contextAt(
			"r = [SELECT Id FROM Account WHERE |]; }}",
		);
		expect(context).toMatchObject({ kind: "soql-field", clause: Clause.Where });
		if (context.kind === "soql-field") {
			expect(tokenText(tree, context.object)).toBe("Account");
		}
	});

	it("reads a SELECT list being typed, before FROM", () => {
		const { context } = contextAt("r = [SELECT Id, |");
		expect(context).toMatchObject({
			kind: "soql-field",
			clause: Clause.Select,
			object: -1,
		});
	});

	it("reads SELECT fields of a query with FROM after the cursor", () => {
		const { tree, context } = contextAt("r = [SELECT Id, | FROM Contact]; }}");
		expect(context).toMatchObject({
			kind: "soql-field",
			clause: Clause.Select,
		});
		if (context.kind === "soql-field") {
			expect(tokenText(tree, context.object)).toBe("Contact");
		}
	});

	it("reads a relationship subquery with the outer object, and a semi-join without", () => {
		const relationship = contextAt(
			"r = [SELECT Id, (SELECT | FROM Contacts) FROM Account]; }}",
		);
		expect(relationship.context).toMatchObject({ kind: "soql-field" });
		if (relationship.context.kind === "soql-field") {
			expect(tokenText(relationship.tree, relationship.context.object)).toBe(
				"Contacts",
			);
			expect(
				tokenText(relationship.tree, relationship.context.relationshipOf),
			).toBe("Account");
		}
		expect(
			contextAt("r = [SELECT Id, (SELECT Id FROM |) FROM Account]; }}").context,
		).toMatchObject({ kind: "soql-object", isRelationship: true });
		expect(
			contextAt(
				"r = [SELECT Id FROM Account WHERE Id IN (SELECT AccountId FROM |)]; }}",
			).context,
		).toMatchObject({ kind: "soql-object", isRelationship: false });
	});

	it("reads a bind as Apex, and after a query's `]` as Apex", () => {
		expect(
			contextAt("r = [SELECT Id FROM Account WHERE Name = :na|]; }}").context
				.kind,
		).toBe("statement");
		expect(
			contextAt("r = [SELECT Id FROM Account WHERE Name = :x.|]; }}").context
				.kind,
		).toBe("member");
		expect(
			contextAt("Integer n = [SELECT COUNT() FROM Account]|; }}").context.kind,
		).not.toMatch(/^soql/);
	});

	it("reads the position right after a bind's colon as Apex", () => {
		expect(
			contextAt("r = [SELECT Id FROM Account WHERE Name = :|]; }}").context
				.kind,
		).toBe("statement");
	});

	it("reads a dot in a query as a field path, not an Apex member", () => {
		const { context } = contextAt("r = [SELECT Account.| FROM Contact]; }}");
		expect(context.kind).toBe("soql-field");
	});

	it("gives nothing in comments, strings and outside bodies", () => {
		expect(contextAt("// x.|\n }}").context.kind).toBe("none");
		expect(contextAt("/* x.| */ }}").context.kind).toBe("none");
		expect(contextAt("/* done */ |").context.kind).toBe("statement");
		expect(contextAt("String s = 'x.|'; }}").context.kind).toBe("none");
		// A string still being typed, unclosed to the end of its line.
		expect(contextAt("String s = 'abc|\n x = 1; }}").context.kind).toBe("none");
		expect(contextAt("foo('a|").context.kind).toBe("none");
		expect(contextAt("foo('a\\'|").context.kind).toBe("none");
		expect(contextAt("foo('a', |").context.kind).toBe("argument");
		expect(contextAt("|", "class C {\n Integer f").context.kind).toBe("none");
		expect(contextAt("", "").context.kind).toBe("none");
	});

	it("reads a trigger body as statements", () => {
		const { context } = contextAt(
			"|\n}",
			"trigger T on Account (before insert) {\n",
		);
		expect(context.kind).toBe("statement");
	});
});

describe("positionSyntaxAt", () => {
	const at = (body: string) => {
		const { tree, cursor } = read(body);
		const text = tree.tokens.text;
		const syntax = positionSyntaxAt(tree, cursor);
		const textOf = (range?: readonly [number, number]) =>
			range && text.slice(range[0], range[1]);
		return { syntax, textOf };
	};

	it("gives a member's receiver as the text from its first token to its last", () => {
		const { syntax, textOf } = at("a.b(c).d.|");
		expect(syntax.completion.kind).toBe("member");
		if (syntax.completion.kind === "member") {
			expect(textOf(syntax.completion.receiver)).toBe("a.b(c).d");
		}
	});

	it("gives the call's name, `(`, dotted type and state", () => {
		const { syntax, textOf } = at("x = new Outer.Inner(1, |");
		expect(syntax.completion.kind).toBe("argument");
		expect(syntax.call).toMatchObject({
			isNew: true,
			activeParameter: 1,
			isClosed: false,
		});
		expect(textOf(syntax.call?.name)).toBe("Inner");
		expect(textOf(syntax.call?.type)).toBe("Outer.Inner");
		const open = syntax.call?.open ?? -1;
		expect(textOf([open, open + 1])).toBe("(");
	});

	it("gives a query's objects by their text", () => {
		const field = at(
			"r = [SELECT Id, (SELECT | FROM Contacts) FROM Account]; }}",
		);
		expect(field.syntax.completion.kind).toBe("soql-field");
		if (field.syntax.completion.kind === "soql-field") {
			expect(field.syntax.completion.clause).toBe(Clause.Select);
			expect(field.textOf(field.syntax.completion.object)).toBe("Contacts");
			expect(field.textOf(field.syntax.completion.relationshipOf)).toBe(
				"Account",
			);
		}
		const object = at("r = [SELECT Id, (SELECT Id FROM |) FROM Account]; }}");
		expect(object.syntax.completion).toMatchObject({
			kind: "soql-object",
			isRelationship: true,
		});
		if (object.syntax.completion.kind === "soql-object") {
			expect(object.textOf(object.syntax.completion.outerObject)).toBe(
				"Account",
			);
		}
	});

	it("says whether the position is in a bind", () => {
		expect(
			at("r = [SELECT Id FROM Account WHERE Name = :na|]; }}").syntax.isInBind,
		).toBe(true);
		expect(
			at("r = [SELECT Id FROM Account WHERE Name = :|]; }}").syntax.isInBind,
		).toBe(true);
		expect(
			at("r = [SELECT Id FROM Account WHERE Name = na|]; }}").syntax.isInBind,
		).toBe(false);
		expect(at("Integer n = na|").syntax.isInBind).toBe(false);
	});
});
