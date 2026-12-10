import * as assert from "node:assert";
import * as vscode from "vscode";
import {
	OVERLOADS,
	openProbe,
	probeOverloads,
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
});
