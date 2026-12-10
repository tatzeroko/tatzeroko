import * as vscode from "vscode";
import type { LanguageClient } from "vscode-languageclient/node";
import { decorateApexFeatureSettings } from "./apex-features";
import { decorateConnectedSchemas } from "./connected";
import { createLanguageClient, resolveServerModule } from "./language-client";
import {
	activateNativeTypeScript,
	decorateNativeTypeScript,
	decorateTypeScriptSwitch,
	describeTypeScriptMode,
	findNativeTypeScriptPath,
	usesNativeTypeScript,
} from "./native-typescript";
import { decorateOrgSync } from "./org-sync";
import { decorateStatus } from "./status";
import { decorateTypings, type TypingsState } from "./typings";

/*
 * Kept at module level because VS Code calls `deactivate` without the context
 * that `activate` received: this is how it reaches what activation started.
 */
let client: LanguageClient | undefined;
let output: vscode.OutputChannel | undefined;

/**
 * Starts the language server and connects it to the editor's TypeScript: the
 * plugin through VS Code's TypeScript extension, or TypeScript 7's middleware.
 * Every handler is registered before the client starts.
 */
export async function activate(context: vscode.ExtensionContext) {
	output = vscode.window.createOutputChannel("Tatzeroko");
	output.appendLine("[tatzeroko] activating extension");

	// Before TypeScript 7 is activated: a missing server fails activation first.
	const serverModule = resolveServerModule(context);
	// Read once: the mode chosen here holds until the window reloads.
	const wasNativeAtActivation = usesNativeTypeScript();
	const nativeTypeScript = await activateNativeTypeScript();
	client = createLanguageClient(
		serverModule,
		{
			isScriptNavigationEnabled: wasNativeAtActivation && !nativeTypeScript,
			nativeTypeScriptPath: nativeTypeScript
				? findNativeTypeScriptPath()
				: undefined,
		},
		context.asAbsolutePath("artifacts"),
	);

	const typings: TypingsState = { projects: [] };
	decorateTypings(client, output, typings);
	if (nativeTypeScript) {
		decorateNativeTypeScript(
			nativeTypeScript,
			client,
			typings,
			output,
			context.subscriptions,
		);
	}
	decorateTypeScriptSwitch(wasNativeAtActivation, context.subscriptions);
	decorateApexFeatureSettings(client, context.subscriptions);
	decorateConnectedSchemas(client, context, output);
	decorateOrgSync(context, output);
	decorateStatus(context, client, output, () =>
		describeTypeScriptMode(nativeTypeScript, wasNativeAtActivation),
	);

	try {
		await client.start();
	} catch (error) {
		// The editor and its TypeScript work without the server; say why
		// Tatzeroko's answers are missing rather than fail silently.
		output.appendLine(`[tatzeroko] language server failed to start: ${error}`);
		void vscode.window.showErrorMessage(
			"Tatzeroko's language server failed to start. See the Tatzeroko output for details.",
		);
	}
}

/** Stops the server, and waits for it, so that VS Code does not kill it mid-shutdown. */
export async function deactivate(): Promise<void> {
	try {
		// Rejects when the client never started; there is nothing to stop then.
		await client?.stop();
	} catch {
		// Nothing left to release.
	} finally {
		client = undefined;
		output?.dispose();
	}
}
