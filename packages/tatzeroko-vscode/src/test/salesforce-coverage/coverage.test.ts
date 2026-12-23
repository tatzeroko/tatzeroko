import * as assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { poll } from "../support";
import {
	classFile,
	positionAfter,
	root,
	STARTUP_MS,
	salesforceClient,
	waitForSalesforce,
} from "./salesforce";

// A measurement, run only by name (`salesforce-coverage`, and
// `salesforce-coverage-symbols` with Salesforce's document symbols enabled):
// which completions and signatures Salesforce's pinned Apex server offers at
// fixed positions. Tatzeroko does offer Apex completion and signature help,
// but this suite's settings turn both off (`tatzeroko.apex.completion` and
// `tatzeroko.apex.signatureHelp` set to `off`), and word-based suggestions
// too, so every Apex item recorded is Salesforce's. Each probe prints one
// `C0 {json}` line. The run fails if that server never answers, or if an
// environment check in navigation.test.ts fails: the wrong document symbol
// setting for the suite, or Salesforce's setting or client not found.
// navigation.test.ts measures the navigation features beside these.

const PROBE = classFile("CoverageProbe");
const NESTED = path.join(root, "multi/user/src/classes/MpProbe.cls");

type Probe = {
	readonly name: string;
	readonly file: string;
	/** Text the cursor follows: the probe's position is at its end. */
	readonly after: string;
	readonly kind: "completion" | "signature";
	readonly trigger?: string;
	/** Labels whose presence is recorded. */
	readonly expect: ReadonlyArray<string>;
};

const PROBES: ReadonlyArray<Probe> = [
	{
		name: "static members of a workspace class",
		file: PROBE,
		after: "ContactController.",
		kind: "completion",
		trigger: ".",
		expect: ["search"],
	},
	{
		name: "overloads of a workspace method",
		file: PROBE,
		after: "CoverageProbe.",
		kind: "completion",
		trigger: ".",
		expect: ["twice", "run"],
	},
	{
		name: "members of a platform type",
		file: PROBE,
		after: "text.",
		kind: "completion",
		trigger: ".",
		expect: ["toUpperCase", "length"],
	},
	{
		name: "locals and parameters at a statement start",
		file: PROBE,
		after: "\t\tcounter = c",
		kind: "completion",
		expect: ["counter", "text"],
	},
	{
		name: "fields in a SELECT list",
		file: PROBE,
		after: "[SELECT ",
		kind: "completion",
		expect: ["Score__c", "Id", "Name"],
	},
	{
		name: "object after FROM",
		file: PROBE,
		after: "FROM ",
		kind: "completion",
		expect: ["Probe__c", "Contact"],
	},
	{
		name: "fields in WHERE",
		file: PROBE,
		after: "WHERE ",
		kind: "completion",
		expect: ["Score__c"],
	},
	{
		name: "fields in an SObject constructor",
		file: PROBE,
		after: "new Contact(",
		kind: "completion",
		expect: ["LastName", "FirstName"],
	},
	{
		name: "members in a nested project",
		file: NESTED,
		after: "MpUserHelper.",
		kind: "completion",
		trigger: ".",
		expect: ["go"],
	},
	{
		name: "signature of a workspace method",
		file: PROBE,
		after: "ContactController.search(",
		kind: "signature",
		trigger: "(",
		expect: ["search"],
	},
	{
		name: "overloaded signature, second argument",
		file: PROBE,
		after: "CoverageProbe.twice(counter, ",
		kind: "signature",
		trigger: ",",
		expect: ["twice"],
	},
	{
		name: "signature of a platform method",
		file: PROBE,
		after: "text.toUpperCase(",
		kind: "signature",
		trigger: "(",
		expect: ["toUpperCase"],
	},
	{
		name: "signature in a nested project",
		file: NESTED,
		after: "MpUserHelper.go(",
		kind: "signature",
		trigger: "(",
		expect: ["go"],
	},
];

