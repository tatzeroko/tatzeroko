import * as vscode from "vscode";
import type { LanguageClient } from "vscode-languageclient/node";

/** Salesforce's Apex extension, which runs its Apex language server. */
const SALESFORCE_APEX_ID = "salesforce.salesforcedx-vscode-apex";

/**
 * The second Apex language server the Salesforce Extension Pack installs.
 * Its server gives an outline whatever any setting of the Apex extension
 * says.
 */
const SALESFORCE_APEX_LANGUAGE_SERVER_ID =
	"salesforce.apex-language-server-extension";

/** Salesforce's Apex settings, and the one that turns its outline on. */
const SALESFORCE_APEX_SECTION = "salesforcedx-vscode-apex";
const SALESFORCE_DOCUMENT_SYMBOLS = "advanced.capabilities.documentSymbols";

/**
 * The Apex feature settings and what the server needs to apply `auto`, as
 * the server reads them from its options and `tatzeroko/settings`.
 *
 * A Salesforce extension counts as present when VS Code lists it, which
 * it does once installed and enabled: `vscode.extensions.all` holds only
 * extensions known to this extension host, and changes when one is enabled
 * or disabled. Whether its Java server actually started is not visible
 * through any documented API, and is not guessed.
 *
 * Salesforce's outline counts as enabled only when its setting is exactly
 * `enabled`: its default `disabled`, any other value, and no such setting
 * in another version leave the outline to Tatzeroko in `auto`. Salesforce
 * reads the setting when its server starts, so after a change the two can
 * disagree until that server restarts; the setting's description gives the
 * way out.
 */
export const readApexFeatureSettings = () => {
	const settings = vscode.workspace.getConfiguration("tatzeroko.apex");
	const salesforceDocumentSymbols = vscode.workspace
		.getConfiguration(SALESFORCE_APEX_SECTION)
		.get<unknown>(SALESFORCE_DOCUMENT_SYMBOLS);
	return {
		apexCompletion: settings.get<string>("completion", "auto"),
		apexSignatureHelp: settings.get<string>("signatureHelp", "auto"),
		apexDocumentSymbols: settings.get<string>("documentSymbols", "auto"),
		salesforceApex: vscode.extensions.getExtension(SALESFORCE_APEX_ID)
			? "present"
			: "absent",
		salesforceDocumentSymbols:
			salesforceDocumentSymbols === "enabled" ? "enabled" : "disabled",
		salesforceApexLanguageServer: vscode.extensions.getExtension(
			SALESFORCE_APEX_LANGUAGE_SERVER_ID,
		)
			? "present"
			: "absent",
	};
};

/**
 * Sends the settings again whenever they, Salesforce's outline setting, or
 * the installed and enabled extensions change, so the server's next answer
 * follows without a reload.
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
			if (
				event.affectsConfiguration("tatzeroko.apex") ||
				event.affectsConfiguration(
					`${SALESFORCE_APEX_SECTION}.${SALESFORCE_DOCUMENT_SYMBOLS}`,
				)
			) {
				send();
			}
		}),
		vscode.extensions.onDidChange(send),
	);
};
