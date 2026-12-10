import {
	type DescribedObject,
	id15,
	type OrgIdentity,
	type SchemaPointer,
	type SchemaSnapshot,
} from "@tatzeroko/core";
import {
	readAliasIdentity,
	readSchemaSnapshot,
} from "../connected/schema-reader";
import { createOrgClient, type OrgClient } from "./client";
import { SyncError, type SyncErrorKind } from "./errors";
import { type OrgSession, type RunCli, readCliSession } from "./session";
import { createCacheWriter, type SyncLock } from "./store";

/** What to sync: the schema of the org an alias names, as its user sees it. */
export type SyncRequest = {
	readonly cacheRoot: string;
	readonly alias: string;
	/**
	 * Bind the alias to the org and user it names now, though it was bound to
	 * another. Without it such a sync stops, and nothing changes.
	 */
	readonly rebind?: boolean;
	/** Standard objects to describe besides every custom one. */
	readonly objects?: ReadonlyArray<string>;
};

export type SyncProgress = {
	readonly phase: "session" | "objects" | "describe" | "commit";
	readonly done?: number;
	readonly total?: number;
};

export type SyncResult = {
	/**
	 * `complete`, `incomplete` (some objects could not be described) and
	 * `unchanged` committed or confirmed a snapshot. `busy`: another process
	 * syncs this org and user. `failed` and `cancelled` changed no snapshot.
	 */
	readonly state:
		| "complete"
		| "incomplete"
		| "unchanged"
		| "busy"
		| "failed"
		| "cancelled";
	/** Requests sent to the org; unknown after an internal error. */
	readonly requests?: number;
	readonly orgId?: string;
	readonly userId?: string;
	readonly objects?: number;
	readonly missingObjects?: ReadonlyArray<string>;
	readonly error?: { readonly kind: SyncErrorKind; readonly message: string };
	/**
	 * After a failure that came once the org and user were known: whether a
	 * snapshot was in use, and still is. A failure never changes it.
	 */
	readonly keptPrevious?: boolean;
};

export type SyncDependencies = {
	readonly run: RunCli;
	readonly fetch: typeof globalThis.fetch;
	readonly signal: AbortSignal;
	readonly onProgress?: (progress: SyncProgress) => void;
	readonly now?: () => Date;
	readonly maxRequests?: number;
	readonly concurrency?: number;
	/** Overrides of the CLI and request timeouts, for tests. */
	readonly cliTimeoutMs?: number;
	readonly requestTimeoutMs?: number;
};

/**
 * Most requests one sync sends. Each object is one describe; an org with
 * more custom objects than this gets an incomplete snapshot.
 */
export const MAX_SYNC_REQUESTS = 2_000;
/** Describes in flight at once. */
const DESCRIBE_CONCURRENCY = 4;
/** An API name, as the cache accepts it. */
const API_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const DESCRIBE_TYPE = /^[A-Za-z]+$/;
const API_VERSION = /^\d+\.\d+$/;
/**
 * Failures that end the sync. Others leave one object out; `limit` leaves
 * out every object not yet described.
 */
const FATAL_KINDS = new Set<SyncErrorKind>([
	"cli",
	"auth",
	"identity",
	"rate",
	"network",
	"timeout",
	"cancelled",
]);

/**
 * Syncs the schema an alias's user sees in its org into the cache, by
 * describes only. Nothing is written until every describe has answered, and
 * then only the new generation and its pointer, so a failed or cancelled
 * sync leaves the snapshot in use as it was.
 */
