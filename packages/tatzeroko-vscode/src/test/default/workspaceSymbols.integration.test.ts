import * as assert from "node:assert";
import * as vscode from "vscode";
import {
	apexSymbolLines,
	navigationProbe,
	readyStatus,
	SIDES_SYMBOLS,
	workspaceSymbols,
} from "../apex-features";
import { poll } from "../support";

// Without Salesforce's extensions, Tatzeroko's are the only Apex symbols.
suite("Apex workspace symbols, Salesforce's Apex extension absent", () => {
	test("finds members by name, each with its container and file", async function () {
		this.timeout(120_000);
		await readyStatus();
		const symbols = await poll(
			() => workspaceSymbols("sides"),
			(answer) => apexSymbolLines(answer).length > 0,
			60_000,
		);
		assert.deepStrictEqual(apexSymbolLines(symbols), SIDES_SYMBOLS);
		for (const symbol of symbols) {
			if (symbol.location.uri.fsPath.endsWith(".cls")) {
				// Through `Uri`, which spells a Windows drive letter one way.
				assert.strictEqual(
					symbol.location.uri.fsPath,
					vscode.Uri.file(navigationProbe()).fsPath,
				);
			}
		}
	});

	test("finds a nested type by its word starts", async function () {
		this.timeout(60_000);
		const lines = apexSymbolLines(await workspaceSymbols("NaPr"));
		assert.ok(
			lines.includes("Class NavigationProbe NavigationProbe.cls"),
			lines.join("\n"),
		);
		const square = apexSymbolLines(await workspaceSymbols("Square"));
		assert.ok(
			square.includes("Class NavigationProbe.Square NavigationProbe.cls"),
			square.join("\n"),
		);
	});

	// Every project of the workspace, nested ones and those no dependency
	// reaches included: the query is asked from no file.
	test("lists the types of every project", async function () {
		this.timeout(60_000);
		const lines = apexSymbolLines(await workspaceSymbols("Mp")).filter((line) =>
			line.startsWith("Class "),
		);
		assert.deepStrictEqual(lines, [
			"Class MpGuess MpGuess.cls",
			"Class MpProbe MpProbe.cls",
			"Class MpUse MpUse.cls",
			"Class MpUserHelper MpUserHelper.cls",
			"Class MpUtil MpUtil.cls",
		]);
	});

	test("follows an edit in the editor", async function () {
		this.timeout(60_000);
		const document = await vscode.workspace.openTextDocument(navigationProbe());
		const editor = await vscode.window.showTextDocument(document);
		const end = document.lineAt(document.lineCount - 1).range.end;
		const added = "\npublic class TypedInEditorProbe {}\n";
		try {
			await editor.edit((edit) => edit.insert(end, added));
			const lines = await poll(
				async () => apexSymbolLines(await workspaceSymbols("TypedInEditor")),
				(answer) => answer.length > 0,
				20_000,
			);
			assert.deepStrictEqual(lines, [
				"Class TypedInEditorProbe NavigationProbe.cls",
			]);
		} finally {
			await vscode.commands.executeCommand("workbench.action.files.revert");
		}
		assert.deepStrictEqual(
			await poll(
				async () => apexSymbolLines(await workspaceSymbols("TypedInEditor")),
				(answer) => answer.length === 0,
				20_000,
			),
			[],
		);
	});
});
