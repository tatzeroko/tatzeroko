import type { Position } from "../apex/position";
import type {
	SchemaSnapshot,
	SnapshotField,
	SnapshotObject,
} from "./sobject-index";

/**
 * The files of org schema snapshots, as a sync process writes them and the
 * language server reads them. They live under one cache root that the editor
 * owns, never in the workspace, and hold no credentials:
 *
 * - `aliases/<alias>.json`: the org and user a Salesforce CLI alias meant
 *   when the user bound a project to it. Only an explicit bind writes it, so
 *   an alias later pointed at another org changes nothing until the next one.
 * - `orgs/<org>/<user>/schema/gen-<n>/data.json`: one complete generation.
 * - `orgs/<org>/<user>/schema/current.json`: the pointer to the generation
 *   in use, with its digest and status. It is replaced by rename after its
 *   generation is written, so it is the only commit point, and a reader
 *   never sees a generation half written. The previous generation stays
 *   until the next commit.
 *
 * Org and user IDs appear as their first 15 characters. Both are part of the
 * key because a describe shows what its user can see.
 *
 * This module only parses and serializes; reading, writing and digests (the
 * SHA-256 of the data file's bytes, as `sha256:<hex>`) belong to its callers.
 */
export const SCHEMA_CACHE_FORMAT = 1;

/** An org and a user of it, by 15-character IDs. */
export type OrgIdentity = { readonly orgId: string; readonly userId: string };

/** What a sync recorded about the generation in use. */
export type SchemaPointer = OrgIdentity & {
	readonly generation: number;
	/** `sha256:<hex>` of the generation's data file. */
	readonly digest: string;
	/** When the schema was last confirmed, which a sync that found no change also moves. */
	readonly capturedAt: string;
	readonly isComplete: boolean;
	/** Objects the last committed sync could not describe. */
	readonly missingObjects: ReadonlyArray<string>;
	/** The kind of the last sync's failure, when it kept this generation. */
	readonly lastError?: string;
};

/** An alias as the user bound it. */
export type AliasBinding = OrgIdentity & {
	readonly alias: string;
	readonly resolvedAt: string;
};

/**
 * Why cache files give no snapshot: `missing` (nothing written), `incompatible`
 * (another format version), `corrupt` (not the format) or `identity` (the
 * files name another org or user than asked).
 */
export type CacheProblem = {
	readonly kind: "missing" | "incompatible" | "corrupt" | "identity";
	readonly message: string;
};

export type Parsed<T> =
	| { readonly value: T; readonly problem?: undefined }
	| { readonly value?: undefined; readonly problem: CacheProblem };

/** An object of a snapshot as a sync writes it: no offsets. */
export type DescribedObject = {
	readonly name: string;
	readonly fields: ReadonlyArray<Omit<SnapshotField, "offset" | "position">>;
	readonly childRelationships?: SnapshotObject["childRelationships"];
};

const ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
/** An API name: `Account`, `ns__Thing__c`, `Parent__r`. */
const API_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const DESCRIBE_TYPE = /^[A-Za-z]+$/;
/** What a Salesforce CLI alias may hold here; anything else is refused. */
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9_.@-]*$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** An ID's 15-character form, or undefined when it is not one. */
export function id15(id: unknown): string | undefined {
	return typeof id === "string" && ID.test(id) ? id.slice(0, 15) : undefined;
}

/** The cache-relative path of an alias's binding; undefined for an alias it cannot hold. */
export function aliasPath(alias: string): string | undefined {
	return ALIAS.test(alias) ? `aliases/${alias.toLowerCase()}.json` : undefined;
}

/** The cache-relative folder of an org and user's schema. */
export const schemaFolder = ({ orgId, userId }: OrgIdentity) =>
	`orgs/${orgId}/${userId}/schema`;

export const schemaPointerPath = (identity: OrgIdentity) =>
	`${schemaFolder(identity)}/current.json`;

export const schemaGenerationPath = (
	identity: OrgIdentity,
	generation: number,
) => `${schemaFolder(identity)}/gen-${generation}/data.json`;

const problem = (kind: CacheProblem["kind"], message: string) => ({
	problem: { kind, message },
});