export async function syncSchema(
	request: SyncRequest,
	dependencies: SyncDependencies,
): Promise<SyncResult> {
	const { signal, onProgress } = dependencies;
	const now = dependencies.now ?? (() => new Date());
	let client: OrgClient | undefined;
	const writer = createCacheWriter(
		request.cacheRoot,
		() => client?.secrets() ?? [],
	);
	let identity: OrgIdentity | undefined;
	let previous: SchemaPointer | undefined;
	let lock: SyncLock | undefined;
	const requests = () => client?.requests() ?? 0;

	try {
		onProgress?.({ phase: "session" });
		const session = await readCliSession(
			request.alias,
			dependencies.run,
			signal,
			dependencies.cliTimeoutMs,
		);
		client = createOrgClient({
			session,
			refresh: () =>
				readCliSession(
					request.alias,
					dependencies.run,
					signal,
					dependencies.cliTimeoutMs,
				),
			fetch: dependencies.fetch,
			signal,
			maxRequests: dependencies.maxRequests ?? MAX_SYNC_REQUESTS,
			...(dependencies.requestTimeoutMs === undefined
				? {}
				: { requestTimeoutMs: dependencies.requestTimeoutMs }),
		});
		const version = await apiVersion(client);
		identity = await whoAmI(client, session);
		const mustBind = await checkBinding(request, identity);

		lock = await writer.lock(identity);
		if (!lock) {
			return { state: "busy", requests: requests(), ...identity };
		}
		previous = await writer.pointer(identity);
		const snapshot = previous
			? (await readSchemaSnapshot(request.cacheRoot, identity)).value
			: undefined;

		onProgress?.({ phase: "objects" });
		const listed = await listObjects(client, version, request, snapshot, now);
		const described = await describeAll(
			client,
			version,
			listed.names,
			snapshot,
			dependencies.concurrency ?? DESCRIBE_CONCURRENCY,
			onProgress,
		);

		if (signal.aborted) {
			throw new SyncError("cancelled", "cancelled");
		}
		onProgress?.({ phase: "commit" });
		const isUnchanged =
			previous !== undefined &&
			snapshot !== undefined &&
			!listed.hasChanged &&
			described.changed === 0 &&
			described.missing.length === 0 &&
			sameNames(described.objects, snapshot);
		const pointer =
			isUnchanged && previous
				? await writer.touch(previous, { capturedAt: listed.capturedAt })
				: await writer.commit(
						identity,
						listed.capturedAt,
						described.objects,
						described.missing,
					);
		if (mustBind) {
			await writer.bind({
				alias: request.alias,
				...identity,
				resolvedAt: now().toISOString(),
			});
		}

		return {
			state: isUnchanged
				? "unchanged"
				: pointer.isComplete
					? "complete"
					: "incomplete",
			requests: requests(),
			...identity,
			objects: described.objects.length,
			missingObjects: pointer.missingObjects,
		};
	} catch (error) {
		if (!(error instanceof SyncError)) {
			throw error;
		}
		const isCancelled = error.kind === "cancelled";
		// A failure is recorded on the snapshot in use; a cancellation is not one.
		if (previous && lock && !isCancelled) {
			await writer.touch(previous, { lastError: error.kind });
		}
		return {
			state: isCancelled ? "cancelled" : "failed",
			requests: requests(),
			...identity,
			error: { kind: error.kind, message: error.message },
			...(lock ? { keptPrevious: previous !== undefined } : {}),
		};
	} finally {
		await lock?.release();
	}
}

/** The highest API version the org offers. */
async function apiVersion(client: OrgClient): Promise<string> {
	const { text } = await client.get("/services/data/");
	const versions = parseJson(text, "API versions");
	const offered = Array.isArray(versions)
		? versions
				.map((entry) => (isRecord(entry) ? entry.version : undefined))
				.filter(
					(version): version is string =>
						typeof version === "string" && API_VERSION.test(version),
				)
		: [];
	if (offered.length === 0) {
		throw new SyncError("invalid", "the org lists no API version");
	}
	return offered.reduce((best, version) =>
		Number.parseFloat(version) > Number.parseFloat(best) ? version : best,
	);
}

/**
 * The org and user the session belongs to, as the org itself says. The org
 * must be the one the CLI's authorization names.
 */
async function whoAmI(
	client: OrgClient,
	session: OrgSession,
): Promise<OrgIdentity> {
	const { text } = await client.get("/services/oauth2/userinfo");
	const info = parseJson(text, "userinfo");
	const orgId = isRecord(info) ? id15(info.organization_id) : undefined;
	const userId = isRecord(info) ? id15(info.user_id) : undefined;
	if (!orgId || !userId) {
		throw new SyncError("invalid", "userinfo names no org or user");
	}
	if (orgId !== session.orgId) {
		throw new SyncError(
			"identity",
			`the session is for org ${orgId}, not ${session.orgId}`,
		);
	}
	return { orgId, userId };
}

