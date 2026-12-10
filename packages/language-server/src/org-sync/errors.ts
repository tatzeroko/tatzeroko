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
 * - `timeout`: the CLI or the org did not answer in time.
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
	| "timeout"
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
 * Shapes only credentials take: session IDs and access tokens (an org ID,
 * `!`, then the token), refresh tokens (`5Aep…`), JSON Web Tokens and an
 * `Authorization` value. The cache writer refuses text with any of them.
 */
const CREDENTIALS = [
	/00D[A-Za-z0-9]{12,15}![A-Za-z0-9._]+/g,
	/5Aep[A-Za-z0-9._]{20,}/g,
	/eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g,
	/\bBearer\s+[^\s"',]+/gi,
];

/**
 * A token-named key and its value, in JSON or a query string. Redacted from
 * messages, but not a reason to refuse a cache write: schema text such as
 * help text may say "password: …".
 */
const NAMED_SECRET =
	/("?(?:access_?token|refresh_?token|client_?secret|password|sid)"?\s*[:=]\s*"?)[^"&\s,}]+/gi;

/**
 * A text with every credential-shaped part removed, and each of `secrets`
 * wherever it occurs: the session a sync holds is redacted by value too, so
 * a format Salesforce changes later still cannot leak.
 */
export function redact(
	text: string,
	secrets: ReadonlyArray<string> = [],
): string {
	let redacted = text;
	for (const secret of secrets) {
		if (secret.length >= MIN_SECRET_LENGTH) {
			redacted = redacted.split(secret).join("[redacted]");
		}
	}
	for (const pattern of CREDENTIALS) {
		redacted = redacted.replace(pattern, "[redacted]");
	}
	return redacted.replace(NAMED_SECRET, "$1[redacted]");
}

/** Shorter values are not redacted by value: they would match ordinary text. */
const MIN_SECRET_LENGTH = 8;

/**
 * Whether a text holds a credential: one of `secrets`, or anything shaped
 * like one. The cache writer refuses such text, so a defect cannot persist
 * a credential.
 */
export const holdsCredential = (
	text: string,
	secrets: ReadonlyArray<string> = [],
): boolean =>
	secrets.some(
		(secret) => secret.length >= MIN_SECRET_LENGTH && text.includes(secret),
	) ||
	CREDENTIALS.some((pattern) =>
		new RegExp(pattern.source, pattern.flags.replace("g", "")).test(text),
	);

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
