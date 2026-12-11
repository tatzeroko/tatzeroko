import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tokenize } from "../src/apex/lexer";
import { matchBrackets } from "../src/syntax/brackets";
import { checkCoverage } from "../src/syntax/coverage";
import { readBodies, readBodyAt } from "../src/syntax/read-bodies";
import { Clause, Flag, Syntax, SyntaxTree } from "../src/syntax/tree";
import { cases } from "./soql-coverage/cases";

// The body reader: statements, calls, `new`, members and inline SOQL of Apex
// bodies, read without throwing from any input, and covering every token of
// a body exactly once (`checkCoverage`).

const PREFIX = "class C {\n void m(Integer p, List<String> q) {\n";

/** Reads `body` as a method body. */
const read = (body: string) => readBodies(tokenize(PREFIX + body));

const NAMES: Record<number, string> = Object.fromEntries(
	Object.entries(Syntax).map(([name, value]) => [value, name]),
);
const kinds = (tree: SyntaxTree) =>
	Array.from({ length: tree.count }, (_, node) => NAMES[tree.kind[node]]);
const nodesOf = (tree: SyntaxTree, kind: number) =>
	Array.from({ length: tree.count }, (_, node) => node).filter(
		(node) => tree.kind[node] === kind,
	);
const textOf = (tree: SyntaxTree, node: number) => {
	const { tokens } = tree;
	return tree.last[node] < tree.first[node]
		? ""
		: tokens.text.slice(
				tokens.start[tree.first[node]],
				tokens.end[tree.last[node]],
			);
};
const tokenText = (tree: SyntaxTree, token: number) =>
	tree.tokens.text.slice(tree.tokens.start[token], tree.tokens.end[token]);

describe("statements", () => {
	it("reads each statement kind as one span, covering every token", () => {
		const tree = read(`
			Integer a = 1, b;
			if (a > 0) { b = 2; } else b = 3;
			for (Integer i = 0; i < 3; i++) {}
			for (String s : q) {}
			while (a < 9) a++;
			do { a--; } while (a > 0);
			try { insert x; } catch (DmlException e) {} finally {}
			switch on a { when 1, 2 {} when Account acc {} when else {} }
			System.runAs(u) { update x; }
			return;
		}}`);
		expect(checkCoverage(tree)).toEqual([]);
		expect(kinds(tree)).toEqual(
			expect.arrayContaining([
				"LocalDeclaration",
				"If",
				"For",
				"ForEach",
				"While",
				"Do",
				"Try",
				"Catch",
				"Finally",
				"Switch",
				"When",
				"RunAs",
				"Dml",
				"Return",
			]),
		);
	});

	it("turns stray tokens into error nodes and keeps going", () => {
		const tree = read("a = 1; ) else ; b = 2; }}");
		expect(checkCoverage(tree)).toEqual([]);
		expect(nodesOf(tree, Syntax.Error)).toHaveLength(2);
		expect(nodesOf(tree, Syntax.Expression)).toHaveLength(2);
	});

	it("reads parameters, locals, loop, catch and when variables as declarators", () => {
		const tree = read(
			"Integer a, b = 2; for (Account acc : accs) {} try {} catch (DmlException e) {} switch on x { when Schema.Topic t {} } }}",
		);
		const names = nodesOf(tree, Syntax.Declarator).map((node) =>
			tokenText(tree, tree.a[node]),
		);
		expect(names).toEqual(["p", "q", "a", "b", "acc", "e", "t"]);
	});

	it("reads a local of type Case as a declaration", () => {
		const tree = read("Case c; for (Case k : cases) {} }}");
		const names = nodesOf(tree, Syntax.Declarator).map((node) =>
			tokenText(tree, tree.a[node]),
		);
		expect(names).toEqual(["p", "q", "c", "k"]);
	});
});

