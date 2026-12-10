import * as assert from "node:assert";
import * as vscode from "vscode";
import { completionLabels, openProbe, probeSoql } from "../apex-features";
import { poll } from "../support";

// Without Salesforce's extensions: SOQL completion is Tatzeroko's alone.
suite("Apex SOQL completion, Salesforce's Apex extension absent", () => {
	test("completes the query's objects and fields, and constructor fields", async () => {
		const document = await openProbe();
		const { objects, fields } = await probeSoql(document);
		assert.ok(objects.includes("Probe__c"), objects.join(", "));
		assert.ok(fields.includes("Score__c"), fields.join(", "));
		// Contact has no metadata in the fixture: nothing is invented for it.
		assert.deepStrictEqual(
			await completionLabels(document, "new Contact("),
			[],
		);
	});

	test("follows tatzeroko.apex.completion without a reload", async () => {
		const document = await openProbe();
		const settings = vscode.workspace.getConfiguration("tatzeroko.apex");
		try {
			await settings.update(
				"completion",
				"off",
				vscode.ConfigurationTarget.Global,
			);
			assert.deepStrictEqual(
				await poll(
					() => completionLabels(document, "WHERE "),
					(labels) => !labels.includes("Score__c"),
					20000,
				),
				[],
			);
		} finally {
			await settings.update(
				"completion",
				undefined,
				vscode.ConfigurationTarget.Global,
			);
		}
		assert.ok((await probeSoql(document)).fields.includes("Score__c"));
	});
});
