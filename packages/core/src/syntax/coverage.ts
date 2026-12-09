import { Clause, Flag, Syntax, type SyntaxTree } from "./tree";

const COMMA = 44;

/** A violation of the lossless invariants, for tests. */
export type CoverageProblem = {
	readonly node: number;
	readonly problem: string;
};

/**
 * Checks that the tree covers its tokens exactly once: every node lies
 * inside its parent, siblings are ordered and disjoint, and a block's
 * statements, a call's arguments and commas, a query's clauses and a SELECT's
 * items and commas tile their parent's inside with no token left over.
 */
export function checkCoverage(tree: SyntaxTree): CoverageProblem[] {
	const problems: CoverageProblem[] = [];
	const { tokens } = tree;
	for (let node = 0; node < tree.count; node++) {
		const parent = tree.parent[node];
		if (
			parent >= 0 &&
			(tree.first[node] < tree.first[parent] ||
				tree.last[node] > tree.last[parent])
		) {
			problems.push({ node, problem: "outside its parent" });
		}
		if (parent >= 0 && parent >= node) {
			problems.push({ node, problem: "not in pre-order" });
		}
	}
	for (let node = 0; node < tree.count; node++) {
		let previousLast = -1;
		let expected = -1;
		const kind = tree.kind[node];
		const isTiled =
			kind === Syntax.Block ||
			kind === Syntax.Call ||
			(kind === Syntax.New && tree.a[node] >= 0) ||
			kind === Syntax.Query ||
			(kind === Syntax.Clause && tree.a[node] === Clause.Select);
		if (kind === Syntax.Block || kind === Syntax.Query) {
			expected = tree.first[node] + 1;
		} else if (kind === Syntax.Call || kind === Syntax.New) {
			expected = tree.a[node] + 1;
		} else if (kind === Syntax.Clause) {
			expected = tree.first[node] + 1;
		}
		for (const child of tree.children(node)) {
			if (tree.first[child] <= previousLast) {
				problems.push({
					node: child,
					problem: "overlaps its previous sibling",
				});
			}
			if (tree.last[child] >= tree.first[child]) {
				previousLast = tree.last[child];
			}
			if (!isTiled) {
				continue;
			}
			const childKind = tree.kind[child];
			const isPart =
				kind === Syntax.Block ||
				((kind === Syntax.Call || kind === Syntax.New) &&
					(childKind === Syntax.Argument || childKind === Syntax.Error)) ||
				(kind === Syntax.Query &&
					(childKind === Syntax.Clause || childKind === Syntax.Error)) ||
				(kind === Syntax.Clause &&
					(childKind === Syntax.SelectItem || childKind === Syntax.Error));
			if (!isPart) {
				continue;
			}
			if (tree.first[child] !== expected) {
				problems.push({
					node: child,
					problem: `gap before it (expected token ${expected})`,
				});
			}
			expected = tree.last[child] + 1;
			const comma = tree.b[child];
			if (
				(childKind === Syntax.Argument || childKind === Syntax.SelectItem) &&
				comma >= 0
			) {
				if (comma !== expected || tokens.kind[comma] !== COMMA) {
					problems.push({ node: child, problem: "comma not right after it" });
				}
				expected = comma + 1;
			}
		}
		if (!isTiled) {
			continue;
		}
		// A closed group's last token is its closer, which no child covers.
		const end =
			tree.has(node, Flag.Unclosed) || kind === Syntax.Clause
				? tree.last[node] + 1
				: tree.last[node];
		if (expected !== end) {
			problems.push({
				node,
				problem: `inside not covered to its end (at ${expected}, end ${end})`,
			});
		}
	}
	return problems;
}
