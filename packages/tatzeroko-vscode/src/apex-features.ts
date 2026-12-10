import * as vscode from "vscode";
import type { LanguageClient } from "vscode-languageclient/node";

/** Salesforce's Apex extension, which runs its Apex language server. */
const SALESFORCE_APEX_ID = "salesforce.salesforcedx-vscode-apex";

/**
 * The Apex feature settings and what the server needs to apply `auto`, as
 * the server reads them from its options and `tatzeroko/settings`.
 *
 * Salesforce's Apex extension counts as present when VS Code lists it, which
 * it does once installed and enabled: `vscode.extensions.all` holds only
 * extensions known to this extension host, and changes when one is enabled
 * or disabled. Whether its Java server actually started is not visible
 * through any documented API, and is not guessed.
 */
export const readApexFeatureSettings = () => {
	const settings = vscode.workspace.getConfiguration("tatzeroko.apex");
	return {
		apexCompletion: settings.get<string>("completion", "auto"),
		apexSignatureHelp: settings.get<string>("signatureHelp", "auto"),
		salesforceApex: vscode.extensions.getExtension(SALESFORCE_APEX_ID)
			? "present"
			: "absent",
	};
};

/**
 * Sends the settings again whenever they, or the installed and enabled
 * extensions, change, so the server's next answer follows without a reload.
 */
export const decorateApexFeatureSettings = (
	client: LanguageClient,
	subscriptions: vscode.Disposable[],
): void => {
	const send = () => {
		if (client.isRunning()) {
			void client.sendNotification(
				"tatzeroko/settings",
				readApexFeatureSettings(),
			);
		}
	};
	subscriptions.push(
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration("tatzeroko.apex")) {
				send();
			}
		}),
		vscode.extensions.onDidChange(send),
	);
};
