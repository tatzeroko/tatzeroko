import { describe, expect, it } from "vitest";
import { renderApexDocBlock } from "../src/apex/apex-doc";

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

	it("keeps an @example's code, indentation and annotations, after @return", () => {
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
				" * @isTest",
				" * static void loads() {",
				" *     List<Log__c> logs = LogController.getLogs(id);",
				" * }",
				" * ```",
				" * @see LogController",
				" */\n",
			].join("\n"),
		);
	});

	it("drops other tags with their text, and keeps annotations in the text", () => {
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
				" * @AuraEnabled methods only.",
				" * @param params - The search.",
				" * Filters apply.",
				" * @return the first",
				" */\n",
			].join("\n"),
		);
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
