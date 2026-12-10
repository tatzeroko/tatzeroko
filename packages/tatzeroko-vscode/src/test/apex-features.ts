import * as assert from "node:assert";
import * as path from "node:path";
import * as vscode from "vscode";
import { poll } from "./support";

// Shared by the suites that check Apex signature help in each state of
// Salesforce's Apex extension: absent, disabled, enabled, and answering.

const root = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";

/** The fixture class whose calls the checks ask about. */
export const openProbe = async (): Promise<vscode.TextDocument> => {
	const document = await vscode.workspace.openTextDocument(
		path.join(root(), "force-app/main/default/classes/CoverageProbe.cls"),
	);
	await vscode.window.showTextDocument(document);
	return document;
};

/** Every signature label VS Code collects after `after`, from every provider. */
export const signatureLabels = async (
	document: vscode.TextDocument,
	after: string,
	trigger = "(",
): Promise<string[]> => {
	const offset = document.getText().indexOf(after);
	assert.ok(offset >= 0, `${after} is not in ${document.fileName}`);
	const help = await vscode.commands.executeCommand<vscode.SignatureHelp>(
		"vscode.executeSignatureHelpProvider",
		document.uri,
		document.positionAt(offset + after.length),
		trigger,
	);
	return (help?.signatures ?? []).map(({ label }) => label);
};

/** The status report once the server is ready. */
export const readyStatus = async (): Promise<string> => {
	await vscode.extensions
		.getExtension("tatzeroko.tatzeroko-vscode")
		?.activate();
	const status = await poll(
		async () =>
			await vscode.commands.executeCommand<string>("tatzeroko.showStatus"),
		(text) => /Server: ready/.test(text),
		120000,
	);
	assert.match(status, /Server: ready/);
	return status;
};

export const OVERLOADS = [
	"Integer twice(Integer value)",
	"Integer twice(Integer value, Integer times)",
];

/** Tatzeroko's signature help on the probe's overloaded call, once indexed. */
export const probeOverloads = async (
	document: vscode.TextDocument,
): Promise<string[]> =>
	poll(
		() => signatureLabels(document, "CoverageProbe.twice("),
		(labels) => labels.length > 0,
		60000,
	);