async function measure(probe: Probe) {
	const document = await vscode.workspace.openTextDocument(probe.file);
	await vscode.window.showTextDocument(document);
	const position = positionAfter(document, probe.after);
	if (probe.kind === "completion") {
		const list = await vscode.commands.executeCommand<vscode.CompletionList>(
			"vscode.executeCompletionItemProvider",
			document.uri,
			position,
			probe.trigger,
		);
		const labels = (list?.items ?? []).map(({ label }) =>
			typeof label === "string" ? label : label.label,
		);
		const kinds: Record<string, number> = {};
		for (const item of list?.items ?? []) {
			const kind =
				item.kind === undefined ? "none" : vscode.CompletionItemKind[item.kind];
			kinds[kind] = (kinds[kind] ?? 0) + 1;
		}
		const bare = labels.map((label) => label.replace(/\(.*$/, ""));
		return {
			items: labels.length,
			kinds,
			found: probe.expect.filter((label) => bare.includes(label)),
			missing: probe.expect.filter((label) => !bare.includes(label)),
			sample: labels.slice(0, 12),
		};
	}
	const help = await vscode.commands.executeCommand<vscode.SignatureHelp>(
		"vscode.executeSignatureHelpProvider",
		document.uri,
		position,
		probe.trigger,
	);
	const signatures = (help?.signatures ?? []).map(({ label }) => label);
	return {
		signatures,
		activeSignature: help?.activeSignature,
		activeParameter: help?.activeParameter,
		found: probe.expect.filter((name) =>
			signatures.some((s) => s.includes(name)),
		),
	};
}

suite("Salesforce's Apex completion and signature help (measurement)", () => {
	suiteSetup(async function () {
		this.timeout(STARTUP_MS + 60_000);
		const document = await vscode.workspace.openTextDocument(PROBE);
		await vscode.window.showTextDocument(document);
		const ready = await waitForSalesforce(document);
		console.log(`C0 ready ${JSON.stringify(ready)}`);
	});

	test("records each probe", async function () {
		this.timeout(PROBES.length * 30_000);
		const versions = vscode.extensions.all
			.filter(({ id }) => /^salesforce\./i.test(id))
			.map(({ id, packageJSON }) => `${id}@${packageJSON.version}`);
		console.log(
			`C0 versions ${JSON.stringify({ vscode: vscode.version, versions })}`,
		);
		for (const probe of PROBES) {
			const result = await measure(probe);
			console.log(
				`C0 probe ${JSON.stringify({ name: probe.name, kind: probe.kind, ...result })}`,
			);
		}
	});

	// Projects usually hold SObject classes generated from an org (`SFDX:
	// Refresh SObject Definitions`), which Salesforce's server reads. One such
	// class, in the generated form, is written into this run's copy of the
	// workspace, and the server restarted through its own command.
	test("records SOQL and constructor probes with a generated SObject class", async function () {
		this.timeout(STARTUP_MS + 120_000);
		const generated = path.join(root, ".sfdx/tools/sobjects/customObjects");
		fs.mkdirSync(generated, { recursive: true });
		fs.writeFileSync(
			path.join(generated, "Probe__c.cls"),
			[
				"// This file is generated as an Apex representation of the",
				"//     corresponding sObject and its fields.",
				"global class Probe__c {",
				"    global Id Id;",
				"    global String Name;",
				"    global Decimal Score__c;",
				"}",
				"",
			].join("\n"),
		);
		const restart = (await vscode.commands.getCommands(true)).filter((id) =>
			/apex.*restart|restart.*apex/i.test(id),
		);
		console.log(`C0 restart-commands ${JSON.stringify(restart)}`);
		assert.ok(
			restart.length > 0,
			"no command restarts Salesforce's Apex server",
		);
		// From the command palette it asks how to restart, in a quick pick no
		// test can answer; from the status bar it follows
		// `languageServer.restartBehavior`, `restart` in this suite's settings.
		// That only keeps the test from hanging. Whether a restart happened is
		// recorded below from Salesforce's client instance (an undocumented
		// export); whether the restarted server read the generated class is
		// what `sawScore` shows, and nothing here asserts either.
		const before = salesforceClient();
		await vscode.commands.executeCommand(restart[0], "statusBar");

		const soql = PROBES.filter(({ name }) =>
			/SELECT|FROM|WHERE|constructor/.test(name),
		);
		const started = Date.now();
		const first = await poll(
			() => measure(soql[0]),
			(result) => "found" in result && result.found.includes("Score__c"),
			STARTUP_MS,
		);
		const after = salesforceClient();
		console.log(
			`C0 restarted ${JSON.stringify({ hadClient: before !== undefined, hasClient: after !== undefined, clientReplaced: after !== undefined && after !== before })}`,
		);
		console.log(
			`C0 generated-ready ${JSON.stringify({ ms: Date.now() - started, sawScore: "found" in first && first.found.includes("Score__c") })}`,
		);
		for (const probe of soql) {
			const result = await measure(probe);
			console.log(
				`C0 probe-generated ${JSON.stringify({ name: probe.name, kind: probe.kind, ...result })}`,
			);
		}
	});
});
