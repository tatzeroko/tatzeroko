import { randomUUID } from "node:crypto";
import {
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
	type AliasBinding,
	aliasPath,
	type DescribedObject,
	type OrgIdentity,
	parseSchemaPointer,
	type SchemaPointer,
	schemaFolder,
	schemaGenerationPath,
	schemaPointerPath,
	serializeAliasBinding,
	serializeSchemaGeneration,
	serializeSchemaPointer,
} from "@tatzeroko/core";
import { digest } from "../connected/schema-reader";
import { holdsCredential, SyncError } from "./errors";

/**
 * A lock older than this belongs to a sync that died without releasing it.
 * A sync is bounded by its request budget, which takes minutes, not this.
 */
const LOCK_STALE_MS = 30 * 60_000;
/**
 * A lock folder is made before its owner file is written. Without an owner
 * file it counts as abandoned only once older than this.
 */
const LOCK_OWNER_GRACE_MS = 10_000;
/** Windows refuses to replace a file another process has open for a moment. */
const RENAME_ATTEMPTS = 5;
const RENAME_RETRY_MS = 50;

/** Held while one process syncs an org and user; release it when done. */
export type SyncLock = { release(): Promise<void> };

/**
 * Writes org schema snapshots under a cache root, in the format of
 * `@tatzeroko/core`'s `schema-cache`. Each generation is written whole before
 * the pointer names it, and the pointer is replaced by rename, so readers
 * see the previous generation until the commit and never a partial one.
 */
export function createCacheWriter(
	cacheRoot: string,
	/** Tokens the sync holds: text containing one is refused, whatever its shape. */
	secrets: () => ReadonlyArray<string> = () => [],
) {
	const resolve = (relative: string) => path.join(cacheRoot, relative);

	/** Writes a file by rename, refusing text that holds a credential. */
	async function writeAtomically(file: string, text: string): Promise<void> {
		if (holdsCredential(text, secrets())) {
			throw new Error("refusing to write a credential to the cache");
		}
		await mkdir(path.dirname(file), { recursive: true });
		const temporary = `${file}.${randomUUID()}.tmp`;
		await writeFile(temporary, text, "utf8");
		for (let attempt = 1; ; attempt++) {
			try {
				await rename(temporary, file);
				return;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				const isBusy =
					code === "EPERM" || code === "EBUSY" || code === "EACCES";
				if (!isBusy || attempt >= RENAME_ATTEMPTS) {
					await rm(temporary, { force: true });
					throw error;
				}
				await new Promise((done) =>
					setTimeout(done, RENAME_RETRY_MS * attempt),
				);
			}
		}
	}

	return {
		/**
		 * Takes the sync lock of an org and user, or undefined when another live
		 * process holds it. A lock left by a process that is gone, or older than
		 * `LOCK_STALE_MS`, is taken over.
		 */
		async lock(identity: OrgIdentity): Promise<SyncLock | undefined> {
			const folder = resolve(`${schemaFolder(identity)}.lock`);
			const owner = path.join(folder, "owner.json");
			await mkdir(path.dirname(folder), { recursive: true });
			for (let attempt = 0; attempt < 2; attempt++) {
				try {
					await mkdir(folder);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
						throw error;
					}
					if (!(await isAbandoned(folder, owner))) {
						return undefined;
					}
					await rm(folder, { recursive: true, force: true });
					continue;
				}
				const token = randomUUID();
				await writeFile(
					owner,
					JSON.stringify({ pid: process.pid, token, since: Date.now() }),
				);
				return {
					async release() {
						const held = await readJson(owner);
						if (held?.token === token) {
							await rm(folder, { recursive: true, force: true });
						}
					},
				};
			}
			return undefined;
		},

		/** The pointer in use for an org and user, if one is readable. */
		async pointer(identity: OrgIdentity): Promise<SchemaPointer | undefined> {
			const text = await readText(resolve(schemaPointerPath(identity)));
			return text === undefined
				? undefined
				: parseSchemaPointer(text, identity).value;
		},

		/**
		 * Commits a new generation, then removes all but it and the one before,
		 * which a reader may still be reading, and leftovers of crashed writes.
		 */
		async commit(
			identity: OrgIdentity,
			capturedAt: string,
			objects: ReadonlyArray<DescribedObject>,
			missingObjects: ReadonlyArray<string>,
		): Promise<SchemaPointer> {
			const previous = await this.pointer(identity);
			const generation = (previous?.generation ?? 0) + 1;
			const text = serializeSchemaGeneration(identity, capturedAt, objects);
			await writeAtomically(
				resolve(schemaGenerationPath(identity, generation)),
				text,
			);
			const pointer: SchemaPointer = {
				...identity,
				generation,
				digest: digest(text),
				capturedAt,
				isComplete: missingObjects.length === 0,
				missingObjects,
			};
			await writeAtomically(
				resolve(schemaPointerPath(identity)),
				serializeSchemaPointer(pointer),
			);
			await prune(resolve(schemaFolder(identity)), generation);
			return pointer;
		},

		/**
		 * Rewrites the pointer in use with new status, keeping its generation:
		 * a sync that confirmed the schema unchanged, or one that failed.
		 */
		async touch(
			pointer: SchemaPointer,
			status: { capturedAt?: string; lastError?: string },
		): Promise<SchemaPointer> {
			const next: SchemaPointer = {
				orgId: pointer.orgId,
				userId: pointer.userId,
				generation: pointer.generation,
				digest: pointer.digest,
				capturedAt: status.capturedAt ?? pointer.capturedAt,
				isComplete: pointer.isComplete,
				missingObjects: pointer.missingObjects,
				...(status.lastError ? { lastError: status.lastError } : {}),
			};
			await writeAtomically(
				resolve(schemaPointerPath(pointer)),
				serializeSchemaPointer(next),
			);
			return next;
		},

		/** Records the org and user an alias means, as the user bound it. */
		async bind(binding: AliasBinding): Promise<void> {
			const relative = aliasPath(binding.alias);
			if (!relative) {
				throw new SyncError("cli", `alias ${binding.alias} cannot be used`);
			}
			await writeAtomically(resolve(relative), serializeAliasBinding(binding));
		},
	};
}