/** A JSON object of the given kind and format, or why not. */
function document(text: string, kind: string): Parsed<Record<string, unknown>> {
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		return problem("corrupt", `${kind}: not JSON`);
	}
	if (!isRecord(json) || json.kind !== kind) {
		return problem("corrupt", `${kind}: not a ${kind} file`);
	}
	if (json.format !== SCHEMA_CACHE_FORMAT) {
		return problem(
			"incompatible",
			`${kind}: format ${String(json.format)}, expected ${SCHEMA_CACHE_FORMAT}`,
		);
	}
	return { value: json };
}

/** Whether a file's recorded org and user are the expected ones. */
function sameIdentity(
	json: Record<string, unknown>,
	expected: OrgIdentity,
): boolean {
	return (
		id15(json.orgId) === expected.orgId && id15(json.userId) === expected.userId
	);
}

/** The binding an alias file records, for the alias asked. */
export function parseAliasBinding(
	text: string,
	alias: string,
): Parsed<AliasBinding> {
	const parsed = document(text, "alias");
	if (!parsed.value) {
		return parsed;
	}
	const json = parsed.value;
	const orgId = id15(json.orgId);
	const userId = id15(json.userId);
	if (
		typeof json.alias !== "string" ||
		json.alias.toLowerCase() !== alias.toLowerCase()
	) {
		return problem(
			"identity",
			`alias: records ${String(json.alias)}, not ${alias}`,
		);
	}
	if (!orgId || !userId || typeof json.resolvedAt !== "string") {
		return problem("corrupt", "alias: no org, user or time");
	}
	return {
		value: { alias: json.alias, orgId, userId, resolvedAt: json.resolvedAt },
	};
}

export function serializeAliasBinding(binding: AliasBinding): string {
	return JSON.stringify({
		format: SCHEMA_CACHE_FORMAT,
		kind: "alias",
		...binding,
	});
}

/** The schema pointer of an org and user, checked against them. */
export function parseSchemaPointer(
	text: string,
	expected: OrgIdentity,
): Parsed<SchemaPointer> {
	const parsed = document(text, "schema-pointer");
	if (!parsed.value) {
		return parsed;
	}
	const json = parsed.value;
	if (!sameIdentity(json, expected)) {
		return problem("identity", "schema pointer: another org or user");
	}
	const {
		generation,
		digest,
		capturedAt,
		isComplete,
		missingObjects,
		lastError,
	} = json;
	if (
		!Number.isSafeInteger(generation) ||
		(generation as number) < 1 ||
		typeof digest !== "string" ||
		!DIGEST.test(digest) ||
		typeof capturedAt !== "string" ||
		typeof isComplete !== "boolean" ||
		!isNameList(missingObjects) ||
		(lastError !== undefined && typeof lastError !== "string")
	) {
		return problem("corrupt", "schema pointer: malformed");
	}
	return {
		value: {
			...expected,
			generation: generation as number,
			digest,
			capturedAt,
			isComplete,
			missingObjects,
			...(lastError ? { lastError } : {}),
		},
	};
}

export function serializeSchemaPointer(pointer: SchemaPointer): string {
	return JSON.stringify({
		format: SCHEMA_CACHE_FORMAT,
		kind: "schema-pointer",
		...pointer,
	});
}

/**
 * A generation's text: the objects and fields one to a line, so that
 * definitions opening the file land on readable lines.
 */
export function serializeSchemaGeneration(
	identity: OrgIdentity,
	capturedAt: string,
	objects: ReadonlyArray<DescribedObject>,
): string {
	const lines = [
		`{"format":${SCHEMA_CACHE_FORMAT},"kind":"schema","orgId":${JSON.stringify(identity.orgId)},"userId":${JSON.stringify(identity.userId)},"capturedAt":${JSON.stringify(capturedAt)},"objects":[`,
	];
	objects.forEach((object, objectIndex) => {
		lines.push(`{"name":${JSON.stringify(object.name)},"fields":[`);
		object.fields.forEach((field, fieldIndex) => {
			const record = {
				name: field.name,
				type: field.type,
				...(field.referenceTo?.length
					? { referenceTo: field.referenceTo }
					: {}),
				...(field.relationshipName
					? { relationshipName: field.relationshipName }
					: {}),
			};
			const comma = fieldIndex < object.fields.length - 1 ? "," : "";
			lines.push(JSON.stringify(record) + comma);
		});
		const children = object.childRelationships?.length
			? `,"childRelationships":${JSON.stringify(object.childRelationships)}`
			: "";
		const comma = objectIndex < objects.length - 1 ? "," : "";
		lines.push(`]${children}}${comma}`);
	});
	lines.push("]}");
	return `${lines.join("\n")}\n`;
}