describe("calls", () => {
	it("splits arguments at top-level commas, not inside generics or nested calls", () => {
		const tree = read(
			"foo(1, bar(2, 3), new Map<String, Integer>(), Map<String, String>.class); }}",
		);
		const [call] = nodesOf(tree, Syntax.Call);
		const args = [...tree.children(call)]
			.filter((child) => tree.kind[child] === Syntax.Argument)
			.map((child) => textOf(tree, child));
		expect(args).toEqual([
			"1",
			"bar(2, 3)",
			"new Map<String, Integer>()",
			"Map<String, String>.class",
		]);
	});

	it("bounds an unclosed call by the statement's end", () => {
		const tree = read("foo(a, b;\n c = 1; }}");
		expect(checkCoverage(tree)).toEqual([]);
		const [call] = nodesOf(tree, Syntax.Call);
		expect(tree.has(call, Flag.Unclosed)).toBe(true);
		expect(nodesOf(tree, Syntax.Expression)).toHaveLength(2);
	});

	it("ends an unclosed list before the statement below it", () => {
		// Retyping `new T(` must not take the next statement as an argument:
		// it holds an assignment and ends at `;` before any `,` or `)`.
		const tree = read(
			"RecordInput recordInput = new RecordInput(\n recordInput.triggerRecordNew = record;\n Integer next = 1; }}",
		);
		expect(checkCoverage(tree)).toEqual([]);
		const [made] = nodesOf(tree, Syntax.New);
		const args = [...tree.children(made)].filter(
			(child) => tree.kind[child] === Syntax.Argument,
		);
		expect(args).toEqual([]);
		expect(tree.has(made, Flag.Unclosed)).toBe(true);
		expect(nodesOf(tree, Syntax.Expression)).toHaveLength(1);
		expect(nodesOf(tree, Syntax.LocalDeclaration)).toHaveLength(2);
	});

	it("keeps assignment arguments of a closed list", () => {
		const tree = read("use(x = 1); new Account(Name = 'x'); }}");
		expect(
			nodesOf(tree, Syntax.Argument).map((node) => textOf(tree, node)),
		).toEqual(["x = 1", "Name = 'x'"]);
	});

	it("records a member access with nothing after its dot as missing", () => {
		const tree = read("a.b(c).");
		const members = nodesOf(tree, Syntax.Member);
		expect(members).toHaveLength(1);
		expect(tree.has(members[0], Flag.Missing)).toBe(true);
	});
});

describe("SOQL", () => {
	it("reads clauses, items, subqueries at any depth and binds", () => {
		const tree = read(
			"r = [SELECT Id, (SELECT Id FROM Lines__r WHERE (A > 1 AND (B < 9))) FROM Invoice__c i WHERE Name = :acc.Name ORDER BY Name]; }}",
		);
		expect(checkCoverage(tree)).toEqual([]);
		const queries = nodesOf(tree, Syntax.Query);
		expect(queries.map((query) => tokenText(tree, tree.a[query]))).toEqual([
			"Invoice__c",
			"Lines__r",
		]);
		expect(tokenText(tree, tree.b[queries[0]])).toBe("i");
		expect(nodesOf(tree, Syntax.Bind)).toHaveLength(1);
		expect(
			[...tree.children(queries[0])].map((clause) => tree.a[clause]),
		).toEqual([Clause.Select, Clause.From, Clause.Where, Clause.OrderBy]);
	});

	it("reads the relationship of a FROM that names its parent", () => {
		const tree = read(
			"r = [SELECT Id, (SELECT Quantity__c FROM Invoice__c.Lines__r l) FROM Invoice__c]; }}",
		);
		const subquery = nodesOf(tree, Syntax.Query)[1];
		expect(tokenText(tree, tree.a[subquery])).toBe("Lines__r");
		expect(tokenText(tree, tree.b[subquery])).toBe("l");
	});

	it("is not misled by comments in queries", () => {
		const tree = read(
			"r = [SELECT Name /* it's from Contact */ FROM Account WHERE Name = 'x']; }}",
		);
		const [query] = nodesOf(tree, Syntax.Query);
		expect(tokenText(tree, tree.a[query])).toBe("Account");
	});

	it("flags semi-joins, aggregates, including wrapped ones, and row counts", () => {
		const semiJoin = read(
			"r = [SELECT Id FROM Account WHERE Id IN (SELECT AccountId FROM Contact)]; }}",
		);
		expect(
			semiJoin.has(nodesOf(semiJoin, Syntax.Query)[1], Flag.SemiJoin),
		).toBe(true);
		const aggregate = read(
			"r = [SELECT FORMAT(MIN(Amount__c)) m FROM Invoice__c]; }}",
		);
		expect(
			aggregate.has(nodesOf(aggregate, Syntax.Query)[0], Flag.Aggregate),
		).toBe(true);
		const count = read("n = [SELECT COUNT() FROM Account]; }}");
		expect(count.has(nodesOf(count, Syntax.Query)[0], Flag.RowCount)).toBe(
			true,
		);
	});

	it("keeps an unclosed query's structure while typing", () => {
		const tree = read("r = [SELECT Id, ");
		expect(checkCoverage(tree)).toEqual([]);
		const [query] = nodesOf(tree, Syntax.Query);
		expect(tree.has(query, Flag.Unclosed)).toBe(true);
		expect(tree.has(query, Flag.Missing)).toBe(true);
	});
});

