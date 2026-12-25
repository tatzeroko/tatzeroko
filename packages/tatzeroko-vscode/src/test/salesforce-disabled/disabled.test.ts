import * as assert from "node:assert";
import * as vscode from "vscode";
import {
	apexSymbolLines,
	documentSymbols,
	MEASURE_CALLS,
	memberLabels,
	NAVIGATION_OUTLINE,
	navigationProbe,
	OVERLOADS,
	openProbe,
	outlineLines,
	probeCallHierarchy,
	probeImplementations,
	probeOverloads,
	probeTypeHierarchy,
	readyStatus,
	SHAPE_IMPLEMENTATIONS,
	SIDES_SYMBOLS,
	SQUARE_HIERARCHY,
	workspaceSymbols,
} from "../apex-features";
import { poll } from "../support";

// Salesforce's Apex extension installed, then disabled at launch
// (`--disable-extension`): VS Code's documented API does not list a disabled
// extension, so it counts as absent, and Tatzeroko answers.
suite("Apex signature help, Salesforce's Apex extension disabled", () => {
	test("VS Code does not list the disabled extension, and Tatzeroko answers", async () => {
		assert.strictEqual(
			vscode.extensions.getExtension("salesforce.salesforcedx-vscode-apex"),
			undefined,
		);
		// Its dependencies are installed and still listed.
		assert.ok(
			vscode.extensions.getExtension("salesforce.salesforcedx-vscode-core"),
		);
		assert.match(await readyStatus(), /Salesforce's Apex extension absent/);
		const probe = await openProbe();
		assert.deepStrictEqual(await probeOverloads(probe), OVERLOADS);
		// Apex members too: with the extension disabled, nobody else gives them.
		assert.ok(
			(await memberLabels(probe, "CoverageProbe.", "twice")).includes("run"),
		);
	});

	test("gives Tatzeroko's outline, the extension being absent to VS Code", async () => {
		const document = await vscode.workspace.openTextDocument(navigationProbe());
		await vscode.window.showTextDocument(document);
		const symbols = await poll(
			() => documentSymbols(document),
			(answer) => answer.length > 0,
			60000,
		);
		assert.deepStrictEqual(outlineLines(symbols), NAVIGATION_OUTLINE);
	});

	test("gives Tatzeroko's workspace symbols", async () => {
		const symbols = await poll(
			() => workspaceSymbols("sides"),
			(answer) => apexSymbolLines(answer).length > 0,
			60000,
		);
		assert.deepStrictEqual(apexSymbolLines(symbols), SIDES_SYMBOLS);
	});

	test("gives Tatzeroko's type hierarchy and implementations", async function () {
		this.timeout(120000);
		assert.deepStrictEqual(
			await probeTypeHierarchy("Square extends"),
			SQUARE_HIERARCHY,
		);
		assert.deepStrictEqual(
			await probeImplementations("Shape {"),
			SHAPE_IMPLEMENTATIONS,
		);
	});

	test("gives Tatzeroko's outgoing and incoming calls", async function () {
		this.timeout(120000);
		assert.deepStrictEqual(await probeCallHierarchy("measure("), MEASURE_CALLS);
	});
});