/**
 * A generation as a snapshot of `file`, whose digest the caller has checked
 * against `pointer`. Each field's offset is that of its entry, found in the
 * layout `serializeSchemaGeneration` writes; a file in another layout is
 * refused rather than given offsets that point elsewhere.
 */
export function parseSchemaGeneration(
	text: string,
	file: string,
	pointer: SchemaPointer,
): Parsed<SchemaSnapshot> {
	const parsed = document(text, "schema");
	if (!parsed.value) {
		return parsed;
	}
	const json = parsed.value;
	if (!sameIdentity(json, pointer)) {
		return problem("identity", "schema: another org or user");
	}
	if (!Array.isArray(json.objects)) {
		return problem("corrupt", "schema: no objects");
	}

	const locate = locator(text);
	const objects: SnapshotObject[] = [];
	for (const object of json.objects) {
		if (
			!isRecord(object) ||
			!isName(object.name) ||
			!Array.isArray(object.fields) ||
			!isChildList(object.childRelationships)
		) {
			return problem("corrupt", "schema: malformed object");
		}
		if (locate(`{"name":${JSON.stringify(object.name)},"fields":[`) < 0) {
			return problem(
				"corrupt",
				`schema: ${object.name} not in the written layout`,
			);
		}

		const fields: SnapshotField[] = [];
		for (const field of object.fields) {
			if (
				!isRecord(field) ||
				!isName(field.name) ||
				typeof field.type !== "string" ||
				!DESCRIBE_TYPE.test(field.type) ||
				(field.referenceTo !== undefined && !isNameList(field.referenceTo)) ||
				(field.relationshipName !== undefined &&
					!isName(field.relationshipName))
			) {
				return problem("corrupt", `schema: malformed field of ${object.name}`);
			}
			const offset = locate(`{"name":${JSON.stringify(field.name)},"type":`);
			if (offset < 0) {
				return problem(
					"corrupt",
					`schema: ${object.name}.${field.name} not in the written layout`,
				);
			}
			fields.push({
				name: field.name,
				type: field.type,
				...(field.referenceTo ? { referenceTo: field.referenceTo } : {}),
				...(field.relationshipName
					? { relationshipName: field.relationshipName }
					: {}),
				offset,
				position: locate.position(offset),
			});
		}
		objects.push({
			name: object.name,
			fields,
			...(object.childRelationships
				? { childRelationships: object.childRelationships }
				: {}),
		});
	}

	return {
		value: {
			origin: {
				orgId: pointer.orgId,
				userId: pointer.userId,
				capturedAt: pointer.capturedAt,
				isComplete: pointer.isComplete,
				missingObjects: pointer.missingObjects,
				...(pointer.lastError ? { lastError: pointer.lastError } : {}),
				file,
				generation: pointer.generation,
			},
			objects,
		},
	};
}

/**
 * Finds strings in a text in order, each after the last found, and gives
 * positions of increasing offsets without scanning from the start again.
 */
function locator(text: string) {
	let cursor = 0;
	let line = 0;
	let lineStart = 0;
	const locate = (needle: string): number => {
		const found = text.indexOf(needle, cursor);
		if (found >= 0) {
			cursor = found + needle.length;
		}
		return found;
	};
	return Object.assign(locate, {
		position(offset: number): Position {
			for (;;) {
				const next = text.indexOf("\n", lineStart);
				if (next < 0 || next >= offset) {
					break;
				}
				lineStart = next + 1;
				line++;
			}
			return { line, column: offset - lineStart };
		},
	});
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isName = (value: unknown): value is string =>
	typeof value === "string" && API_NAME.test(value);

const isNameList = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every(isName);

const isChildList = (
	value: unknown,
): value is SnapshotObject["childRelationships"] =>
	value === undefined ||
	(Array.isArray(value) &&
		value.every(
			(child) =>
				isRecord(child) &&
				isName(child.name) &&
				isName(child.childObject) &&
				isName(child.field),
		));
