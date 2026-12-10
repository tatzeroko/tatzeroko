import * as assert from "node:assert";
import * as path from "node:path";
import * as vscode from "vscode";

// The native backend chosen where the extension has no addon: the universal
// VSIX, which VS Code installs on platforms without their own, or a missing
// binary. The server must say so and index with TypeScript, answering as
// it always does.

/** The status report once the first scan is done. */
const statusWhenReady = async (): Promise<string> => {
	let text = "";
	for (let i = 0; i < 60 && !/Server: ready/.test(text); i++) {
		text = await vscode.commands.executeCommand<string>("tatzeroko.showStatus");
		if (!/Server: ready/.test(text)) {
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
	}
	return text;
};

suite("Apex facts without the addon", () => {
	test("report that the native build cannot load, and index with TypeScript", async () => {
		const extension = vscode.extensions.getExtension(
			"tatzeroko.tatzeroko-vscode",
		);
		assert.ok(extension);
		await extension.activate();

		const status = await statusWhenReady();
		assert.match(status, /Server: ready/);
		assert.match(
			status,
			/Apex facts: TypeScript, as native failed: cannot load/,
		);
		assert.match(status, /Files: .*\d+ apex/);
	});

	test("answer go to definition as TypeScript indexed it", async () => {
		const [folder] = vscode.workspace.workspaceFolders ?? [];
		assert.ok(folder);
		const caller = vscode.Uri.file(
			path.join(
				folder.uri.fsPath,
				"force-app/main/default/classes/ContactCaller.cls",
			),
		);
		const document = await vscode.workspace.openTextDocument(caller);
		const offset = document.getText().indexOf("search(");
		assert.ok(
			offset >= 0,
			"the fixture's ContactCaller calls ContactController.search",
		);
		const definitions = await vscode.commands.executeCommand<
			ReadonlyArray<vscode.Location | vscode.LocationLink>
		>("vscode.executeDefinitionProvider", caller, document.positionAt(offset));
		const targets = definitions.map((definition) =>
			"targetUri" in definition ? definition.targetUri : definition.uri,
		);
		assert.ok(
			targets.some((uri) => uri.fsPath.endsWith("ContactController.cls")),
			`definitions: ${targets.map((uri) => uri.fsPath).join(", ")}`,
		);
	});
});
