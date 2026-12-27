import * as assert from "node:assert";
import * as vscode from "vscode";
import {
	documentSymbolStatus,
	documentSymbols,
	navigationProbe,
	outlineLines,
	readyStatus,
} from "../apex-features";
import { poll } from "../support";

// Salesforce Extension Pack also installs `apex-language-server-extension`,
// whose server gives an outline whatever the Apex extension's setting says.
suite("Apex outline beside Salesforce's Apex language server", () => {
	test("is Salesforce's alone, once", async function () {
		this.timeout(240000);
		assert.ok(
			vscode.extensions.getExtension(
				"salesforce.apex-language-server-extension",
			),
		);
		assert.match(await readyStatus(), /Salesforce's Apex extension present/);
		const document = await vscode.workspace.openTextDocument(navigationProbe());
		await vscode.window.showTextDocument(document);

		// Salesforce's server starts after ours answers: wait for its outline,
		// whose methods carry their return types, which Tatzeroko's do not.
		const lines = await poll(
			async () => outlineLines(await documentSymbols(document)),
			(answer) => answer.some((line) => line.includes("start() : Integer")),
			120000,
		);

		assert.deepStrictEqual(
			lines.filter((line) => line.startsWith("Class NavigationProbe")),
			["Class NavigationProbe"],
		);
		assert.ok(lines.includes("  Method start() : Integer"), lines.join("\n"));
		const status = await documentSymbolStatus();
		assert.strictEqual(status.mode, "auto");
		assert.strictEqual(status.registration, "not registered");
	});
});
