import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
	aliasPath,
	type CacheProblem,
	type OrgIdentity,
	type Parsed,
	parseAliasBinding,
	parseSchemaGeneration,
	parseSchemaPointer,
	type SchemaSnapshot,
	schemaGenerationPath,
	schemaPointerPath,
} from "@tatzeroko/core";

/** Reads a file's text; rejects with `ENOENT` when it does not exist. */
export type ReadCacheFile = (file: string) => Promise<string>;

/**
 * How often a reader follows a pointer that moved while it read: a sync
 * that committed twice since the pointer was read removes its generation.
 */
const POINTER_ATTEMPTS = 3;

const readUtf8: ReadCacheFile = (file) => readFile(file, "utf8");

const missing = (message: string): { problem: CacheProblem } => ({
	problem: { kind: "missing", message },
});

/**
 * The text of a file, undefined when it does not exist. Other failures
 * (permissions, a folder in its place) are thrown to the caller.
 */
async function readIfPresent(
	read: ReadCacheFile,
	file: string,
): Promise<string | undefined> {
	try {
		return await read(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return undefined;
		}
		throw error;
	}
}

/** The org and user an alias meant when the user bound a project to it. */
export async function readAliasIdentity(
	cacheRoot: string,
	alias: string,
	read: ReadCacheFile = readUtf8,
): Promise<Parsed<OrgIdentity>> {
	const relative = aliasPath(alias);
	if (!relative) {
		return {
			problem: { kind: "corrupt", message: `alias ${alias} cannot be used` },
		};
	}
	const text = await readIfPresent(read, path.join(cacheRoot, relative));
	if (text === undefined) {
		return missing(`alias ${alias} is not bound yet`);
	}
	const parsed = parseAliasBinding(text, alias);
	return parsed.value
		? { value: { orgId: parsed.value.orgId, userId: parsed.value.userId } }
		: parsed;
}

/**
 * The schema snapshot committed for an org and user: the generation the
 * pointer names, whose bytes match the pointer's digest. Writers replace the
 * pointer by rename after writing its generation, so no lock is taken; when
 * the generation is gone or does not match, the pointer moved under the read
 * and is read again.
 */
export async function readSchemaSnapshot(
	cacheRoot: string,
	identity: OrgIdentity,
	read: ReadCacheFile = readUtf8,
): Promise<Parsed<SchemaSnapshot>> {
	let lastProblem: CacheProblem | undefined;
	for (let attempt = 0; attempt < POINTER_ATTEMPTS; attempt++) {
		const pointerText = await readIfPresent(
			read,
			path.join(cacheRoot, schemaPointerPath(identity)),
		);
		if (pointerText === undefined) {
			return missing("no schema snapshot for this org and user");
		}
		const pointer = parseSchemaPointer(pointerText, identity);
		if (!pointer.value) {
			return pointer;
		}

		const file = path.join(
			cacheRoot,
			schemaGenerationPath(identity, pointer.value.generation),
		);
		const text = await readIfPresent(read, file);
		if (text === undefined) {
			lastProblem = { kind: "missing", message: "schema generation removed" };
			continue;
		}
		if (digest(text) !== pointer.value.digest) {
			lastProblem = {
				kind: "corrupt",
				message: "schema generation does not match its digest",
			};
			continue;
		}
		return parseSchemaGeneration(text, file, pointer.value);
	}
	return {
		problem: lastProblem ?? { kind: "missing", message: "no snapshot" },
	};
}

/** The digest a schema pointer records for its generation's bytes. */
export const digest = (text: string): string =>
	`sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