describe("ranges", () => {
	it("maps token ranges to UTF-16 offsets around text outside the BMP", () => {
		const tree = read(
			"/* 😀 */ String s = '😀 é'; r = [SELECT Id FROM Account WHERE Name = '𝒜' AND Id = :s]; }}",
		);
		expect(checkCoverage(tree)).toEqual([]);
		const [declaration] = nodesOf(tree, Syntax.LocalDeclaration);
		expect(textOf(tree, declaration)).toBe("String s = '😀 é';");
		const [query] = nodesOf(tree, Syntax.Query);
		expect(textOf(tree, query)).toBe(
			"[SELECT Id FROM Account WHERE Name = '𝒜' AND Id = :s]",
		);
		expect(textOf(tree, nodesOf(tree, Syntax.Bind)[0])).toBe(":s");
	});
});

describe("deep and long input", () => {
	// Each shape nests or repeats far beyond real code, and would exhaust the
	// stack if any path recursed without the depth limit.
	const DEPTH = 20_000;
	const shapes: Record<string, string> = {
		parentheses: `x = ${"(".repeat(DEPTH)}1${")".repeat(DEPTH)};`,
		"unclosed calls": `x = ${"f(".repeat(DEPTH)}`,
		blocks: `${"{".repeat(DEPTH)}${"}".repeat(DEPTH)}`,
		"statements without braces": `${"if (a) for (;;) while (b) do ".repeat(DEPTH / 4)}x();`,
		initializers: `x = ${"new List<Object>{".repeat(DEPTH)}${"}".repeat(DEPTH)};`,
		subqueries: `x = [SELECT ${"(SELECT ".repeat(DEPTH)}Id FROM A${")".repeat(DEPTH)} FROM B];`,
		binds: `x = [SELECT Id FROM A WHERE B = ${":(".repeat(DEPTH)}1${")".repeat(DEPTH)}];`,
	};
	for (const [shape, body] of Object.entries(shapes)) {
		it(`reads nested ${shape} without throwing, covering every token`, () => {
			expect(checkCoverage(read(`${body}\n}}`))).toEqual([]);
		});
	}

	it("reads nested type bodies without throwing", () => {
		const nested = `${"class A { ".repeat(DEPTH)}void m() { x(); }${" }".repeat(DEPTH)}`;
		expect(checkCoverage(readBodies(tokenize(nested)))).toEqual([]);
		const unclosed = "interface I { enum E { A } class B { ".repeat(DEPTH);
		expect(checkCoverage(readBodies(tokenize(unclosed)))).toEqual([]);
		// Within the limit, an inner class's methods are read.
		const inner = readBodies(
			tokenize("class A { class B { void m() { x(); } } }"),
		);
		expect(nodesOf(inner, Syntax.Body)).toHaveLength(1);
	});

	it("reads an else-if chain of any length as nested ifs, not as nesting depth", () => {
		const length = 5_000;
		const tree = read(
			`if (a) x(); ${"else if (b) y(); ".repeat(length)}else z(); }}`,
		);
		const ifs = nodesOf(tree, Syntax.If);
		expect(ifs).toHaveLength(length + 1);
		expect(nodesOf(tree, Syntax.Error)).toEqual([]);
		for (let k = 1; k < ifs.length; k++) {
			expect(tree.parent[ifs[k]]).toBe(ifs[k - 1]);
			expect(tree.last[ifs[k]]).toBe(tree.last[ifs[0]]);
		}
		expect(tokenText(tree, tree.last[ifs[0]])).toBe(";");
	});

	it("flags only the query that aggregates among deeply nested subqueries", () => {
		const tree = read(
			`x = [SELECT ${"(SELECT Id, ".repeat(250)}MIN(Id) FROM A${") FROM A".repeat(250)}]; }}`,
		);
		const queries = nodesOf(tree, Syntax.Query);
		expect(queries).toHaveLength(251);
		// Only the innermost query aggregates; its parents' items skip it.
		expect(queries.filter((query) => tree.has(query, Flag.Aggregate))).toEqual([
			queries[250],
		]);
	});
});

