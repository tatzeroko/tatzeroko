import { SemanticWorkspace } from "@tatzeroko/core";
import { describe, expect, it } from "vitest";
import { ARTIFACTS, type BackendKind, loadBackend } from "../src";

/**
 * Completion and signature help from the store's position syntax, as the
 * language server asks them, against core's own reading of the same text:
 * the same answers where both read alike, and the store's where its tree
 * reads code core's body reader does not.
 */
const artifacts = process.env.TATZEROKO_ARTIFACTS ?? ARTIFACTS;

const LIBRARY = "/w/classes/Lib.cls";
const PROBE = "/w/classes/Probe.cls";
const LIBRARY_TEXT = `public class Lib {
	public static Lib make() { return new Lib(); }
	public Integer twice(Integer value) { return value * 2; }
	public Integer twice(Integer value, Integer times) { return value * times; }
	public String label;
}`;

describe.each<BackendKind>(["native", "wasm"])("the %s build", (kind) => {
	const backend = loadBackend(kind, artifacts);
	const workspace = new SemanticWorkspace();
	workspace.update(LIBRARY, LIBRARY_TEXT);

	/** Both readings' answers at `|` in a method body of `Probe`. */
	const answers = (body: string) => {
		const marked = `public class Probe {\n\tvoid m(Lib lib, Integer n) {\n\t\t${body}\n\t}\n}`;
		const offset = marked.indexOf("|");
		const text = marked.replace("|", "");
		workspace.update(PROBE, text);
		const documents = backend.createDocuments();
		try {
			documents.open(PROBE, 1, text);
			const syntax = documents.positionSyntax(PROBE, 1, offset);
			return {
				core: {
					completion: workspace.apexCompletion(PROBE, text, offset),
					help: workspace.signatureHelp(PROBE, text, offset),
				},
				store: {
					completion: workspace.apexCompletion(PROBE, text, offset, syntax),
					help: workspace.signatureHelp(PROBE, text, offset, syntax),
				},
			};
		} finally {
			documents.dispose();
		}
	};

	it.each([
		"lib.|",
		"lib.tw|",
		"lib.twice(|",
		"lib.twice(1, |);",
		"lib.twice(n, lib.twice(|), 2);",
		"Integer x = |",
		"Integer x = n|",
		"new Li|",
		"// lib.|",
		"String s = 'lib.|';",
		"List<Account> a = [SELECT Id FROM Account WHERE Id = :n|];",
		"List<Account> a = [SELECT Id FROM Account WHERE Id = :lib.|];",
	])("answers %s as core does", (body) => {
		const { core, store } = answers(body);
		expect(store).toEqual(core);
	});

	it("reads a member after a call's parentheses mid-expression, where core offers names", () => {
		// Renaming the call after the dot: `x = new T().|calculate(…)`.
		for (const body of [
			"Integer x = new Lib().|twice(1);",
			"if (Lib.make().|twice(n) > 0) {}",
		]) {
			const { core, store } = answers(body);
			expect(core.completion?.context, body).toBe("apex-name");
			expect(store.completion?.context, body).toBe("apex-member");
			expect(
				store.completion?.items.map(({ label }) => label),
				body,
			).toEqual(["label", "twice"]);
		}
	});

	it("gives no answer after a body's closing brace, where core offers names", () => {
		const marked = "public class Probe {\n\tvoid m() { }|\n\tvoid n() { }\n}";
		const offset = marked.indexOf("|");
		const text = marked.replace("|", "");
		workspace.update(PROBE, text);
		const documents = backend.createDocuments();
		try {
			documents.open(PROBE, 1, text);
			const syntax = documents.positionSyntax(PROBE, 1, offset);
			expect(workspace.apexCompletion(PROBE, text, offset)?.context).toBe(
				"apex-name",
			);
			expect(
				workspace.apexCompletion(PROBE, text, offset, syntax),
			).toBeUndefined();
		} finally {
			documents.dispose();
		}
	});
});
