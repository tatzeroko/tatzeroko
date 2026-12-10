import * as path from "node:path";
import * as vscode from "vscode";
import type { LanguageClient } from "vscode-languageclient/node";

const BINDINGS_SETTING = "experimental.orgBindings";
const RELOAD_COMMAND = "tatzeroko.reloadOrgSchemas";
/** The scheme of read-only org documents, as core's `ORG_DOCUMENT_SCHEME`. */
const ORG_DOCUMENT_SCHEME = "tatzeroko-org";

/** A project bound to an org by a Salesforce CLI alias, as the server takes it. */
type OrgBinding = { readonly project: string; readonly alias: string };

/**
 * Where org schema snapshots are cached: the extension's global storage,
 * never the workspace. A sync process writes there; the server only reads.
 */
export const connectedCacheRoot = (context: vscode.ExtensionContext): string =>
	path.join(context.globalStorageUri.fsPath, "connected");

/**
 * The bindings of every workspace folder's `tatzeroko.experimental.orgBindings`:
 * a project folder, relative to its workspace folder, to an alias. A folder
 * outside its workspace folder, or a value that is not text, is left out, and
 * reported.
 */
export const readOrgBindings = (
	log: (message: string) => void,
): OrgBinding[] => {
	const bindings: OrgBinding[] = [];
	for (const folder of vscode.workspace.workspaceFolders ?? []) {
		const configured = vscode.workspace
			.getConfiguration("tatzeroko", folder.uri)
			.get<Record<string, unknown>>(BINDINGS_SETTING, {});
		for (const [relative, alias] of Object.entries(configured ?? {})) {
			const root = folder.uri.fsPath;
			const project = path.resolve(root, relative);
			const isInside =
				project === root || project.startsWith(`${root}${path.sep}`);
			if (typeof alias !== "string" || alias === "" || !isInside) {
				log(
					`[tatzeroko] ignored org binding ${JSON.stringify(relative)} in ${folder.name}: it needs a folder inside the workspace folder and an alias`,
				);
				continue;
			}
			bindings.push({ project, alias });
		}
	}
	return bindings;
};

/**
 * Sends the cache folder and the org bindings to the server once it runs,
 * whenever the bindings or the workspace folders change, and on the reload
 * command, which a sync also triggers. Nothing here contacts an org or reads
 * Salesforce credentials.
 *
 * Also serves the read-only `tatzeroko-org:` documents that definitions of
 * org-only fields open, with the text the server rendered from the
 * generation that answered. Nothing is written to the workspace or the cache.
 */
export const decorateConnectedSchemas = (
	client: LanguageClient,
	context: vscode.ExtensionContext,
	output: vscode.OutputChannel,
): void => {
	const send = () => {
		if (client.isRunning()) {
			void client.sendNotification("tatzeroko/connected", {
				cacheRoot: connectedCacheRoot(context),
				bindings: readOrgBindings((message) => output.appendLine(message)),
			});
		}
	};
	context.subscriptions.push(
		client.onDidChangeState(send),
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration(`tatzeroko.${BINDINGS_SETTING}`)) {
				send();
			}
		}),
		vscode.workspace.onDidChangeWorkspaceFolders(send),
		vscode.commands.registerCommand(RELOAD_COMMAND, send),
		vscode.workspace.registerTextDocumentContentProvider(ORG_DOCUMENT_SCHEME, {
			provideTextDocumentContent: async (uri) => {
				const text = client.isRunning()
					? await client.sendRequest<string | null>("tatzeroko/orgDocument", {
							uri: uri.toString(true),
						})
					: null;
				if (text === null) {
					throw new Error(
						"Tatzeroko no longer holds the org schema generation this document showed. Go to the definition again.",
					);
				}
				return text;
			},
		}),
	);
};