export type CacheWriter = ReturnType<typeof createCacheWriter>;

/** Removes generations before `generation - 1` and temporary files. */
async function prune(folder: string, generation: number): Promise<void> {
	for (const entry of await readdir(folder, { withFileTypes: true })) {
		const match = /^gen-(\d+)$/.exec(entry.name);
		const isOld = match !== null && Number(match[1]) < generation - 1;
		if (isOld || entry.name.endsWith(".tmp")) {
			await rm(path.join(folder, entry.name), { recursive: true, force: true });
		}
	}
}

/**
 * Whether a lock's owner is gone: a dead process, a lock too old, or no
 * readable owner well after the lock was made.
 */
async function isAbandoned(
	folder: string,
	ownerFile: string,
): Promise<boolean> {
	const owner = await readJson(ownerFile);
	if (typeof owner?.pid !== "number" || typeof owner.since !== "number") {
		try {
			return Date.now() - (await stat(folder)).mtimeMs > LOCK_OWNER_GRACE_MS;
		} catch {
			return true;
		}
	}
	if (Date.now() - owner.since > LOCK_STALE_MS) {
		return true;
	}
	try {
		process.kill(owner.pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "EPERM";
	}
}

async function readText(file: string): Promise<string | undefined> {
	try {
		return await readFile(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return undefined;
		}
		throw error;
	}
}

async function readJson(
	file: string,
): Promise<Record<string, unknown> | undefined> {
	const text = await readText(file);
	if (text === undefined) {
		return undefined;
	}
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === "object" && value !== null
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}
