import type * as vscode from "vscode";
import {
	ErrorCodes,
	LSPErrorCodes,
	ResponseError,
	State,
} from "vscode-languageclient/node";

/**
 * Failures in normal use: the server stopped or restarting, a request
 * cancelled, or text changed while it was answered. The language client
 * treats these as expected too.
 */
const EXPECTED_ERROR_CODES: ReadonlySet<number> = new Set([
	ErrorCodes.ConnectionInactive,
	ErrorCodes.PendingResponseRejected,
	LSPErrorCodes.RequestCancelled,
	LSPErrorCodes.ServerCancelled,
	LSPErrorCodes.ContentModified,
]);

/** The part of the language client that helper requests use. */
export type HelperClient = {
	readonly state: State;
	sendRequest<R>(method: string, params: unknown): Promise<R>;
};

/** The server's requests that correct TypeScript 7's answers. */
export type HelperRequests = {
	/**
	 * The server's answer, or null when there is none, so that TypeScript 7's
	 * own answer stands.
	 */
	readonly send: <T>(method: string, params: unknown) => Promise<T | null>;
};

/**
 * Sends helper requests. A failure while the client is not running, or one
 * of {@link EXPECTED_ERROR_CODES}, passes silently; any other is logged once
 * for each method and kind of failure, as one may repeat on every keystroke.
 */
export const createHelperRequests = (
	client: HelperClient,
	output: Pick<vscode.OutputChannel, "appendLine">,
): HelperRequests => {
	const loggedFailures = new Set<string>();

	return {
		send: async <T>(method: string, params: unknown) => {
			try {
				return await client.sendRequest<T>(method, params);
			} catch (error) {
				const isExpected =
					client.state !== State.Running ||
					(error instanceof ResponseError &&
						EXPECTED_ERROR_CODES.has(error.code));
				const kind =
					error instanceof ResponseError
						? `error ${error.code}`
						: error instanceof Error
							? error.name
							: typeof error;
				const failure = `${method}: ${kind}`;
				if (!isExpected && !loggedFailures.has(failure)) {
					loggedFailures.add(failure);
					const reason = error instanceof Error ? error.message : String(error);
					output.appendLine(
						`[tatzeroko] ${failure}: ${reason}. TypeScript 7's own answer was kept; later failures of this kind are not logged.`,
					);
				}

				return null;
			}
		},
	};
};
