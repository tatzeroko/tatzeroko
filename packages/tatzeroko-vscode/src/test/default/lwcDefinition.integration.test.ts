import * as assert from "node:assert";
import * as path from "node:path";
import * as vscode from "vscode";
import { poll } from "../support";

type Answer = vscode.Location | vscode.LocationLink;

// Without Salesforce's extensions nobody else answers: the place must be the
// member's declaration, and the name within it must be selected.
suite("LWC attribute definition", () => {
	test("leads to the @api member's declaration and selects its name", async function () {
		this.timeout(120000);
		const root = process.env.TZ_TEST_WORKSPACE;
		if (!root) {
			throw new Error("TZ_TEST_WORKSPACE is not set");
		}
		const extension = vscode.extensions.getExtension(
			"tatzeroko.tatzeroko-vscode",
		);
		assert.ok(extension);
		await extension.activate();

		const uri = vscode.Uri.file(
			path.join(
				root,
				"force-app/main/default/lwc/contactList/contactList.html",
			),
		);
		const template = await vscode.workspace.openTextDocument(uri);
		await vscode.window.showTextDocument(template);
		const position = template.positionAt(
			template.getText().indexOf("contact-id=") + 1,
		);
		const answers = await poll(
			async () =>
				(await vscode.commands.executeCommand<Answer[]>(
					"vscode.executeDefinitionProvider",
					uri,
					position,
				)) ?? [],
			(list) => list.length > 0,
		);

		assert.strictEqual(answers.length, 1, `${answers.length} places`);
		const [answer] = answers;
		assert.ok("targetUri" in answer, "a LocationLink carries both ranges");
		const card = await vscode.workspace.openTextDocument(answer.targetUri);
		assert.strictEqual(
			card.getText(answer.targetRange),
			"@api contactId;",
			card.getText(answer.targetRange),
		);
		assert.strictEqual(
			card.getText(answer.targetSelectionRange ?? answer.targetRange),
			"contactId",
		);
	});
});
