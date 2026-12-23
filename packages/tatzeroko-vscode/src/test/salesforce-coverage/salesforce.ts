import * as assert from "node:assert";
import * as path from "node:path";
import * as vscode from "vscode";
import { hoverText, poll } from "../support";

// Shared by the salesforce-coverage measurements.

export const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";
export const classFile = (name: string) =>
	path.join(root, "force-app/main/default/classes", `${name}.cls`);

/** How long Salesforce's Apex server (Java) may take to answer first. */
export const STARTUP_MS = 240_000;

export const SALESFORCE_APEX = "salesforce.salesforcedx-vscode-apex";

export const positionAfter = (document: vscode.TextDocument, text: string) => {
	const offset = document.getText().indexOf(text);
	assert.ok(offset >= 0, `${text} is not in ${document.fileName}`);
	return document.positionAt(offset + text.length);
};

/**
 * Waits until Salesforce's Apex server gives a hover on a class name.
 * Tatzeroko gives no hover on an Apex class, so a hover is Salesforce's.
 */
export async function waitForSalesforce(
	document: vscode.TextDocument,
): Promise<{ ms: number; hover: string }> {
	const started = Date.now();
	const hover = hoverText(
		await poll(
			async () =>
				(await vscode.commands.executeCommand<vscode.Hover[]>(
					"vscode.executeHoverProvider",
					document.uri,
					positionAfter(document, "ContactController"),
				)) ?? [],
			(list) => hoverText(list).trim() !== "",
			STARTUP_MS,
		),
	);
	assert.ok(hover.trim() !== "", "Salesforce's Apex server never answered");
	return { ms: Date.now() - started, hover: hover.slice(0, 60) };
}

/**
 * Salesforce's Apex language client, reached through the extension's
 * exports (`languageClientManager`). They are not a documented API: the
 * measurements use them only to tell Jorje's own answers from the client's.
 */
export type RawClient = {
	readonly initializeResult?: {
		readonly capabilities?: Record<string, unknown>;
	};
	readonly code2ProtocolConverter?: { asUri(uri: vscode.Uri): string };
	sendRequest(method: string, params: unknown): Promise<unknown>;
};

export const salesforceClient = (): RawClient | undefined => {
	const api: unknown = vscode.extensions.getExtension(SALESFORCE_APEX)?.exports;
	const manager = (
		api as
			| { languageClientManager?: { getClientInstance?(): unknown } }
			| undefined
	)?.languageClientManager;
	const client = manager?.getClientInstance?.();
	return client && typeof client === "object"
		? (client as RawClient)
		: undefined;
};
