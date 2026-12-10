import * as assert from "node:assert";
import * as path from "node:path";
import * as vscode from "vscode";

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

suite("Apex facts from the Rust build", () => {
	test("index the workspace through the addon the language server loads", async () => {
		const extension = vscode.extensions.getExtension(
			"tatzeroko.tatzeroko-vscode",
		);
		assert.ok(extension);
		await extension.activate();

		const status = await statusWhenReady();
		assert.match(status, /Server: ready/);
		// Not "TypeScript, as native failed": the addon loaded and extracted.
		assert.match(
			status,
			/Apex facts: native \(\d+ threads?\) \(experimental\)/,
		);
		assert.match(status, /Files: .*\d+ apex/);
	});

	test("answer go to definition from what the addon extracted", async () => {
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