/**
 * Whether the alias must be bound after the sync: it is not yet, or the user
 * asked to rebind. An alias bound to another org or user stops the sync.
 */
async function checkBinding(
	request: SyncRequest,
	identity: OrgIdentity,
): Promise<boolean> {
	const bound = await readAliasIdentity(request.cacheRoot, request.alias);
	if (bound.value) {
		const isSame =
			bound.value.orgId === identity.orgId &&
			bound.value.userId === identity.userId;
		if (isSame) {
			return false;
		}
		if (!request.rebind) {
			throw new SyncError(
				"identity",
				`alias ${request.alias} now names org ${identity.orgId} and user ${identity.userId}, but was bound to org ${bound.value.orgId} and user ${bound.value.userId}; bind it again to use the new one`,
			);
		}
		return true;
	}
	if (bound.problem.kind !== "missing" && !request.rebind) {
		throw new SyncError(
			"identity",
			`alias ${request.alias}'s binding cannot be read (${bound.problem.message}); bind it again`,
		);
	}
	return true;
}

/**
 * The objects to describe, and when the org listed them. Every custom object
 * (custom objects and settings, metadata types, events, managed packages'
 * objects) and the standard ones asked for. A list unchanged since the
 * snapshot (304) keeps the snapshot's objects.
 */
async function listObjects(
	client: OrgClient,
	version: string,
	request: SyncRequest,
	snapshot: SchemaSnapshot | undefined,
	now: () => Date,
): Promise<{ names: string[]; capturedAt: string; hasChanged: boolean }> {
	const wanted = new Set(
		(request.objects ?? []).map((name) => name.toLowerCase()),
	);
	const response = await client.get(
		`/services/data/v${version}/sobjects`,
		snapshot
			? { "If-Modified-Since": httpDate(snapshot.origin.capturedAt) }
			: {},
	);
	// The org's clock, so a later conditional request is never ahead of it.
	const capturedAt = isoDate(response.date) ?? now().toISOString();

	if (response.status === 304 && snapshot) {
		const names = snapshot.objects.map((object) => object.name);
		const known = new Set(names.map((name) => name.toLowerCase()));
		const added = (request.objects ?? []).filter(
			(name) => API_NAME.test(name) && !known.has(name.toLowerCase()),
		);
		return {
			names: [...names, ...added],
			capturedAt,
			hasChanged: added.length > 0,
		};
	}

	const global = parseJson(response.text, "describe global");
	const listed =
		isRecord(global) && Array.isArray(global.sobjects)
			? global.sobjects
			: undefined;
	if (!listed) {
		throw new SyncError("invalid", "describe global lists no objects");
	}
	const names = listed.flatMap((entry) =>
		isRecord(entry) &&
		typeof entry.name === "string" &&
		API_NAME.test(entry.name) &&
		(entry.custom === true || wanted.has(entry.name.toLowerCase()))
			? [entry.name]
			: [],
	);
	return { names, capturedAt, hasChanged: true };
}

/**
 * Describes each object, `concurrency` at a time. An object unchanged since
 * the snapshot (304) keeps its snapshot entry. One that the org will not
 * describe is left out and listed as missing; a fatal failure ends the sync.
 */
async function describeAll(
	client: OrgClient,
	version: string,
	names: ReadonlyArray<string>,
	snapshot: SchemaSnapshot | undefined,
	concurrency: number,
	onProgress: SyncDependencies["onProgress"],
): Promise<{ objects: DescribedObject[]; missing: string[]; changed: number }> {
	const before = new Map(
		(snapshot?.objects ?? []).map((object) => [
			object.name.toLowerCase(),
			object,
		]),
	);
	const objects: DescribedObject[] = [];
	const missing: string[] = [];
	let changed = 0;
	let next = 0;
	let done = 0;
	let failure: SyncError | undefined;

	const describeNext = async (): Promise<void> => {
		while (next < names.length && !failure) {
			const name = names[next++];
			const known = before.get(name.toLowerCase());
			try {
				const response = await client.get(
					`/services/data/v${version}/sobjects/${name}/describe`,
					known && snapshot
						? { "If-Modified-Since": httpDate(snapshot.origin.capturedAt) }
						: {},
				);
				if (response.status === 304 && known) {
					objects.push(withoutPositions(known));
				} else {
					objects.push(readDescribe(response.text, name));
					changed++;
				}
			} catch (error) {
				if (!(error instanceof SyncError)) {
					throw error;
				}
				if (FATAL_KINDS.has(error.kind)) {
					// The other workers stop before their next request.
					failure = error;
					return;
				}
				missing.push(name);
			}
			done++;
			onProgress?.({ phase: "describe", done, total: names.length });
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(concurrency, names.length) }, describeNext),
	);
	if (failure) {
		throw failure;
	}

	objects.sort((a, b) => a.name.localeCompare(b.name));
	missing.sort();
	return { objects, missing, changed };
}

