import ts from "typescript";
import { describe, expect, it } from "vitest";
import { renderApexDocBlock } from "../src/apex/apex-doc";

/** What TypeScript shows on hover for a declaration with this JSDoc. */
const readByTypeScript = (jsDoc: string) => {
	const fileName = "/apex.d.ts";
	const text = `${jsDoc}export default function load(params: object): void;\nload;`;
	const service = ts.createLanguageService({
		getScriptFileNames: () => [fileName],
		getScriptVersion: () => "1",
		getScriptSnapshot: (name) =>
			name === fileName ? ts.ScriptSnapshot.fromString(text) : undefined,
		getCurrentDirectory: () => "/",
		getCompilationSettings: () => ({ noLib: true }),
		getDefaultLibFileName: () => "lib.d.ts",
		fileExists: (name) => name === fileName,
		readFile: (name) => (name === fileName ? text : undefined),
	});
	const info = service.getQuickInfoAtPosition(
		fileName,
		text.lastIndexOf("load;"),
	);

	return {
		documentation: ts.displayPartsToString(info?.documentation),
		tags: (info?.tags ?? []).map((tag) =>
			`@${tag.name} ${ts.displayPartsToString(tag.text)}`.trim(),
		),
	};
};

const render = (...lines: string[]) =>
	renderApexDocBlock(
		["/**", ...lines.map((line) => ` * ${line}`), " */"].join("\n"),
	);

describe("ApexDoc as JSDoc", () => {
	it("keeps the paragraphs and line breaks of a description", () => {
		expect(
			render(
				"Loads the records.",
				"",
				"",
				"Two rules apply:",
				"- active only",
				"- newest first",
				"@param recordId the record",
				"  and its children",
			),
		).toBe(
			[
				"/**",
				" * Loads the records.",
				" *",
				" * Two rules apply:",
				" * - active only",
				" * - newest first",
				" * @param params - The parameters for this call.",
				" * @param params.recordId - the record",
				" * and its children",
				" */\n",
			].join("\n"),
		);
	});

	it("reads @description as the description", () => {
		expect(
			render(
				"@description Returns the records",
				"for the given id.",
				"@return A list of records",
			),
		).toBe(
			[
				"/**",
				" * Returns the records",
				" * for the given id.",
				" * @param params - The parameters for this call.",
				" * @return A list of records",
				" */\n",
			].join("\n"),
		);
	});

	it("gives @throws its own tag rather than the parameter's text", () => {
		expect(
			render(
				"@param amount - the amount",
				"@throws AuraHandledException when the amount is negative",
				"@exception QueryException when nothing matches",
			),
		).toBe(
			[
				"/**",
				" * @param params - The parameters for this call.",
				" * @param params.amount - the amount",
				" * @throws AuraHandledException when the amount is negative",
				" * @throws QueryException when nothing matches",
				" */\n",
			].join("\n"),
		);
	});

	it("keeps an @example's code and indentation, after @return", () => {
		expect(
			render(
				"@return the logs",
				"@example",
				"```apex",
				"@isTest",
				"static void loads() {",
				"    List<Log__c> logs = LogController.getLogs(id);",
				"}",
				"```",
				"@see LogController",
			),
		).toBe(
			[
				"/**",
				" * @param params - The parameters for this call.",
				" * @return the logs",
				" * @example",
				" * ```apex",
				" * `@isTest`",
				" * static void loads() {",
				" *     List<Log__c> logs = LogController.getLogs(id);",
				" * }",
				" * ```",
				" * @see LogController",
				" */\n",
			].join("\n"),
		);
	});

	it("drops other tags with their text, and keeps annotations as code", () => {
		expect(
			render(
				"Use from",
				"@AuraEnabled methods only.",
				"@author Someone",
				"  on a team",
				"@group-content /docs/logs.html",
				"@param - no name",
				"@return the first",
				"@return a second",
				"@param params - The search.",
				"  Filters apply.",
			),
		).toBe(
			[
				"/**",
				" * Use from",
				" * `@AuraEnabled` methods only.",
				" * @param params - The search.",
				" * Filters apply.",
				" * @return the first",
				" */\n",
			].join("\n"),
		);
	});

	it("reads CRLF line ends, @deprecated, and other-case tags as text", () => {
		expect(
			renderApexDocBlock(
				"/**\r\n * Loads.\r\n * @Param x the x\r\n * @deprecated Use load2.\r\n */",
			),
		).toBe(
			[
				"/**",
				" * Loads.",
				" * `@Param` x the x",
				" * @param params - The parameters for this call.",
				" * @deprecated Use load2.",
				" */\n",
			].join("\n"),
		);
	});

	it("is read by TypeScript as written", () => {
		const jsDoc = render(
			"@description Loads the records.",
			"",
			"From @AuraEnabled methods:",
			"@AuraEnabled(cacheable=true) only.",
			"@param recordId the record, as from @wire",
			"@throws AuraHandledException when not found",
			"@return the logs",
			"@example",
			"```apex",
			"@isTest",
			"static void loads() {}",
			"```",
			"@see LogController",
			"@author Someone",
		);

		expect(readByTypeScript(jsDoc)).toEqual({
			documentation:
				"Loads the records.\n\nFrom `@AuraEnabled` methods:\n`@AuraEnabled(cacheable=true)` only.",
			tags: [
				"@param params - The parameters for this call.",
				"@param params.recordId - the record, as from `@wire`",
				"@return the logs",
				"@throws AuraHandledException when not found",
				"@example ```apex\n`@isTest`\nstatic void loads() {}\n```",
				"@see LogController",
			],
		});
	});

	it("is empty without a comment, and reads one-line and banner comments", () => {
		expect(renderApexDocBlock(undefined)).toBe("");
		expect(
			renderApexDocBlock(
				"/*************\n * @description Saves it.\n *************/",
			),
		).toBe(
			[
				"/**",
				" * Saves it.",
				" * @param params - The parameters for this call.",
				" */\n",
			].join("\n"),
		);
		expect(renderApexDocBlock("/** Saves it. */")).toBe(
			[
				"/**",
				" * Saves it.",
				" * @param params - The parameters for this call.",
				" */\n",
			].join("\n"),
		);
	});
});
