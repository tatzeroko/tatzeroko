import * as assert from "node:assert";
import {
	ErrorCodes,
	LSPErrorCodes,
	ResponseError,
	State,
} from "vscode-languageclient/node";
import {
	createHelperRequests,
	type HelperClient,
} from "../../native-typescript/helper-requests";

/** A client whose requests fail with `failures`, in order, then answer. */
const fakeClient = (
	failures: unknown[],
	state = State.Running,
): HelperClient => ({
	state,
	sendRequest: async <R>(): Promise<R> => {
		const failure = failures.shift();
		if (failure !== undefined) {
			throw failure;
		}
		// The tests ask only for strings.
		return "answer" as R;
	},
});

suite("TypeScript 7 helper requests", () => {
	test("log an unexpected failure once per method and kind", async () => {
		const lines: string[] = [];
		const helpers = createHelperRequests(
			fakeClient([
				new ResponseError(
					ErrorCodes.InternalError,
					"Request failed: the index broke",
				),
				new ResponseError(ErrorCodes.InternalError, "Request failed: again"),
				new TypeError("bad answer"),
				new ResponseError(ErrorCodes.InternalError, "Request failed: here too"),
			]),
			{ appendLine: (line) => lines.push(line) },
		);

		assert.strictEqual(await helpers.send("tatzeroko/script", {}), null);
		assert.strictEqual(await helpers.send("tatzeroko/script", {}), null);
		assert.strictEqual(await helpers.send("tatzeroko/script", {}), null);
		assert.strictEqual(await helpers.send("tatzeroko/diagnostics", {}), null);
		assert.strictEqual(await helpers.send("tatzeroko/script", {}), "answer");

		assert.deepStrictEqual(lines, [
			"[tatzeroko] tatzeroko/script: error -32603: Request failed: the index broke. TypeScript 7's own answer was kept; later failures of this kind are not logged.",
			"[tatzeroko] tatzeroko/script: TypeError: bad answer. TypeScript 7's own answer was kept; later failures of this kind are not logged.",
			"[tatzeroko] tatzeroko/diagnostics: error -32603: Request failed: here too. TypeScript 7's own answer was kept; later failures of this kind are not logged.",
		]);
	});

	test("pass expected failures, and those while the server is not running, silently", async () => {
		const lines: string[] = [];
		const output = { appendLine: (line: string) => lines.push(line) };
		const expected = [
			ErrorCodes.ConnectionInactive,
			ErrorCodes.PendingResponseRejected,
			LSPErrorCodes.RequestCancelled,
			LSPErrorCodes.ServerCancelled,
			LSPErrorCodes.ContentModified,
		].map((code) => new ResponseError(code, "expected"));
		const running = createHelperRequests(fakeClient(expected), output);
		for (let i = 0; i < expected.length; i++) {
			assert.strictEqual(await running.send("tatzeroko/script", {}), null);
		}
		const starting = createHelperRequests(
			fakeClient([new Error("server failed to start")], State.Starting),
			output,
		);
		assert.strictEqual(await starting.send("tatzeroko/script", {}), null);

		assert.deepStrictEqual(lines, []);
	});
});
