import { redact } from "./errors";
import { runSalesforceCli } from "./session";
import {
	type SyncProgress,
	type SyncRequest,
	type SyncResult,
	syncSchema,
} from "./sync";

export type { SyncProgress, SyncRequest, SyncResult } from "./sync";

/** Messages an editor sends a sync process it forked. */
export type SyncCommand =
	| { readonly kind: "start"; readonly request: SyncRequest }
	| { readonly kind: "cancel" };

/** Messages a sync process sends back; `result` is the last. */
export type SyncMessage =
	| ({ readonly kind: "progress" } & SyncProgress)
	| { readonly kind: "result"; readonly result: SyncResult };

/**
 * Runs one sync in this process, which exists for it alone: the editor forks
 * it on the user's command, so the language server never contacts an org.
 *
 * Forked with an IPC channel, it waits for a `start` message, reports
 * progress and the result as messages, and stops on `cancel`. Run from a
 * terminal, it takes `--cache-root`, `--alias`, `--rebind` and `--object`,
 * and prints the result as JSON. Either way, SIGINT and SIGTERM cancel it.
 */
export function runSyncProcess(): void {
	const controller = new AbortController();
	const cancel = () => controller.abort();
	process.once("SIGINT", cancel);
	process.once("SIGTERM", cancel);

	const send = process.send?.bind(process);
	if (!send) {
		void runFromArguments(controller.signal);
		return;
	}

	process.on("message", (command: SyncCommand) => {
		if (command?.kind === "cancel") {
			cancel();
			return;
		}
		if (command?.kind !== "start") {
			return;
		}
		void run(command.request, controller.signal, (progress) =>
			send({ kind: "progress", ...progress } satisfies SyncMessage),
		).then((result) => {
			send({ kind: "result", result } satisfies SyncMessage, () =>
				process.disconnect?.(),
			);
		});
	});
	// The editor closing the channel cancels the sync, as closing it would.
	process.once("disconnect", cancel);
}

/**
 * The request a command line gives, or undefined when it is not one. Read by
 * hand: `util.parseArgs` is missing from the oldest Node the server supports.
 */
function requestFromArguments(
	args: ReadonlyArray<string>,
): SyncRequest | undefined {
	let cacheRoot: string | undefined;
	let alias: string | undefined;
	let rebind = false;
	const objects: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const value = args[i + 1];
		switch (args[i]) {
			case "--rebind":
				rebind = true;
				continue;
			case "--cache-root":
				cacheRoot = value;
				break;
			case "--alias":
				alias = value;
				break;
			case "--object":
				if (value !== undefined) {
					objects.push(value);
				}
				break;
			default:
				return undefined;
		}
		if (value === undefined) {
			return undefined;
		}
		i++;
	}
	if (!cacheRoot || !alias) {
		return undefined;
	}
	return {
		cacheRoot,
		alias,
		...(rebind ? { rebind: true } : {}),
		...(objects.length > 0 ? { objects } : {}),
	};
}

async function runFromArguments(signal: AbortSignal): Promise<void> {
	const request = requestFromArguments(process.argv.slice(2));
	if (!request) {
		process.stderr.write(
			"usage: tatzeroko-org-sync --cache-root <folder> --alias <alias> [--rebind] [--object <Name>]...\n",
		);
		process.exitCode = 2;
		return;
	}
	const result = await run(request, signal, (progress) =>
		process.stderr.write(`${JSON.stringify(progress)}\n`),
	);
	process.stdout.write(`${JSON.stringify(result)}\n`);
	process.exitCode = result.state === "failed" ? 1 : 0;
}

/** Runs a sync; a defect is reported as a failure rather than thrown. */
async function run(
	request: SyncRequest,
	signal: AbortSignal,
	onProgress: (progress: SyncProgress) => void,
): Promise<SyncResult> {
	try {
		return await syncSchema(request, {
			run: runSalesforceCli,
			fetch: globalThis.fetch,
			signal,
			onProgress,
		});
	} catch (error) {
		return {
			state: "failed",
			error: {
				kind: "internal",
				message: redact(`internal error: ${(error as Error).message}`),
			},
		};
	}
}
