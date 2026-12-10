import {
	normalizePath,
	type OrgIdentity,
	parseOrgDocumentUri,
	renderSnapshotObject,
	type SchemaSnapshot,
} from "@tatzeroko/core";
import {
	type ReadCacheFile,
	readAliasIdentity,
	readSchemaSnapshot,
} from "./schema-reader";

export { digest } from "./schema-reader";

/** A project bound to an org by a Salesforce CLI alias, as the client sends it. */
export type OrgBinding = {
	/** The project's root folder: the one with its `sfdx-project.json`. */
	readonly project: string;
	readonly alias: string;
};

/** What the server knows of one binding, for the status. */
export type BindingStatus = {
	readonly project: string;
	readonly alias: string;
	readonly orgId?: string;
	readonly userId?: string;
	readonly capturedAt?: string;
	readonly isComplete?: boolean;
	readonly lastError?: string;
	/**
	 * Why the project has no snapshot, or, with `isKept`, why the snapshot it
	 * has is the one read before the last attempt.
	 */
	readonly problem?: string;
	/** The last read failed and the snapshot read before it is still used. */
	readonly isKept?: boolean;
};

type Entry = {
	readonly alias: string;
	readonly identity?: OrgIdentity;
	readonly snapshot?: SchemaSnapshot;
	readonly problem?: string;
	readonly isKept?: boolean;
};

export type ConnectedSchemas = {
	/**
	 * Reads every binding's snapshot again from the cache. Resolves to the
	 * snapshot each project now has, for the projects whose snapshot changed:
	 * undefined for one that lost it, including a project no longer bound.
	 * Calls run one after another.
	 */
	readonly refresh: (
		cacheRoot: string | undefined,
		bindings: ReadonlyArray<OrgBinding>,
	) => Promise<ReadonlyMap<string, SchemaSnapshot | undefined>>;
	readonly status: () => ReadonlyArray<BindingStatus>;
	/**
	 * The text of an org document (`tatzeroko-org:`), rendered from the
	 * generation its URI names, as this server read it. Undefined for another
	 * URI, or for a generation no longer held.
	 */
	readonly document: (uri: string) => string | undefined;
};

/**
 * How many generations replaced since they were read stay in memory, so
 * that an answer given from one still opens after the sync process moved on
 * and pruned it from the cache. Each holds one org's describe data.
 */
const REPLACED_GENERATIONS = 8;

const generationKey = (orgId: string, userId: string, generation: number) =>
	`${orgId}/${userId}/${generation}`;

/**
 * Keeps the org schema snapshot of each bound project, read from the cache a
 * sync process writes. Reads only: no lock, no network, no credentials.
 *
 * A snapshot applies to its project only. When a read fails, a project keeps
 * the snapshot it had only if the binding still names the same org and user;
 * another org's or user's data is never kept for it.
 */
export const createConnectedSchemas = (
	options: {
		readonly read?: ReadCacheFile;
		readonly log?: (message: string) => void;
	} = {},
): ConnectedSchemas => {
	const entries = new Map<string, Entry>();
	// Every generation read, current or replaced, oldest first. A generation
	// never changes once written, so any read of it serves.
	const generations = new Map<string, SchemaSnapshot>();
	let queue: Promise<unknown> = Promise.resolve();

	const hold = (snapshot: SchemaSnapshot) => {
		const { orgId, userId, generation } = snapshot.origin;
		const key = generationKey(orgId, userId, generation);
		generations.delete(key);
		generations.set(key, snapshot);
	};

	/** Forgets the oldest replaced generations beyond the bound. */
	const release = () => {
		const current = new Set<string>();
		for (const { snapshot } of entries.values()) {
			if (snapshot) {
				const { orgId, userId, generation } = snapshot.origin;
				current.add(generationKey(orgId, userId, generation));
			}
		}
		let replaced = generations.size - current.size;
		for (const key of generations.keys()) {
			if (replaced <= REPLACED_GENERATIONS) {
				break;
			}
			if (!current.has(key)) {
				generations.delete(key);
				replaced--;
			}
		}
	};

	const readEntry = async (
		cacheRoot: string,
		alias: string,
		previous: Entry | undefined,
	): Promise<Entry> => {
		const identity = await readAliasIdentity(cacheRoot, alias, options.read);
		if (!identity.value) {
			return { alias, problem: identity.problem.message };
		}
		const snapshot = await readSchemaSnapshot(
			cacheRoot,
			identity.value,
			options.read,
		);
		if (snapshot.value) {
			return { alias, identity: identity.value, snapshot: snapshot.value };
		}

		const isSameIdentity =
			previous?.snapshot !== undefined &&
			previous.identity?.orgId === identity.value.orgId &&
			previous.identity.userId === identity.value.userId;
		return {
			alias,
			identity: identity.value,
			problem: snapshot.problem.message,
			...(isSameIdentity ? { snapshot: previous.snapshot, isKept: true } : {}),
		};
	};

	const refresh = async (
		cacheRoot: string | undefined,
		bindings: ReadonlyArray<OrgBinding>,
	) => {
		const changes = new Map<string, SchemaSnapshot | undefined>();
		const bound = new Map(
			bindings.map(({ project, alias }) => [normalizePath(project), alias]),
		);

		for (const [project, entry] of entries) {
			if (!bound.has(project)) {
				entries.delete(project);
				if (entry.snapshot) {
					changes.set(project, undefined);
				}
			}
		}

		for (const [project, alias] of bound) {
			const previous = entries.get(project);
			let entry: Entry;
			try {
				entry = cacheRoot
					? await readEntry(cacheRoot, alias, previous)
					: { alias, problem: "the client gave no cache folder" };
			} catch (error) {
				// An unreadable cache keeps what was read, as a failed read does.
				const message = (error as NodeJS.ErrnoException).code ?? String(error);
				options.log?.(`[tatzeroko] cannot read the org cache: ${message}`);
				entry = {
					...(previous?.alias === alias ? previous : { alias }),
					problem: `cannot read the cache: ${message}`,
					...(previous?.alias === alias && previous.snapshot
						? { isKept: true }
						: {}),
				};
			}
			entries.set(project, entry);
			if (entry.snapshot && entry.snapshot !== previous?.snapshot) {
				hold(entry.snapshot);
			}
			if (entry.snapshot !== previous?.snapshot) {
				changes.set(project, entry.snapshot);
			}
		}
		release();
		return changes;
	};

	return {
		refresh: (cacheRoot, bindings) => {
			const next = queue.then(() => refresh(cacheRoot, bindings));
			queue = next.catch(() => undefined);
			return next;
		},
		status: () =>
			[...entries].map(([project, entry]) => {
				const origin = entry.snapshot?.origin;
				return {
					project,
					alias: entry.alias,
					...(entry.identity ?? {}),
					...(origin
						? {
								capturedAt: origin.capturedAt,
								isComplete: origin.isComplete,
								...(origin.lastError ? { lastError: origin.lastError } : {}),
							}
						: {}),
					...(entry.problem ? { problem: entry.problem } : {}),
					...(entry.isKept ? { isKept: true } : {}),
				};
			}),
		document: (uri) => {
			const address = parseOrgDocumentUri(uri);
			if (!address) {
				return undefined;
			}
			const { orgId, userId, generation } = address;
			const snapshot = generations.get(
				generationKey(orgId, userId, generation),
			);
			const object = snapshot?.objects.find(
				({ name }) => name === address.object,
			);
			return object && renderSnapshotObject(object, address).text;
		},
	};
};