describe("malformed and incomplete source", () => {
	const SAMPLE = `public class Sample {
	public static final Integer LIMIT_ROWS = [SELECT COUNT() FROM Account];
	public String name { get { return name; } set; }
	static { init(); }
	public Sample(String name) { this.name = name; }
	public List<Account> load(Set<Id> ids, Map<String, List<Contact>> byName) {
		List<Account> rows = [SELECT Id, Name, (SELECT Id FROM Contacts WHERE (LastName LIKE 'a%' OR (Email != null)))
			FROM Account WHERE Id IN :ids AND Name IN (SELECT Name FROM Lead) ORDER BY Name LIMIT 10];
		for (Account a : rows) { if (a.Name == null) { continue; } else { a.Name = a.Name.trim(); } }
		try { update rows; } catch (DmlException e) { throw new MyException(e.getMessage(), new Map<String, Object>{ 'a' => 1 }); }
		switch on rows.size() { when 0 { return null; } when 1, 2 { return rows; } when else { break; } }
		Integer i = 0; do { i++; } while (i < 3);
		Object o = rows?.get(0)?.Name;
		return rows;
	}
}
`;

	const repositoryRoot = path.resolve(__dirname, "../../..");
	const fixtureFiles = (folder: string): string[] =>
		fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
			const file = path.join(folder, entry.name);
			if (entry.isDirectory()) {
				return fixtureFiles(file);
			}
			return /\.(cls|trigger)$/.test(entry.name) ? [file] : [];
		});
	const inputs: ReadonlyArray<{ name: string; text: string }> = [
		{ name: "sample", text: SAMPLE },
		...fixtureFiles(
			path.join(repositoryRoot, "packages/tatzeroko-vscode/test-fixtures"),
		).map((file) => ({
			name: path.relative(repositoryRoot, file),
			text: fs.readFileSync(file, "utf8"),
		})),
		...cases.map((row) => ({
			name: `SOQL case ${row.id}`,
			text: `${PREFIX}${row.code.replace("|", "")}\n}}`,
		})),
	];

	/** Characters a person types in the middle of other code. */
	const INSERTED = [
		"(",
		")",
		"{",
		"}",
		"[",
		"]",
		";",
		",",
		".",
		"'",
		"/*",
		"=",
		"new",
		"SELECT",
		":",
		"<",
		">",
	];

	// A loop that stopped advancing would add nodes forever; this bound
	// (experiment B's) turns that into a failure while reading.
	const RUNAWAY_NODES_PER_TOKEN = 4;
	const add = SyntaxTree.prototype.add;
	beforeAll(() => {
		SyntaxTree.prototype.add = function (kind, first, parent) {
			if (this.count > this.tokens.count * RUNAWAY_NODES_PER_TOKEN + 100) {
				throw new Error(
					`runaway: ${this.count} nodes, ${this.tokens.count} tokens`,
				);
			}
			return add.call(this, kind, first, parent);
		};
	});
	afterAll(() => {
		SyntaxTree.prototype.add = add;
	});

	/** Problems reading one text: a throw, or a coverage problem. */
	const problemsReading = (text: string): string[] => {
		try {
			return checkCoverage(readBodies(tokenize(text))).map(
				({ node, problem }) => `node ${node}: ${problem}`,
			);
		} catch (error) {
			return [String(error)];
		}
	};

	/** Every way of breaking `text` this test tries, with what was done. */
	function* variants(text: string): Generator<[string, string]> {
		yield ["whole", text];
		const tokens = tokenize(text);
		for (let token = 0; token < tokens.count; token++) {
			const start = tokens.start[token];
			const end = tokens.end[token];
			yield [`cut before token ${token}`, text.slice(0, start)];
			yield [`token ${token} deleted`, text.slice(0, start) + text.slice(end)];
			const inserted = INSERTED[token % INSERTED.length];
			yield [
				`"${inserted}" before token ${token}`,
				`${text.slice(0, start)}${inserted} ${text.slice(start)}`,
			];
		}
	}

	it("reads every input, cut anywhere, a token deleted or one inserted, without throwing and covering every token", () => {
		const failures: string[] = [];
		let checked = 0;
		for (const { name, text } of inputs) {
			for (const [change, variant] of variants(text)) {
				checked++;
				const problems = problemsReading(variant);
				if (problems.length > 0 && failures.length < 10) {
					failures.push(
						`${name}, ${change}: ${problems.slice(0, 2).join("; ")}`,
					);
				}
			}
		}
		expect(failures).toEqual([]);
		// Guards the test itself: the fixtures and cases were found.
		expect(checked).toBeGreaterThan(10_000);
	});
});

