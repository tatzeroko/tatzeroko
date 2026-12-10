import type { Position } from "../apex/position";
import type { SnapshotObject, SnapshotOrigin } from "./sobject-index";

/**
 * The scheme of read-only documents that show what Tatzeroko knows from an
 * org, such as one object of a schema snapshot. The language server serves
 * their text; nothing is written anywhere.
 */
export const ORG_DOCUMENT_SCHEME = "tatzeroko-org";

/** What an org document shows: one object of one snapshot generation. */
export type OrgDocumentAddress = {
	readonly orgId: string;
	readonly userId: string;
	readonly generation: number;
	readonly object: string;
};

/** An object document's text, and where each field's name is in it. */
export type RenderedObject = {
	readonly text: string;
	/** Where each of the object's fields is named, in the object's order. */
	readonly fields: ReadonlyArray<{
		readonly offset: number;
		readonly position: Position;
	}>;
};

const ADDRESS = new RegExp(
	`^${ORG_DOCUMENT_SCHEME}:/([0-9A-Za-z]{15})/([0-9A-Za-z]{15})/(\\d{1,9})/([A-Za-z][A-Za-z0-9_]*)$`,
);

/**
 * The URI of an object's document in the generation `origin` names. A
 * generation never changes once written, so neither does the document, and
 * a range an answer gives into it stays valid for as long as it is served.
 */
export const orgObjectUri = (
	origin: Pick<SnapshotOrigin, "orgId" | "userId" | "generation">,
	object: string,
): string =>
	`${ORG_DOCUMENT_SCHEME}:/${origin.orgId}/${origin.userId}/${origin.generation}/${object}`;

/** What an org document URI addresses, or undefined for any other text. */
export function parseOrgDocumentUri(
	uri: string,
): OrgDocumentAddress | undefined {
	const match = ADDRESS.exec(uri);
	if (!match) {
		return undefined;
	}
	const [, orgId, userId, generation, object] = match;
	return { orgId, userId, generation: Number(generation), object };
}

/**
 * The document of one snapshot object: where it came from, then a line per
 * field with its describe type, then its child relationships.
 *
 * The text depends only on what a generation fixes (its org, user, number and
 * data), never on the pointer's status, which a sync rewrites in place. So
 * one URI always has one text, and the offsets core computed while indexing
 * hold for the text served later, from any read of that generation.
 */
export function renderSnapshotObject(
	object: SnapshotObject,
	origin: Pick<SnapshotOrigin, "orgId" | "userId" | "generation">,
): RenderedObject {
	const lines: string[] = [
		`// ${object.name}, from Tatzeroko's org schema snapshot. Read-only.`,
		`// Org ${origin.orgId}, user ${origin.userId}, generation ${origin.generation}.`,
		"// Fields are those this user could see; a project's own metadata comes first.",
		"",
		object.name,
	];

	const fields: { offset: number; position: Position }[] = [];
	let offset = lines.reduce((sum, line) => sum + line.length + 1, 0);
	const push = (line: string) => {
		lines.push(line);
		offset += line.length + 1;
	};

	for (const field of object.fields) {
		// The name starts after the line's tab.
		fields.push({
			offset: offset + 1,
			position: { line: lines.length, column: 1 },
		});
		const targets = field.referenceTo?.join(" or ");
		push(
			`\t${field.name}: ${field.type}${targets ? ` to ${targets}` : ""}${field.relationshipName ? `, relationship ${field.relationshipName}` : ""}`,
		);
	}

	const children = object.childRelationships ?? [];
	if (children.length > 0) {
		push("Child relationships");
		for (const child of children) {
			push(`\t${child.name}: ${child.childObject}.${child.field}`);
		}
	}

	return { text: `${lines.join("\n")}\n`, fields };
}
