/**
 * Why a sync, or one request of it, failed:
 *
 * - `cli`: the Salesforce CLI could not be run or gave no session.
 * - `auth`: the alias has no usable authorization, or the org refused it.
 * - `identity`: the org or user is not the one the alias was bound to.
 * - `permission`: the user may not read something.
 * - `unsupported`: the org does not offer it.
 * - `invalid`: a request or an answer was not as expected.
 * - `rate`: the org's request limits.
 * - `network`: the org could not be reached.
 * - `limit`: the sync's own request budget ran out.
 * - `cancelled`: the user stopped it.
 * - `internal`: a defect in the sync itself.
 */
export type SyncErrorKind =
	| "cli"
	| "auth"
	| "identity"
	| "permission"
	| "unsupported"
	| "invalid"
	| "rate"
	| "network"
	| "limit"
	| "cancelled"
	| "internal";

/** A failure the sync expects and reports; anything else is a defect. */
export class SyncError extends Error {
	constructor(
		readonly kind: SyncErrorKind,
		message: string,
	) {
		super(redact(message));
	}
}

/**
 * Salesforce session IDs: an org ID, `!`, then the token. They never belong
 * in a message, a log or the cache.
 */
const SESSION_ID = /00D[A-Za-z0-9]{12,15}![A-Za-z0-9._]+/g;

/** A text with anything shaped like a session ID removed. */
export const redact = (text: string): string =>
	text.replace(SESSION_ID, "[redacted]");

/**
 * Whether a text holds something shaped like a session ID or a token. The
 * cache writer refuses such text, so a defect cannot persist credentials.
 */
export const holdsCredential = (text: string): boolean =>
	new RegExp(SESSION_ID.source).test(text) || /Bearer\s+\S/i.test(text);

/**
 * The SyncError for an org's HTTP answer, or undefined for success and 304.
 * Error bodies are arrays of `{ errorCode, message }`; the code decides,
 * never the message, which is in the user's language.
 */
export function classifyResponse(
	status: number,
	body: string,
): SyncError | undefined {
	if ((status >= 200 && status < 300) || status === 304) {
		return undefined;
	}

	let code = "";
	try {
		const parsed: unknown = JSON.parse(body);
		const first = Array.isArray(parsed) ? parsed[0] : undefined;
		if (typeof first?.errorCode === "string") {
			code = first.errorCode;
		}
	} catch {
		// Not JSON: the status decides.
	}
	const described = `${status}${code ? ` ${code}` : ""}`;

	if (status === 401) {
		return new SyncError("auth", described);
	}
	if (
		code === "INVALID_INPUT" ||
		code === "MALFORMED_QUERY" ||
		code === "INVALID_FIELD"
	) {
		return new SyncError("invalid", described);
	}
	// Seen on a real org: an object the user may not use gives INVALID_TYPE.
	if (code === "INVALID_TYPE") {
		return new SyncError("permission", described);
	}
	if (code === "REQUEST_LIMIT_EXCEEDED" || status === 429 || status === 503) {
		return new SyncError("rate", described);
	}
	if (status === 403) {
		return new SyncError("permission", described);
	}
	if (
		status === 404 ||
		status === 410 ||
		code === "UNSUPPORTED_API_VERSION" ||
		code === "FUNCTIONALITY_NOT_ENABLED" ||
		code === "API_DISABLED_FOR_ORG"
	) {
		return new SyncError("unsupported", described);
	}
	if (status === 400) {
		return new SyncError("invalid", described);
	}
	return new SyncError("network", described);
}