describe("readBodyAt", () => {
	const SOURCES = [
		[
			"public class Outer {",
			"\tstatic final Map<String, Integer> SIZES = new Map<String, Integer>{ 'å' => 1 };",
			"\tList<Account> rows = [SELECT Id, (SELECT Id FROM Contacts) FROM Account];",
			"\tInteger count { get { return rows.size(); } set; }",
			"\tvoid first(Integer p) { if (p > 0) { second(p - 1, 'ø'); } }",
			"\tclass Inner { String s = String.valueOf(1); void m() { Outer o; o.first(2); } }",
			"\tvoid broken( { first(",
			"\tInteger after = 3;",
			"}",
		].join("\n"),
		"trigger T on Account (before insert) { for (Account a : Trigger.new) { a.Name = 'x'; } }",
		"public class Cut { void m() { first(1 ; } Integer f = ",
	];

	/** Every node whose tokens span the offset, by kind, flags and tokens. */
	const around = (tree: SyntaxTree, offset: number) => {
		const { start, end } = tree.tokens;
		const nodes: string[] = [];
		for (let node = 0; node < tree.count; node++) {
			const { first, last } = {
				first: tree.first[node],
				last: tree.last[node],
			};
			const from =
				first < tree.tokens.count ? start[first] : Number.POSITIVE_INFINITY;
			const to = last >= first && last < tree.tokens.count ? end[last] : from;
			if (from <= offset && offset <= to) {
				nodes.push(
					`${NAMES[tree.kind[node]]} ${tree.flags[node]} ${first}-${last}`,
				);
			}
		}
		return nodes;
	};

	it("gives every node around each offset that readBodies gives", () => {
		for (const source of SOURCES) {
			const tokens = tokenize(source);
			const pairs = matchBrackets(tokens);
			const whole = readBodies(tokens, pairs);
			for (let offset = 0; offset <= source.length; offset++) {
				expect(
					around(readBodyAt(tokens, pairs, offset), offset),
					`${offset} in ${source}`,
				).toEqual(around(whole, offset));
			}
		}
	});

	it("reads only the member around the offset", () => {
		const tokens = tokenize(SOURCES[0]);
		const pairs = matchBrackets(tokens);
		const offset = SOURCES[0].indexOf("second(");
		expect(readBodyAt(tokens, pairs, offset).count).toBeLessThan(
			readBodies(tokens, pairs).count / 2,
		);
	});
});
