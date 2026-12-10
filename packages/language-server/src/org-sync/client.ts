import { withDeadline } from "./deadline";
import { classifyResponse, redact, SyncError } from "./errors";
import type { OrgSession } from "./session";

/** An answer of the org: its status, the `Date` header and the body's text. */
export type OrgResponse = {
	readonly status: number;
	readonly date?: string;
	readonly text: string;
};

/** Read-only requests to one org, counted against a budget. */
export type OrgClient = {
	/** GETs a path under `/services/`; throws a SyncError on failure. */
	get(path: string, headers?: Record<string, string>): Promise<OrgResponse>;
	/** Requests sent so far, retries included. */
	readonly requests: () => number;
	/** Every access token this client has held, for redaction by value. */
	readonly secrets: () => ReadonlyArray<string>;
};

/**
 * How long one request may take, answer included. The slowest describe
 * measured on a real org took under 2 s; a stalled connection is stopped
 * here rather than holding the sync, and its lock, indefinitely.
 */
export const REQUEST_TIMEOUT_MS = 120_000;

type ClientOptions = {
	readonly session: OrgSession;
	/** A fresh session, asked once when the org answers 401. */
	readonly refresh: () => Promise<OrgSession>;
	readonly fetch: typeof globalThis.fetch;
	readonly signal: AbortSignal;
	/** Most requests one sync may send. */
	readonly maxRequests: number;
	readonly requestTimeoutMs?: number;
};

/** Hosts that may be reached over plain HTTP: this machine only. */
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The origin of an instance URL: HTTPS, or HTTP to this machine, which only a
 * test org serves. Anything else is refused before a token is sent.
 */
function instanceOrigin(instanceUrl: string): string {
	let url: URL;
	try {
		url = new URL(instanceUrl);
	} catch {
		throw new SyncError(
			"cli",
			"the CLI gave an instance URL that is not a URL",
		);
	}
	const isSafe =
		url.protocol === "https:" ||
		(url.protocol === "http:" && LOOPBACK.has(url.hostname));
	if (!isSafe) {
		throw new SyncError(
			"cli",
			`refusing a session for ${url.origin}: not HTTPS`,
		);
	}
	return url.origin;
}

/**
 * Creates a client that only reads (GET). The token goes in the
 * `Authorization` header of requests to the session's own origin and nowhere
 * else.
 */
export function createOrgClient(options: ClientOptions): OrgClient {
	const { fetch, signal, maxRequests } = options;
	const timeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
	let session = options.session;
	const secrets = [session.accessToken];
	/** An error whose message cannot carry a token this client holds. */
	const failure = (kind: "network" | "timeout", message: string) =>
		new SyncError(kind, redact(message, secrets));
	let origin = instanceOrigin(session.instanceUrl);
	let requests = 0;
	let hasRefreshed = false;

	const send = async (
		path: string,
		headers: Record<string, string>,
	): Promise<OrgResponse> => {
		if (signal.aborted) {
			throw new SyncError("cancelled", "cancelled");
		}
		if (requests >= maxRequests) {
			throw new SyncError("limit", `stopped after ${maxRequests} requests`);
		}
		requests++;

		const deadline = withDeadline(signal, timeoutMs);
		const failed = (error: unknown, what: string) => {
			if (signal.aborted) {
				return new SyncError("cancelled", "cancelled");
			}
			if (deadline.hasTimedOut()) {
				return failure(
					"timeout",
					`${path}: no answer in ${timeoutMs / 1000} s`,
				);
			}
			return failure("network", (error as Error)?.message ?? what);
		};
		let response: Response;
		let text: string;
		try {
			try {
				response = await fetch(`${origin}${path}`, {
					method: "GET",
					headers: {
						...headers,
						Accept: "application/json",
						Authorization: `Bearer ${session.accessToken}`,
					},
					redirect: "error",
					signal: deadline.signal,
				});
			} catch (error) {
				throw failed(error, "fetch failed");
			}
			try {
				text = await response.text();
			} catch (error) {
				throw failed(error, "read failed");
			}
		} finally {
			deadline.dispose();
		}
		const date = response.headers.get("date");
		return {
			status: response.status,
			...(date ? { date } : {}),
			text,
		};
	};

	return {
		async get(path, headers = {}) {
			if (!path.startsWith("/services/")) {
				throw new SyncError("invalid", `not an API path: ${path}`);
			}
			let response = await send(path, headers);
			if (response.status === 401 && !hasRefreshed) {
				// The CLI refreshes an expired session when asked for it again.
				hasRefreshed = true;
				session = await options.refresh();
				secrets.push(session.accessToken);
				origin = instanceOrigin(session.instanceUrl);
				response = await send(path, headers);
			}
			const error = classifyResponse(response.status, response.text);
			if (error) {
				throw error;
			}
			return response;
		},
		requests: () => requests,
		secrets: () => secrets,
	};
}
