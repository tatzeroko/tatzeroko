import * as assert from "node:assert";
import * as vscode from "vscode";
import {
	OVERLOADS,
	openProbe,
	probeOverloads,
	readyStatus,
	signatureLabels,
} from "../apex-features";
import { poll } from "../support";

// Without Salesforce's extensions, Tatzeroko's signature help is the only one.
suite("Apex signature help, Salesforce's Apex extension absent", () => {
	test("reports the extension absent and lists a call's overloads", async () => {
		const status = await readyStatus();
		assert.match(
			status,
			/Apex: completion auto, signature help auto; Salesforce's Apex extension absent/,
		);
		const document = await openProbe();
		assert.deepStrictEqual(await probeOverloads(document), OVERLOADS);
		assert.deepStrictEqual(
			await signatureLabels(document, "text.toUpperCase("),
			[],
		);
	});

	test("follows tatzeroko.apex.signatureHelp without a reload", async () => {
		const document = await openProbe();
		const settings = vscode.workspace.getConfiguration("tatzeroko.apex");
		try {
			await settings.update(
				"signatureHelp",
				"off",
				vscode.ConfigurationTarget.Global,
			);
			assert.deepStrictEqual(
				await poll(
					() => signatureLabels(document, "CoverageProbe.twice("),
					(labels) => labels.length === 0,
					20000,
				),
				[],
			);
			assert.match(
				await vscode.commands.executeCommand<string>("tatzeroko.showStatus"),
				/signature help off/,
			);
		} finally {
			await settings.update(
				"signatureHelp",
				undefined,
				vscode.ConfigurationTarget.Global,
			);
		}
		assert.deepStrictEqual(await probeOverloads(document), OVERLOADS);
	});
});
