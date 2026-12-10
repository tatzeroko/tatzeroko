import * as assert from "node:assert";
import * as vscode from "vscode";
import {
	completionLabels,
	memberLabels,
	openNestedProbe,
	openProbe,
	probeSoql,
} from "../apex-features";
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

	test("follows relationship paths and subqueries in unsaved edits", async () => {
		const document = await openProbe();
		await probeSoql(document);
		const query =
			"List<Probe__c> kids = [SELECT Parent__r.Parent__r. , (SELECT  FROM Children__r) FROM Probe__c WHERE Id IN (SELECT Parent__c FROM  )];\n";
		const editor = await vscode.window.showTextDocument(document);
		const anchor = document.getText().indexOf("\t\tContact person");
		await editor.edit((edit) =>
			edit.insert(document.positionAt(anchor), `\t\t${query}`),
		);
		try {
			// Two steps along a lookup: the parent's fields and its lookup again.
			assert.deepStrictEqual(
				await completionLabels(document, "Parent__r.Parent__r."),
				["Parent__c", "Parent__r", "Score__c"],
			);
			// A relationship subquery: the child relationship, then the child's fields.
			assert.deepStrictEqual(
				await completionLabels(document, "(SELECT  FROM "),
				["Children__r"],
			);
			assert.deepStrictEqual(await completionLabels(document, "(SELECT "), [
				"Parent__c",
				"Parent__r",
				"Score__c",
			]);
			// A semi-join takes an object, not a relationship.
			assert.ok(
				(await completionLabels(document, "SELECT Parent__c FROM ")).includes(
					"Probe__c",
				),
			);
		} finally {
			await vscode.commands.executeCommand("workbench.action.files.revert");
		}
	});

	test("completes Apex members and names, and nothing for platform types", async () => {
		const document = await openProbe();
		const members = await memberLabels(document, "CoverageProbe.", "twice");
		assert.deepStrictEqual(
			members.filter((label) => ["run", "twice"].includes(label)),
			["run", "twice"],
		);
		// One item for both overloads.
		assert.strictEqual(members.filter((label) => label === "twice").length, 1);
		// String's methods are platform members: not modelled, not offered.
		assert.deepStrictEqual(await completionLabels(document, "text."), []);
		const nested = await openNestedProbe();
		assert.ok(
			(await memberLabels(nested, "MpUserHelper.", "go")).includes("go"),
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
