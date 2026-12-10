import { spawn } from "node:child_process";
import { aliasPath, id15 } from "@tatzeroko/core";
import { withDeadline } from "./deadline";
import { SyncError } from "./errors";

/**
 * A session the Salesforce CLI holds for an alias. It lives only in the sync
 * process's memory: never logged, sent to the editor or written anywhere.
 */
export type OrgSession = {
	readonly instanceUrl: string;
	readonly accessToken: string;
	/** The org's 15-character ID, as the CLI's authorization records it. */
	readonly orgId: string;
};

/** What a CLI command printed and how it exited. */
export type CliOutput = {
	readonly code: number | null;
	readonly stdout: string;
};

/** Runs the Salesforce CLI with arguments; rejects when it cannot start. */
export type RunCli = (
	args: ReadonlyArray<string>,
	signal: AbortSignal,
) => Promise<CliOutput>;

/**
 * Most bytes read from the CLI's output. Its JSON for one org is about 1 kB;
 * anything far larger is not that answer.
 */
const MAX_CLI_OUTPUT = 1_048_576;

/**
 * How long one `sf org display` may take. A cold start of the CLI takes
 * seconds and a refresh asks the org; a CLI that waits for input or a
 * network that never answers is stopped here.
 */
export const CLI_TIMEOUT_MS = 120_000;

/**
 * Runs `sf` from the PATH, as a terminal would. On Windows it is `sf.cmd`,
 * which needs a shell; aliases are checked against a safe pattern first, and
 * no other argument comes from the user.
 */
export const runSalesforceCli: RunCli = (args, signal) =>
	new Promise((resolve, reject) => {
		const child = spawn("sf", [...args], {
			shell: process.platform === "win32",
			signal,
			stdio: ["ignore", "pipe", "ignore"],
			env: { ...process.env, SF_AUTOUPDATE_DISABLE: "true" },
			windowsHide: true,
		});
		let stdout = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			if (stdout.length < MAX_CLI_OUTPUT) {
				stdout += chunk;
			}
		});
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, stdout }));
	});

/**
 * The session the Salesforce CLI holds for an alias, by `sf org display`.
 * The CLI keeps the credentials and refreshes them; Tatzeroko never reads its
 * files. Only the alias given is used, never the CLI's default org.
 */
export async function readCliSession(
	alias: string,
	run: RunCli,
	signal: AbortSignal,
	timeoutMs: number = CLI_TIMEOUT_MS,
): Promise<OrgSession> {
	if (!aliasPath(alias)) {
		throw new SyncError("cli", `alias ${JSON.stringify(alias)} cannot be used`);
	}

	let output: CliOutput;
	const deadline = withDeadline(signal, timeoutMs);
	try {
		output = await run(
			["org", "display", "--target-org", alias, "--json"],
			deadline.signal,
		);
	} catch (error) {
		if (signal.aborted) {
			throw new SyncError("cancelled", "cancelled");
		}
		if (deadline.hasTimedOut()) {
			throw new SyncError(
				"timeout",
				`sf org display gave no answer in ${timeoutMs / 1000} s`,
			);
		}
		const code = (error as NodeJS.ErrnoException).code;
		throw new SyncError(
			"cli",
			code === "ENOENT"
				? "the Salesforce CLI (sf) was not found on the PATH"
				: `the Salesforce CLI could not run (${code ?? "unknown error"})`,
		);
	} finally {
		deadline.dispose();
	}

	let answer: unknown;
	try {
		answer = JSON.parse(output.stdout);
	} catch {
		throw new SyncError(
			"cli",
			`sf org display gave no JSON (exit ${output.code})`,
		);
	}
	const record = isRecord(answer) ? answer : {};
	const result = isRecord(record.result) ? record.result : undefined;
	if (record.status !== 0 || !result) {
		const name = typeof record.name === "string" ? record.name : "error";
		const message = typeof record.message === "string" ? record.message : "";
		// The CLI's own message is kept for the user, without anything it
		// might quote that looks like a credential (SyncError redacts).
		throw new SyncError(
			"auth",
			`sf org display --target-org ${alias}: ${name}${message ? `: ${message}` : ""}`,
		);
	}

	const orgId = id15(result.id);
	const { accessToken, instanceUrl } = result;
	if (
		!orgId ||
		typeof accessToken !== "string" ||
		accessToken === "" ||
		typeof instanceUrl !== "string"
	) {
		throw new SyncError(
			"cli",
			`sf org display --target-org ${alias}: no session`,
		);
	}
	return { instanceUrl, accessToken, orgId };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
