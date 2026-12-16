import * as assert from "node:assert";
import * as path from "node:path";
import * as vscode from "vscode";

// The WebAssembly build chosen (test-fixtures/user/rust-wasm): what platforms
// without a native build run. With --vsix of the universal VSIX, the build
// is the one the extension ships for them.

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

/** Types `text` at `offset` a character at a time, as incremental changes. */
const typeAt = async (
	editor: vscode.TextEditor,
	offset: number,
	text: string,
) => {
	for (const [index, character] of [...text].entries()) {
		const position = editor.document.positionAt(offset + index);
		assert.ok(await editor.edit((edit) => edit.insert(position, character)));
	}
};

suite("Apex facts from the WebAssembly build", () => {
	test("index the workspace through the WebAssembly build the language server loads", async () => {
		const extension = vscode.extensions.getExtension(
			"tatzeroko.tatzeroko-vscode",
		);
		assert.ok(extension);
		await extension.activate();

		const status = await statusWhenReady();
		assert.match(status, /Server: ready/);
		// Not "TypeScript, as native failed": the addon loaded and extracted.
		assert.match(status, /Apex facts: wasm \(1 thread\) \(experimental\)\n/);
		assert.match(status, /Files: .*\d+ apex/);
	});

	test("answer go to definition from what WebAssembly extracted", async () => {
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

	test("keep an edited document parsed in WebAssembly and answer from its changes", async () => {
		const [folder] = vscode.workspace.workspaceFolders ?? [];
		assert.ok(folder);
		const caller = vscode.Uri.file(
			path.join(
				folder.uri.fsPath,
				"force-app/main/default/classes/ContactCaller.cls",
			),
		);
		const editor = await vscode.window.showTextDocument(caller);
		const { document } = editor;

		// A method, then a call to it.
		const end = document.getText().lastIndexOf("}");
		await typeAt(editor, end, "\tstatic Integer count() { return 1; }\n");
		const body = document.getText().indexOf("return ContactController");
		await typeAt(editor, body, "Integer n = count();\n\t\t");

		const text = document.getText();
		const definitions = await vscode.commands.executeCommand<
			ReadonlyArray<vscode.Location | vscode.LocationLink>
		>(
			"vscode.executeDefinitionProvider",
			caller,
			document.positionAt(text.indexOf("count();")),
		);
		const targets = definitions.map((definition) =>
			"targetUri" in definition
				? {
						uri: definition.targetUri,
						range: definition.targetSelectionRange ?? definition.targetRange,
					}
				: { uri: definition.uri, range: definition.range },
		);
		assert.deepStrictEqual(
			targets.map(({ uri, range }) => [
				uri.fsPath,
				document.offsetAt(range.start),
			]),
			[[caller.fsPath, text.indexOf("count() {")]],
		);

		const status = await vscode.commands.executeCommand<string>(
			"tatzeroko.showStatus",
		);
		assert.match(status, /Open Apex documents kept parsed: 1\b/);

		await vscode.commands.executeCommand("workbench.action.files.revert");
		await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
	});

	test("complete from the syntax of the edited document's tree", async () => {
		const [folder] = vscode.workspace.workspaceFolders ?? [];
		assert.ok(folder);
		const caller = vscode.Uri.file(
			path.join(
				folder.uri.fsPath,
				"force-app/main/default/classes/ContactCaller.cls",
			),
		);
		const editor = await vscode.window.showTextDocument(caller);
		const { document } = editor;
		const end = document.getText().lastIndexOf("}");
		await typeAt(editor, end, "\tInteger tally() { return 1; }\n");
		const body = document.getText().indexOf("return ContactController");
		await typeAt(
			editor,
			body,
			"Integer k = new ContactCaller().tally();\n\t\t",
		);

		// A member access mid-expression, where core's own reading of the
		// text sees a statement and would offer every Apex name.
		const after = "new ContactCaller().";
		const offset = document.getText().indexOf(after) + after.length;
		const list = await vscode.commands.executeCommand<vscode.CompletionList>(
			"vscode.executeCompletionItemProvider",
			caller,
			document.positionAt(offset),
		);
		const labels = (list?.items ?? [])
			.filter(({ kind }) => kind !== vscode.CompletionItemKind.Text)
			.map(({ label }) => (typeof label === "string" ? label : label.label));
		assert.ok(labels.includes("tally"), `labels: ${labels.join(", ")}`);
		assert.ok(
			!labels.includes("ContactController"),
			`labels: ${labels.join(", ")}`,
		);

		await vscode.commands.executeCommand("workbench.action.files.revert");
		await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
	});
});
