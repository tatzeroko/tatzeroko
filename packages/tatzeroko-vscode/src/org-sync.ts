import { fork } from "node:child_process";
import * as vscode from "vscode";
import { connectedCacheRoot, readOrgBindings } from "./connected";

const SYNC_COMMAND = "tatzeroko.syncOrgSchemas";
const RELOAD_COMMAND = "tatzeroko.reloadOrgSchemas";
const OBJECTS_SETTING = "experimental.orgSchemaObjects";
/** How long a cancelled sync may take to stop before it is killed. */
const CANCEL_GRACE_MS = 5_000;

/** See SyncResult in the language server's `org-sync`. */
type SyncResult = {
	readonly state:
		| "complete"
		| "incomplete"
		| "unchanged"
		| "busy"
		| "failed"
		| "cancelled";
	readonly requests?: number;
	readonly orgId?: string;
	readonly userId?: string;
	readonly objects?: number;
	readonly missingObjects?: ReadonlyArray<string>;
	readonly error?: { readonly kind: string; readonly message: string };
	readonly keptPrevious?: boolean;
};

/** See SyncMessage in the language server's `org-sync`. */
type SyncMessage =
	| {
			readonly kind: "progress";
			readonly phase: string;
			readonly done?: number;
			readonly total?: number;
	  }
	| { readonly kind: "result"; readonly result: SyncResult };

/** The sync process's script in the installed language server package. */
const resolveSyncModule = (): string =>
	require.resolve("@tatzeroko/language-server/org-sync");

/**
 * Registers `Tatzeroko: Sync Org Schemas`: for each alias bound in
 * `tatzeroko.experimental.orgBindings`, a separate process asks the
 * Salesforce CLI for the alias's session and describes the org's objects
 * into the cache. Only this command contacts an org. The language server
 * reads the result when the command reloads it.
 *
 * The command returns the results, one per alias, for tests and scripts.
 */
export const decorateOrgSync = (
	context: vscode.ExtensionContext,
	output: vscode.OutputChannel,
): void => {
	context.subscriptions.push(
		vscode.commands.registerCommand(SYNC_COMMAND, async () => {
			const log = (message: string) => output.appendLine(message);
			const aliases = [
				...new Set(readOrgBindings(log).map(({ alias }) => alias)),
			];
			if (aliases.length === 0) {
				void vscode.window.showInformationMessage(
					"Tatzeroko: bind a project to a Salesforce CLI alias in tatzeroko.experimental.orgBindings first.",
				);
				return [];
			}

			const results: Array<{ alias: string; result: SyncResult }> = [];
			for (const alias of aliases) {
				let result = await syncWithProgress(context, alias, false, log);
				if (result.error?.kind === "identity" && result.orgId) {
					const choice = await vscode.window.showWarningMessage(
						`Tatzeroko: alias ${alias} now names org ${result.orgId} and user ${result.userId}, not the ones it was bound to. Bind it to them and sync?`,
						{ modal: true },
						"Bind and Sync",
					);
					if (choice === "Bind and Sync") {
						result = await syncWithProgress(context, alias, true, log);
					}
				}
				results.push({ alias, result });
				report(alias, result, log);
				if (result.state === "cancelled") {
					break;
				}
			}

			await vscode.commands.executeCommand(RELOAD_COMMAND);
			return results;
		}),
	);
};

/** Runs one sync process for an alias under a cancellable notification. */
const syncWithProgress = (
	context: vscode.ExtensionContext,
	alias: string,
	rebind: boolean,
	log: (message: string) => void,
): Thenable<SyncResult> =>
	vscode.window.withProgress(
		{
			location: vscode.ProgressLocation.Notification,
			title: `Tatzeroko: syncing the org schema of ${alias}`,
			cancellable: true,
		},
		(progress, token) =>
			new Promise<SyncResult>((resolve) => {
				const objects = vscode.workspace
					.getConfiguration("tatzeroko")
					.get<string[]>(OBJECTS_SETTING, []);
				const child = fork(resolveSyncModule(), [], {
					stdio: ["ignore", "ignore", "ignore", "ipc"],
				});
				let result: SyncResult | undefined;
				let reported = 0;

				child.on("message", (message: SyncMessage) => {
					if (message.kind === "result") {
						result = message.result;
					} else if (message.phase === "describe" && message.total) {
						const done = message.done ?? 0;
						progress.report({
							message: `${done} of ${message.total} objects`,
							increment: ((done - reported) / message.total) * 100,
						});
						reported = done;
					}
				});
				child.on("error", (error) => {
					log(`[tatzeroko] sync process: ${error.message}`);
				});
				child.on("exit", (code) => {
					resolve(
						result ?? {
							state: "failed",
							error: {
								kind: "internal",
								message: `the sync process ended (exit ${code}) without a result`,
							},
						},
					);
				});
				token.onCancellationRequested(() => {
					child.send({ kind: "cancel" });
					setTimeout(() => child.kill(), CANCEL_GRACE_MS).unref();
				});

				child.send({
					kind: "start",
					request: {
						cacheRoot: connectedCacheRoot(context),
						alias,
						...(rebind ? { rebind: true } : {}),
						...(objects.length > 0 ? { objects } : {}),
					},
				});
			}),
	);

/** Logs a sync's outcome and tells the user about anything but success. */
const report = (
	alias: string,
	result: SyncResult,
	log: (message: string) => void,
): void => {
	const requests =
		result.requests === undefined ? "" : `, ${result.requests} requests`;
	switch (result.state) {
		case "complete":
		case "unchanged":
			log(
				`[tatzeroko] org schema of ${alias}: ${result.state}, ${result.objects} objects${requests}`,
			);
			return;
		case "incomplete": {
			const missing = result.missingObjects ?? [];
			log(
				`[tatzeroko] org schema of ${alias}: ${result.objects} objects; not described: ${missing.join(", ")}${requests}`,
			);
			void vscode.window.showWarningMessage(
				`Tatzeroko: the org schema of ${alias} is incomplete: ${missing.length} objects could not be described. See the Tatzeroko output.`,
			);
			return;
		}
		case "busy":
			log(
				`[tatzeroko] org schema of ${alias}: another window is syncing it; its result will be used`,
			);
			return;
		case "cancelled":
			log(
				`[tatzeroko] org schema of ${alias}: cancelled; the snapshot in use is unchanged`,
			);
			return;
		case "failed": {
			const kept = result.keptPrevious
				? "; the snapshot in use is unchanged"
				: "";
			log(
				`[tatzeroko] org schema of ${alias} failed (${result.error?.kind}): ${result.error?.message}${kept}${requests}`,
			);
			void vscode.window.showErrorMessage(
				`Tatzeroko: syncing the org schema of ${alias} failed: ${result.error?.message}`,
			);
			return;
		}
	}
};