/** An object's describe as the cache keeps it; throws `invalid` when malformed. */
function readDescribe(text: string, name: string): DescribedObject {
	const describe = parseJson(text, `describe ${name}`);
	if (
		!isRecord(describe) ||
		typeof describe.name !== "string" ||
		describe.name.toLowerCase() !== name.toLowerCase() ||
		!Array.isArray(describe.fields)
	) {
		throw new SyncError("invalid", `describe ${name}: not that object`);
	}

	const fields = describe.fields.map((field) => {
		if (
			!isRecord(field) ||
			typeof field.name !== "string" ||
			!API_NAME.test(field.name) ||
			typeof field.type !== "string" ||
			!DESCRIBE_TYPE.test(field.type)
		) {
			throw new SyncError("invalid", `describe ${name}: a malformed field`);
		}
		const referenceTo = Array.isArray(field.referenceTo)
			? field.referenceTo.filter(
					(target): target is string =>
						typeof target === "string" && API_NAME.test(target),
				)
			: [];
		const relationshipName =
			typeof field.relationshipName === "string" &&
			API_NAME.test(field.relationshipName)
				? field.relationshipName
				: undefined;
		return {
			name: field.name,
			type: field.type,
			...(referenceTo.length > 0 ? { referenceTo } : {}),
			...(relationshipName ? { relationshipName } : {}),
		};
	});

	const childRelationships = (
		Array.isArray(describe.childRelationships)
			? describe.childRelationships
			: []
	).flatMap((child) =>
		isRecord(child) &&
		typeof child.relationshipName === "string" &&
		API_NAME.test(child.relationshipName) &&
		typeof child.childSObject === "string" &&
		API_NAME.test(child.childSObject) &&
		typeof child.field === "string" &&
		API_NAME.test(child.field)
			? [
					{
						name: child.relationshipName,
						childObject: child.childSObject,
						field: child.field,
					},
				]
			: [],
	);

	return {
		name: describe.name,
		fields,
		...(childRelationships.length > 0 ? { childRelationships } : {}),
	};
}

/** A snapshot object as a describe gave it, without its places in the file. */
function withoutPositions(
	object: SchemaSnapshot["objects"][number],
): DescribedObject {
	return {
		name: object.name,
		fields: object.fields.map((field) => ({
			name: field.name,
			type: field.type,
			...(field.referenceTo ? { referenceTo: field.referenceTo } : {}),
			...(field.relationshipName
				? { relationshipName: field.relationshipName }
				: {}),
		})),
		...(object.childRelationships
			? { childRelationships: object.childRelationships }
			: {}),
	};
}

/** Whether a sync described exactly the snapshot's objects. */
function sameNames(
	objects: ReadonlyArray<DescribedObject>,
	snapshot: SchemaSnapshot,
): boolean {
	const names = new Set(snapshot.objects.map((object) => object.name));
	return (
		objects.length === names.size &&
		objects.every((object) => names.has(object.name))
	);
}

function parseJson(text: string, what: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		throw new SyncError("invalid", `${what}: not JSON`);
	}
}

/** An ISO time from an HTTP `Date` header; undefined when there is none. */
function isoDate(header: string | undefined): string | undefined {
	const time = header ? Date.parse(header) : Number.NaN;
	return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

/** A recorded time as an `If-Modified-Since` header wants it. */
const httpDate = (time: string): string => new Date(time).toUTCString();

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
