import * as assert from "node:assert";
import * as vscode from "vscode";
import {
	apexSymbolLines,
	documentSymbolStatus,
	documentSymbols,
	NAVIGATION_OUTLINE,
	navigationProbe,
	OVERLOADS,
	openProbe,
	outlineLines,
	probeOverloads,
	probeSoql,
	readyStatus,
	SIDES_SYMBOLS,
	workspaceSymbols,
} from "../apex-features";
import { poll } from "../support";

// With Salesforce's Apex extension installed and enabled: VS Code lists it,
// so auto applies, and signature help, which that extension does not offer
// (the salesforce-coverage suite), is Tatzeroko's.
suite("Apex signature help, Salesforce's Apex extension enabled", () => {
	test("reports the extension present and lists a call's overloads once", async function () {
		this.timeout(180000);
		assert.ok(
			vscode.extensions.getExtension("salesforce.salesforcedx-vscode-apex"),
		);
		assert.match(await readyStatus(), /Salesforce's Apex extension present/);
		assert.deepStrictEqual(await probeOverloads(await openProbe()), OVERLOADS);
	});

	test("completes SOQL objects and fields beside Salesforce's extension", async function () {
		this.timeout(120000);
		const { objects, fields } = await probeSoql(await openProbe());
		assert.ok(objects.includes("Probe__c"), objects.join(", "));
		assert.ok(fields.includes("Score__c"), fields.join(", "));
	});

	// Salesforce's outline setting is `disabled` by default: its client
	// answers null, which adds nothing to VS Code's merged outline, so auto
	// answers and the outline is Tatzeroko's, once.
	test("gives Tatzeroko's outline once while Salesforce's is disabled", async function () {
		this.timeout(120000);
		const document = await vscode.workspace.openTextDocument(navigationProbe());
		await vscode.window.showTextDocument(document);
		const symbols = await poll(
			() => documentSymbols(document),
			(answer) => answer.length > 0,
			60000,
		);
		assert.deepStrictEqual(outlineLines(symbols), NAVIGATION_OUTLINE);
		const status = await documentSymbolStatus();
		assert.strictEqual(status.mode, "auto");
		assert.strictEqual(status.salesforce, "disabled");
	});

	// Salesforce's Apex server advertises no workspace symbols (the
	// salesforce-coverage suite), so Tatzeroko's are the Apex ones, once.
	test("gives Tatzeroko's workspace symbols, once", async function () {
		this.timeout(120000);
		const symbols = await poll(
			() => workspaceSymbols("sides"),
			(answer) => apexSymbolLines(answer).length > 0,
			60000,
		);
		assert.deepStrictEqual(apexSymbolLines(symbols), SIDES_SYMBOLS);
	});
});
