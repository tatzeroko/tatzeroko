import * as assert from "node:assert";
import * as vscode from "vscode";
import {
	OVERLOADS,
	openProbe,
	probeOverloads,
	probeSoql,
	readyStatus,
} from "../apex-features";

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
});
