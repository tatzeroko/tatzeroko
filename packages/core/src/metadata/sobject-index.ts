import type { ApexDescribed } from "../apex/engine";
import { type Position, positionAt } from "../apex/position";
import type { SalesforceProject, WorkspaceModel } from "../workspace/model";
import { normalizePath } from "../workspace/paths";
import { blankXmlComments } from "./named";
import { orgObjectUri, renderSnapshotObject } from "./org-documents";

/** A field from source metadata or from a describe file. */
export type SObjectField = {
	/**
	 * API name as its project writes it, without the namespace prefix, except
	 * in a view from outside the namespace, which adds it.
	 */
	readonly name: string;
	/** Metadata type, e.g. `Text`. Empty for described fields. */
	readonly type: string;
	/** Apex type, when the field comes from a describe. */
	readonly apexType?: string;
	/** The object a lookup or master-detail field refers to. */
	readonly referenceTo?: string;
	/** The child relationship name a lookup gives its parent, without `__r`. */
	readonly relationshipName?: string;
	/**
	 * For a roll-up summary field: its operation in lower case (`count`,
	 * `sum`, `min`, `max`) and the summarized field as written
	 * (`Child__c.Amount__c`), which COUNT has none of.
	 */
	readonly summary?: {
		readonly operation: string;
		readonly summarizedField?: string;
	};
	readonly file: string;
	/** Offset of the name in `file`. */
	readonly offset: number;
	/**
	 * Length of the name at `offset`, when `name` is longer: a view from
	 * outside the namespace prefixes `name`, not the file.
	 */
	readonly nameLength?: number;
	readonly position: Position;
	/**
	 * Where the field came from when not from the workspace: an org schema
	 * snapshot. Absent for source metadata and `.sfdx` describes.
	 */
	readonly origin?: SnapshotOrigin;
};

/**
 * The org, user and capture of a schema snapshot. A describe shows what the
 * authenticated user can see, so a field or object it lacks may still exist.
 */
export type SnapshotOrigin = {
	/** The org's 15-character ID. */
	readonly orgId: string;
	/** The user's 15-character ID. */
	readonly userId: string;
	/** When the snapshot was taken, as an ISO 8601 or HTTP date. */
	readonly capturedAt: string;
	/** False when some objects could not be described; see `missingObjects`. */
	readonly isComplete: boolean;
	readonly missingObjects: ReadonlyArray<string>;
	/** The kind of the last sync's failure, when it kept this snapshot. */
	readonly lastError?: string;
	/** The snapshot's data file in the cache. */
	readonly file: string;
	/**
	 * The cache generation it was read from. Definitions of its fields open
	 * that generation's read-only object documents (`orgObjectUri`).
	 */
	readonly generation: number;
};

/** A field of an object, as an org's describe gives it. */
export type SnapshotField = {
	readonly name: string;
	/** The describe's field type: `string`, `double`, `reference`, … */
	readonly type: string;
	/** The objects a reference may point to; several for a polymorphic one. */
	readonly referenceTo?: ReadonlyArray<string>;
	/** The parent relationship a reference gives its object: `Account`, `Parent__r`. */
	readonly relationshipName?: string;
	/** Offset of the field's entry in the snapshot's file. */
	readonly offset: number;
	readonly position: Position;
};

/** An object of a schema snapshot. */
export type SnapshotObject = {
	readonly name: string;
	readonly fields: ReadonlyArray<SnapshotField>;
	/** Relationships other objects' lookups give this one: `Children__r`. */
	readonly childRelationships?: ReadonlyArray<{
		readonly name: string;
		readonly childObject: string;
		/** The lookup on the child object. */
		readonly field: string;
	}>;
};

/** An org's schema as one user saw it, for the project bound to that org. */
export type SchemaSnapshot = {
	readonly origin: SnapshotOrigin;
	readonly objects: ReadonlyArray<SnapshotObject>;
};

/** Where an object the workspace has no metadata file for is declared. */
export type SObjectDeclaration = {
	readonly file: string;
	/** Offset of the object's name in `file`. */
	readonly offset: number;
	readonly length: number;
};

/** An object as one project sees it, its fields merged from every source. */
export type SObjectView = {
	readonly name: string;
	/** The object's own metadata file, when the workspace has one. */
	readonly file?: string;
	/**
	 * Where a describe file declares the object when the workspace has no
	 * metadata file for it.
	 */
	readonly declaration?: SObjectDeclaration;
	/** Fields as seen from the asking project, by lower-case API name. */
	readonly fields: ReadonlyMap<string, SObjectField>;
};

/** The fields of one describe file, by lower-case API name. */
type Described = {
	readonly root: string;
	readonly name: string;
	readonly fields: ReadonlyMap<string, SObjectField>;
	readonly declaration: SObjectDeclaration;
};

type SnapshotChild = NonNullable<SnapshotObject["childRelationships"]>[number];

/** A snapshot object's fields by lower-case name, relationships included. */
type SnapshotView = {
	readonly name: string;
	readonly fields: ReadonlyMap<string, SObjectField>;
	/** Child relationships by lower-case name, with `__r`. */
	readonly children: ReadonlyMap<string, SnapshotChild>;
};

/** What one object or field metadata file declares. */
type Source = { readonly object: string; readonly field?: SObjectField };

/**
 * Most views an index keeps. Apex edits do not drop them, so names asked
 * while typing add to them until the next SObject change. The largest
 * measured corpus, NPSP, keeps at most 1,265 (about 0.75 MB). Past the limit,
 * about fifteen times that, all are dropped at once and built again as
 * without them.
 */
export const VIEW_LIMIT = 20_000;

/** A field's metadata file; the capture is its object. */
const FIELD_FILE = /\/objects\/([^/]+)\/fields\/[^/]+\.field-meta\.xml$/;
/** An object's own metadata file; the capture is the object. */
const OBJECT_FILE = /\/objects\/([^/]+)\/[^/]+\.object-meta\.xml$/;

/**
 * Classes the Salesforce extension writes to describe an org's objects. They are
 * only read, and only used for the project they belong to.
 */
const DESCRIBE_FILE =
	/^(.*)\/\.sfdx\/tools\/sobjects\/(?:standardObjects|customObjects)\/([^/]+)\.cls$/;

export const isDescribeFile = (path: string) => DESCRIBE_FILE.test(path);

/** An object or field metadata file. */
export const isSObjectFile = (path: string) =>
	FIELD_FILE.test(path) || OBJECT_FILE.test(path);

/** The trimmed text of the first `<name>` element, or undefined. */
const tagValue = (xml: string, name: string) =>
	new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`).exec(xml)?.[1];

/**
 * The objects that have the fields declared on `Activity`, which has no
 * records of its own.
 */
export const ACTIVITY_OBJECTS = ["Task", "Event"] as const;

/** Whether two optional names are equal, ignoring case as Salesforce does. */
const sameName = (a: string | undefined, b: string | undefined) =>
	a?.toLowerCase() === b?.toLowerCase();

/**
 * Whether two declarations of one field say the same thing, whatever file or
 * position they come from. Names are compared without case, as Salesforce
 * compares API names: a lookup to `Thing__c` and one to `thing__c` agree.
 */
function sameDeclaration(a: SObjectField, b: SObjectField): boolean {
	return (
		sameName(a.name, b.name) &&
		sameName(a.type, b.type) &&
		sameName(a.referenceTo, b.referenceTo) &&
		sameName(a.relationshipName, b.relationshipName) &&
		sameName(a.summary?.operation, b.summary?.operation) &&
		sameName(a.summary?.summarizedField, b.summary?.summarizedField)
	);
}

/**
 * Objects and fields declared as source metadata, and those described by the
 * Salesforce extension's generated classes. Source metadata outranks a describe.
 */
export class SObjectIndex {
	private readonly files = new Map<string, Source>();
	private readonly described = new Map<string, Described>();
	/** Project root and lower-case object name to the describe file. */
	private readonly describedBy = new Map<string, string>();
	/** Project root to its org snapshot's objects, by lower-case name. */
	private readonly snapshots = new Map<string, Map<string, SnapshotView>>();
	/** One copy of each field and object name, which many objects repeat. */
	private readonly names = new Map<string, string>();
	/** Lower-case object name to the files that mention it. */
	private readonly byObject = new Map<string, Set<string>>();
	/**
	 * Views `object` built, by asking project (undefined outside every
	 * project) and lower-case object name, misses included. Resolution asks
	 * for the same few objects, and for every type name, again and again, and
	 * each view merges every file of its object. A view depends only on the
	 * asking project, the model and the indexed files, so every change to the
	 * index or model drops them all. See {@link VIEW_LIMIT}.
	 */
	private readonly views = new Map<
		SalesforceProject | undefined,
		Map<string, SObjectView | undefined>
	>();
	private viewCount = 0;

	/**
	 * `describe` reads what describe classes declare, as the engine's
	 * `describeObjects` does; without it, none is known.
	 */
	constructor(
		private model: WorkspaceModel,
		private readonly describe: (
			texts: ReadonlyArray<string>,
		) => ReadonlyArray<ApexDescribed | undefined> | undefined = () => undefined,
	) {}

	/** The kept copy of a name, in lower case. */
	private keyFor(name: string): string {
		const key = name.toLowerCase();
		const known = this.names.get(key);
		if (known === undefined) {
			this.names.set(key, key);
		}
		return known ?? key;
	}

	/** The number of indexed source metadata files; describe files are not counted. */
	get size() {
		return this.files.size;
	}

	/**
	 * Replaces the model used to find each file's project; entries stay, kept
	 * views go.
	 */
	setModel(model: WorkspaceModel) {
		this.model = model;
		this.forgetViews();
	}

	/**
	 * Gives the project at `root` an org schema snapshot, or takes it away
	 * with undefined. While a project has one, its `.sfdx` describes are not
	 * used: they come from an org Tatzeroko cannot identify.
	 */
	setSnapshot(root: string, snapshot: SchemaSnapshot | undefined) {
		const key = normalizePath(root);
		this.forgetViews();
		if (!snapshot) {
			this.snapshots.delete(key);
			return;
		}
		const objects = new Map<string, SnapshotView>();
		for (const object of snapshot.objects) {
			objects.set(
				this.keyFor(object.name),
				snapshotView(object, snapshot.origin),
			);
		}
		this.snapshots.set(key, objects);
	}

	*paths(): Generator<string> {
		yield* this.files.keys();
		yield* this.described.keys();
	}

	/**
	 * Indexes an object, field or describe file, replacing what was known of
	 * it. A field file without `<fullName>` is left out.
	 */
	update(path: string, text: string) {
		const file = normalizePath(path);
		this.remove(file);
		// What the file declares now may answer a question kept as a miss.
		this.forgetViews();

		const describeMatch = DESCRIBE_FILE.exec(file);
		if (describeMatch) {
			this.updateDescribed(
				file,
				describeMatch[1],
				text,
				this.describe([text])?.[0],
			);
			return;
		}

		const xml = blankXmlComments(text);
		const match = FIELD_FILE.exec(file) ?? OBJECT_FILE.exec(file);
		if (!match) {
			return;
		}

		const object = match[1];
		let field: SObjectField | undefined;
		if (FIELD_FILE.test(file)) {
			const name = tagValue(xml, "fullName");
			if (!name) {
				return;
			}
			const type = tagValue(xml, "type") ?? "";
			const referenceTo = tagValue(xml, "referenceTo");
			const relationshipName = tagValue(xml, "relationshipName");
			const operation = tagValue(xml, "summaryOperation")?.toLowerCase();
			const summarizedField = tagValue(xml, "summarizedField");
			const offset = Math.max(0, xml.indexOf(name, xml.indexOf("<fullName>")));
			field = {
				name,
				type,
				...(referenceTo ? { referenceTo } : {}),
				...(relationshipName ? { relationshipName } : {}),
				...(type.toLowerCase() === "summary" && operation
					? {
							summary: {
								operation,
								...(summarizedField ? { summarizedField } : {}),
							},
						}
					: {}),
				file,
				offset,
				position: positionAt(xml, offset),
			};
		}

		this.files.set(file, { object, ...(field ? { field } : {}) });
		const objectKey = object.toLowerCase();
		const filesOfObject = this.byObject.get(objectKey);
		if (filesOfObject) {
			filesOfObject.add(file);
		} else {
			this.byObject.set(objectKey, new Set([file]));
		}
	}

	/**
	 * Indexes describe files, as `update` would one after another, with their
	 * classes read together. Each path must be a describe file's.
	 */
	updateDescribedFiles(
		files: ReadonlyArray<readonly [path: string, text: string]>,
	) {
		if (files.length === 0) {
			return;
		}
		const described = this.describe(files.map(([, text]) => text));
		for (const [index, [path, text]] of files.entries()) {
			const file = normalizePath(path);
			const match = DESCRIBE_FILE.exec(file);
			if (!match) {
				throw new Error(`not a describe file: ${file}`);
			}
			this.remove(file);
			this.forgetViews();
			this.updateDescribed(file, match[1], text, described?.[index]);
		}
	}

	/** Indexes the fields of a describe file's class, for the project at `root`. */
	private updateDescribed(
		file: string,
		root: string,
		text: string,
		type: ApexDescribed | undefined,
	) {
		if (!type) {
			return;
		}

		const fields = new Map<string, SObjectField>();
		let line = 0;
		let lineStart = 0;
		for (const [name, apexType, offset] of type.fields) {
			// Fields are in order, so the file is walked once.
			for (;;) {
				const next = text.indexOf("\n", lineStart);
				if (next < 0 || next >= offset) {
					break;
				}
				lineStart = next + 1;
				line++;
			}
			fields.set(this.keyFor(name), {
				name,
				type: "",
				apexType,
				file,
				offset,
				position: { line, column: offset - lineStart },
			});
		}

		this.described.set(file, {
			root,
			name: type.name,
			fields,
			declaration: { file, offset: type.offset, length: type.name.length },
		});
		this.describedBy.set(`${root}\0${type.name.toLowerCase()}`, file);
	}

	/** Forgets a file. Returns true when it was indexed. */
	remove(path: string): boolean {
		const file = normalizePath(path);
		const described = this.described.get(file);
		if (described) {
			this.forgetViews();
			this.described.delete(file);
			// Another describe file of the same object may have replaced it.
			const key = `${described.root}\0${described.name.toLowerCase()}`;
			if (this.describedBy.get(key) === file) {
				this.describedBy.delete(key);
			}
			return true;
		}

		const source = this.files.get(file);
		if (!source) {
			return false;
		}

		this.forgetViews();
		this.files.delete(file);
		const objectKey = source.object.toLowerCase();
		const filesOfObject = this.byObject.get(objectKey);
		filesOfObject?.delete(file);
		if (filesOfObject?.size === 0) {
			this.byObject.delete(objectKey);
		}

		return true;
	}

	/**
	 * The project whose metadata and dependencies a file sees, which is what
	 * an object's view depends on: `object` keeps its views by this key.
	 * Undefined outside every project.
	 */
	askingProject(fromFile: string): SalesforceProject | undefined {
		return this.model.projectOf(fromFile);
	}

	/**
	 * An object as code in `fromFile` can name it, or undefined if unknown.
	 * Metadata of every project contributes, its names prefixed with the
	 * namespace unless that is the asker's own; in the asker's own namespace,
	 * only its project and those it declares a dependency on count. A field
	 * that files in reach declare differently, such as a lookup in one package
	 * directory and a checkbox in another, is left out, and the describe file
	 * does not fill it in. The asker's describe file fills in fields that no
	 * metadata declares, and the types of fields whose metadata gives none.
	 */
	object(name: string, fromFile: string): SObjectView | undefined {
		const from = this.model.projectOf(fromFile);
		const wanted = name.toLowerCase();
		const viewsOfProject = this.views.get(from);
		const known = viewsOfProject?.get(wanted);
		if (known !== undefined || viewsOfProject?.has(wanted)) {
			return known;
		}

		const view = this.buildView(wanted, from);
		if (this.viewCount >= VIEW_LIMIT) {
			this.forgetViews();
		}
		// Read again: dropping the views also dropped `viewsOfProject`.
		const views = this.views.get(from) ?? new Map();
		this.views.set(from, views);
		views.set(wanted, view);
		this.viewCount++;
		return view;
	}

	/** Drops every kept view; the next questions build them again. */
	private forgetViews() {
		this.views.clear();
		this.viewCount = 0;
	}

	/** `object` without the kept views: `wanted` is lower case. */
	private buildView(
		wanted: string,
		from: SalesforceProject | undefined,
	): SObjectView | undefined {
		const fields = new Map<string, SObjectField>();
		let displayName: string | undefined;
		let objectFile: string | undefined;
		let declaration: SObjectDeclaration | undefined;
		// Keys in a fixed order, so that the answer depends on the files, not on
		// the order they were indexed or edited in.
		const namespaces = new Map(
			this.model.projects.map(({ namespace }) => [
				namespace.toLowerCase(),
				namespace,
			]),
		);
		// Fields that in-reach files declare differently: no answer for them.
		const conflicts = new Set<string>();

		for (const namespace of [...namespaces.keys()].sort()) {
			const isOwnNamespace =
				namespace === (from?.namespace.toLowerCase() ?? "");
			const prefix = namespace && !isOwnNamespace ? `${namespace}__` : "";
			// A managed field can extend an object it does not own, e.g. Account.
			const localNames = new Set([wanted]);
			if (prefix && wanted.startsWith(prefix)) {
				localNames.add(wanted.slice(prefix.length));
			}

			for (const local of localNames) {
				const filesOfObject = [...(this.byObject.get(local) ?? [])].sort();
				for (const file of filesOfObject) {
					const project = this.model.projectOf(file);
					if ((project?.namespace.toLowerCase() ?? "") !== namespace) {
						continue;
					}
					// An unrelated project of the same namespace is another org: its
					// fields would pass for the asker's own.
					if (isOwnNamespace && from && !this.model.reaches(from, file)) {
						continue;
					}
					const source = this.files.get(file);
					if (!source) {
						continue;
					}
					const isCustom = /__\w+$/.test(source.object);
					// Unprefixed custom names belong to the asker's own namespace.
					if (isCustom && prefix && local === wanted) {
						continue;
					}

					displayName ??= isCustom ? prefix + source.object : source.object;
					if (!source.field && OBJECT_FILE.test(file)) {
						objectFile ??= file;
					}
					if (source.field) {
						const { referenceTo } = source.field;
						// A lookup names a custom object of its own namespace unprefixed.
						const isUnprefixedCustom =
							prefix !== "" &&
							referenceTo !== undefined &&
							/__\w+$/.test(referenceTo) &&
							!referenceTo.toLowerCase().startsWith(prefix);
						const key = prefix + source.field.name.toLowerCase();
						const entry: SObjectField = {
							...source.field,
							name: prefix + source.field.name,
							...(prefix ? { nameLength: source.field.name.length } : {}),
							...(isUnprefixedCustom
								? { referenceTo: prefix + referenceTo }
								: {}),
						};
						const earlier = fields.get(key);
						if (!earlier) {
							fields.set(key, entry);
						} else if (!sameDeclaration(earlier, entry)) {
							conflicts.add(key);
						}
						// An identical duplicate keeps the first file in sorted order.
					}
				}
			}
		}
		for (const key of conflicts) {
			fields.delete(key);
		}

		// `Task` and `Event` have `Activity`'s fields too; their own come first.
		const activityObject = ACTIVITY_OBJECTS.find(
			(object) => object.toLowerCase() === wanted,
		);
		if (activityObject) {
			const shared = this.buildView("activity", from)?.fields ?? new Map();
			for (const [key, field] of shared) {
				if (!fields.has(key) && !conflicts.has(key)) {
					fields.set(key, field);
					displayName ??= activityObject;
				}
			}
		}

		// Describes belong to a project; a file outside all has none. An org
		// snapshot replaces the project's `.sfdx` describes.
		const snapshot = from && this.snapshots.get(from.root);
		const describeFile =
			from && !snapshot && this.describedBy.get(`${from.root}\0${wanted}`);
		const described =
			snapshot?.get(wanted) ??
			(describeFile ? this.described.get(describeFile) : undefined);
		if (described) {
			displayName ??= described.name;
			// Without metadata of its own, the describe declares the object.
			if ("declaration" in described) {
				declaration ??= described.declaration;
			}
			// Source metadata is nearer to the code than the last describe, but
			// a retrieved standard field often has no type; the describe's stands.
			for (const [key, field] of described.fields) {
				if (conflicts.has(key)) {
					continue;
				}
				const declared = fields.get(key);
				if (!declared) {
					fields.set(key, field);
				} else if (declared.type === "" && !declared.apexType) {
					fields.set(key, { ...declared, apexType: field.apexType });
				}
			}
		}

		if (displayName === undefined) {
			return undefined;
		}
		if (!objectFile) {
			return {
				name: displayName,
				...(declaration ? { declaration } : {}),
				fields,
			};
		}

		return { name: displayName, file: objectFile, fields };
	}

	/**
	 * Every object code in `fromFile` can name, as `object` names it there,
	 * sorted. Built from the indexed files' objects, each looked up as the
	 * asker would write it: prefixed with the namespace of another one's
	 * custom object, and from the asker's own describe files.
	 */
	objectNames(fromFile: string): string[] {
		const from = this.model.projectOf(fromFile);
		const ownNamespace = from?.namespace.toLowerCase() ?? "";
		const candidates = new Set<string>();
		for (const [object, files] of this.byObject) {
			for (const file of files) {
				const namespace =
					this.model.projectOf(file)?.namespace.toLowerCase() ?? "";
				const isPrefixed =
					namespace !== "" &&
					namespace !== ownNamespace &&
					/__\w+$/.test(object) &&
					!object.startsWith(`${namespace}__`);
				candidates.add(isPrefixed ? `${namespace}__${object}` : object);
			}
		}
		const snapshot = from && this.snapshots.get(from.root);
		if (snapshot) {
			for (const object of snapshot.keys()) {
				candidates.add(object);
			}
		} else if (from) {
			const prefix = `${from.root}\0`;
			for (const key of this.describedBy.keys()) {
				if (key.startsWith(prefix)) {
					candidates.add(key.slice(prefix.length));
				}
			}
		}

		// `Activity` cannot be queried; its fields are those of `Task` and `Event`.
		if (candidates.delete("activity")) {
			for (const object of ACTIVITY_OBJECTS) {
				candidates.add(object.toLowerCase());
			}
		}

		const names = new Set<string>();
		for (const candidate of candidates) {
			const view = this.object(candidate, fromFile);
			if (view) {
				names.add(view.name);
			}
		}
		return [...names].sort((a, b) => a.localeCompare(b));
	}

	/**
	 * The child relationships of an object (`Children__r`) that
	 * `childRelationship` resolves from `fromFile`: each given by exactly one
	 * lookup the asker reaches, named as it writes it. Sorted.
	 */
	childRelationshipNames(object: string, fromFile: string): string[] {
		const target = object.toLowerCase();
		const project = this.model.projectOf(fromFile);
		const names = new Set<string>();
		for (const { field } of this.files.values()) {
			if (!field?.relationshipName || !field.referenceTo) {
				continue;
			}
			const prefix = this.namePrefix(project, field.file);
			if (prefix === undefined) {
				continue;
			}
			if (
				this.referenceName(field.referenceTo, prefix).toLowerCase() !== target
			) {
				continue;
			}
			// Named as the lookup that answers writes it, once.
			const name = `${prefix}${field.relationshipName}__r`;
			if (
				this.childRelationship(object, name, fromFile)?.field.file ===
				field.file
			) {
				names.add(name);
			}
		}
		const children = this.snapshotOf(fromFile)?.get(target)?.children;
		for (const child of children?.values() ?? []) {
			if (this.childRelationship(object, child.name, fromFile)) {
				names.add(child.name);
			}
		}
		// A standard relationship is a list field in the parent's describe.
		const parent = this.object(object, fromFile);
		for (const field of parent?.fields.values() ?? []) {
			if (
				isDescribeFile(field.file) &&
				/^List\s*</i.test(field.apexType ?? "") &&
				this.childRelationship(object, field.name, fromFile)
			) {
				names.add(field.name);
			}
		}
		return [...names].sort((a, b) => a.localeCompare(b));
	}

	/** A field, also reached by relationship name (`Parent__r`). */
	field(
		object: string,
		field: string,
		fromFile: string,
	): SObjectField | undefined {
		const view = this.object(object, fromFile);
		if (!view) {
			return undefined;
		}

		const wanted = field.toLowerCase();
		const declared = view.fields.get(wanted);
		if (declared !== undefined) {
			return declared;
		}
		if (!wanted.endsWith("__r")) {
			return undefined;
		}

		// `Parent__r` is the relationship of the lookup `Parent__c`.
		return view.fields.get(`${wanted.slice(0, -1)}c`);
	}

	/**
	 * The prefix metadata in a file carries when a project names it: empty for
	 * the project's own or a dependency's of its namespace, the namespace and
	 * `__` for a dependency's of another one, undefined for one it does not
	 * reach. Outside every project, only files outside every project.
	 */
	private namePrefix(
		project: SalesforceProject | undefined,
		file: string,
	): string | undefined {
		const owner = this.model.projectOf(file);
		if (!project || !owner) {
			return owner === project ? "" : undefined;
		}
		const namespace = owner.namespace.toLowerCase();
		if (namespace === project.namespace.toLowerCase()) {
			return this.model.reaches(project, file) ? "" : undefined;
		}
		// A name written with another namespace says which package it means,
		// so only a dependency the project declares may answer to it.
		if (namespace === "" || !this.model.reaches(project, file)) {
			return undefined;
		}
		return `${namespace}__`;
	}

	/**
	 * A lookup's `referenceTo` as a project names it: a custom object of
	 * another namespace takes that namespace's prefix, as its view does.
	 */
	private referenceName(referenceTo: string, prefix: string): string {
		return prefix &&
			/__\w+$/.test(referenceTo) &&
			!referenceTo.toLowerCase().startsWith(prefix)
			? prefix + referenceTo
			: referenceTo;
	}

	/**
	 * A lookup as a project names it: prefixed names are the view's, so the
	 * child object of a managed relationship is named as the asker writes it
	 * while the definition still spans the file's own text.
	 */
	private namedField(field: SObjectField, prefix: string): SObjectField {
		if (!prefix) {
			return field;
		}
		return {
			...field,
			name: prefix + field.name,
			nameLength: field.name.length,
			...(field.referenceTo
				? { referenceTo: this.referenceName(field.referenceTo, prefix) }
				: {}),
		};
	}

	/**
	 * The lookup behind a child relationship (`parent.Children__r`), and the
	 * child object it is on. Undefined unless exactly one lookup the asker
	 * reaches gives the parent that relationship, named as the asker writes
	 * it: unprefixed from its project or a dependency of its namespace, and
	 * with the namespace prefix from a dependency of another one
	 * ({@link namePrefix}). A lookup counts only where the child's
	 * {@link object} view answers that field from the same file, so a field
	 * declared differently in reach gives no relationship, and identical
	 * duplicates give one.
	 */
	childRelationship(
		object: string,
		relationship: string,
		fromFile: string,
	): { readonly object: string; readonly field: SObjectField } | undefined {
		if (!/__r$/i.test(relationship)) {
			// A standard relationship is a list field in the parent's describe:
			// `List<Contact> Contacts` under `Account`.
			return this.describedChild(object, relationship, fromFile);
		}

		const wanted = relationship.slice(0, -3).toLowerCase();
		const target = object.toLowerCase();
		const project = this.model.projectOf(fromFile);
		const found: { object: string; field: SObjectField }[] = [];
		for (const { object: child, field } of this.files.values()) {
			if (!field?.relationshipName || !field.referenceTo) {
				continue;
			}
			const prefix = this.namePrefix(project, field.file);
			if (prefix === undefined) {
				continue;
			}
			if (
				`${prefix}${field.relationshipName}`.toLowerCase() !== wanted ||
				this.referenceName(field.referenceTo, prefix).toLowerCase() !== target
			) {
				continue;
			}
			const childObject =
				prefix && /__\w+$/.test(child) ? prefix + child : child;
			const named = this.namedField(field, prefix);
			const answered = this.object(childObject, fromFile)?.fields.get(
				named.name.toLowerCase(),
			);
			if (answered?.file !== field.file) {
				continue;
			}
			found.push({ object: childObject, field: named });
		}
		// Two lookups with the same relationship name cannot both be meant,
		// whether on two objects or on one.
		if (found.length > 0) {
			return found.length === 1 ? found[0] : undefined;
		}

		// Without one in the workspace, the project's org snapshot may know it.
		const child = this.snapshotOf(fromFile)
			?.get(target)
			?.children.get(`${wanted}__r`);
		if (!child) {
			return undefined;
		}
		const field = this.field(child.childObject, child.field, fromFile);
		return field ? { object: child.childObject, field } : undefined;
	}

	/**
	 * A child relationship a describe writes as a list field on the parent,
	 * such as `List<Contact> Contacts`: standard objects have no lookup
	 * metadata in the workspace, so their child relationship names come only
	 * from the describe. The child's lookup names the relationship when one
	 * matches; otherwise the list field itself is where the name is declared.
	 */
	private describedChild(
		object: string,
		relationship: string,
		fromFile: string,
	): { readonly object: string; readonly field: SObjectField } | undefined {
		const parent = this.object(object, fromFile);
		const declared = parent?.fields.get(relationship.toLowerCase());
		if (
			!declared?.apexType ||
			declared.name.toLowerCase() !== relationship.toLowerCase() ||
			!isDescribeFile(declared.file)
		) {
			return undefined;
		}
		const list = /^List\s*<\s*([\w.]+)\s*>$/i.exec(declared.apexType);
		if (!list) {
			return undefined;
		}
		const child = this.object(list[1], fromFile);
		if (!child) {
			return undefined;
		}
		const lookup = [...child.fields.values()].filter(
			(field) => field.name.toLowerCase() === `${object.toLowerCase()}id`,
		);
		const field = lookup.length === 1 ? lookup[0] : declared;
		return { object: child.name, field };
	}

	/** The org snapshot of the project a file belongs to. */
	private snapshotOf(fromFile: string) {
		const project = this.model.projectOf(fromFile);
		return project && this.snapshots.get(project.root);
	}

	/** `parent.Children__r`, from the child's lookup. */
	private childType(
		object: string,
		relationship: string,
		fromFile: string,
	): string | undefined {
		const child = this.childRelationship(object, relationship, fromFile);
		return child ? `List<${child.object}>` : undefined;
	}

	/**
	 * The object a field leads to along a path (`Parent__r.Name`,
	 * `Account.Name`): its lookup's `referenceTo`, or for a described field
	 * its Apex type when that names one object (not `SObject`, `Name` or a
	 * list). Empty when the field leads nowhere decided.
	 */
	target(field: SObjectField, fromFile: string): string {
		if (field.referenceTo) {
			return field.referenceTo;
		}

		const type = field.apexType;
		if (!type || !/^\w+$/.test(type) || /^sobject$/i.test(type)) {
			return "";
		}

		return this.object(type, fromFile) ? type : "";
	}

	/**
	 * Apex type of a field access, for chained resolution: a described field's
	 * Apex type; for a `__r` field, its `referenceTo` or else `SObject`; or the
	 * type its metadata type maps to. A name no field has but a child
	 * relationship does gives `List<Child>`. Undefined for a name neither has,
	 * and for a metadata type that is missing or not known here.
	 */
	fieldType(
		object: string,
		field: string,
		fromFile: string,
	): string | undefined {
		const found = this.field(object, field, fromFile);
		if (!found) {
			return this.childType(object, field, fromFile);
		}
		if (found.apexType) {
			return found.apexType;
		}
		if (field.toLowerCase().endsWith("__r")) {
			return found.referenceTo ?? "SObject";
		}
		return apexTypeOf(this.valueType(found));
	}

	/**
	 * The metadata type of a field's values: its own type, or for a roll-up
	 * summary the type its operation gives. COUNT and SUM give `Number`, as
	 * SUM takes only numeric fields; MIN and MAX give the summarized field's
	 * type, one of those Salesforce allows them (number, currency, percent,
	 * date, date/time). Empty when that is not established: a missing or
	 * unknown operation; a summarized field that is missing, malformed or does
	 * not resolve from the roll-up's own file; or one of another type, such as
	 * text or another roll-up.
	 */
	valueType(field: SObjectField): string {
		if (field.type.toLowerCase() !== "summary") {
			return field.type;
		}

		const { operation, summarizedField } = field.summary ?? {};
		if (operation === "count" || operation === "sum") {
			return "Number";
		}
		if ((operation !== "min" && operation !== "max") || !summarizedField) {
			return "";
		}

		const [object, name, ...rest] = summarizedField.split(".");
		if (!object || !name || rest.length > 0) {
			return "";
		}
		// Seen from the roll-up's own file: its declaration decides its type.
		const summarized = this.field(object, name, field.file);
		const type = summarized?.type || metadataTypeOfApex(summarized?.apexType);
		return MIN_MAX_TYPES.has(type.toLowerCase()) ? type : "";
	}
}

/**
 * A snapshot object's fields as `object` merges them: each field typed by its
 * describe type, and each reference also under its relationship name
 * (`Account`, `Parent__r`), typed as its object when it names only one.
 */
function snapshotView(
	object: SnapshotObject,
	origin: SnapshotOrigin,
): SnapshotView {
	const fields = new Map<string, SObjectField>();
	const relationships: SObjectField[] = [];
	// Definitions open the object's document, whose text is rendered again
	// identically when the editor asks for it.
	const file = orgObjectUri(origin, object.name);
	const { fields: located } = renderSnapshotObject(object, origin);
	for (const [index, field] of object.fields.entries()) {
		const { offset, position } = located[index];
		const only =
			field.referenceTo?.length === 1 ? field.referenceTo[0] : undefined;
		const apexType = DESCRIBE_APEX_TYPES.get(field.type.toLowerCase());
		fields.set(field.name.toLowerCase(), {
			name: field.name,
			type: "",
			...(apexType ? { apexType } : {}),
			...(only ? { referenceTo: only } : {}),
			file,
			offset,
			position,
			origin,
		});
		// A polymorphic relationship gets an entry too, without a type, so that
		// it is not read as its lookup's `Id`.
		if (field.relationshipName) {
			relationships.push({
				name: field.relationshipName,
				type: "",
				...(only ? { apexType: only, referenceTo: only } : {}),
				file,
				offset,
				position,
				origin,
			});
		}
	}
	// A field of the relationship's name outranks it.
	for (const relationship of relationships) {
		const key = relationship.name.toLowerCase();
		if (!fields.has(key)) {
			fields.set(key, relationship);
		}
	}

	const children = new Map<string, SnapshotChild>();
	for (const child of object.childRelationships ?? []) {
		if (/__r$/i.test(child.name)) {
			children.set(child.name.toLowerCase(), child);
		}
	}
	return { name: object.name, fields, children };
}

/**
 * Apex types of describe field types, by lower-case type. A type not listed
 * gets none rather than a likely one.
 */
const DESCRIBE_APEX_TYPES = new Map([
	["id", "Id"],
	["reference", "Id"],
	["string", "String"],
	["textarea", "String"],
	["picklist", "String"],
	["multipicklist", "String"],
	["combobox", "String"],
	["email", "String"],
	["phone", "String"],
	["url", "String"],
	["encryptedstring", "String"],
	["boolean", "Boolean"],
	["int", "Integer"],
	["long", "Long"],
	["double", "Decimal"],
	["currency", "Decimal"],
	["percent", "Decimal"],
	["date", "Date"],
	["datetime", "Datetime"],
	["time", "Time"],
	["base64", "Blob"],
	["location", "Location"],
	["address", "Address"],
	["anytype", "Object"],
]);

/** Field types MIN and MAX roll-ups take, by lower-case type. */
const MIN_MAX_TYPES = new Set([
	"number",
	"currency",
	"percent",
	"date",
	"datetime",
]);

/** The metadata type of a described field's Apex type, where MIN and MAX use it. */
const metadataTypeOfApex = (apexType: string | undefined): string => {
	switch (apexType?.toLowerCase()) {
		case "decimal":
		case "double":
		case "integer":
		case "long":
			return "Number";
		case "date":
			return "Date";
		case "datetime":
			return "DateTime";
		default:
			return "";
	}
};

/** Metadata field types whose values are text, by lower-case type. */
const TEXT_FIELD_TYPES = new Set([
	"text",
	"textarea",
	"longtextarea",
	"html",
	"email",
	"phone",
	"url",
	"picklist",
	"multiselectpicklist",
	"encryptedtext",
	"autonumber",
]);

/** Apex types of the other metadata field types, by lower-case type. */
const APEX_TYPES = new Map([
	["checkbox", "Boolean"],
	["currency", "Decimal"],
	["date", "Date"],
	["datetime", "Datetime"],
	["hierarchy", "Id"],
	["lookup", "Id"],
	["masterdetail", "Id"],
	["metadatarelationship", "Id"],
	["number", "Decimal"],
	["percent", "Decimal"],
	["time", "Time"],
	["location", "Location"],
]);

/** The Apex type of a metadata field type; undefined when it is not known. */
const apexTypeOf = (type: string): string | undefined => {
	const lowerType = type.toLowerCase();
	return TEXT_FIELD_TYPES.has(lowerType) ? "String" : APEX_TYPES.get(lowerType);
};

/**
 * TypeScript type of a field in JSON sent to a component, by the metadata
 * type of its values (see `SObjectIndex.valueType`).
 */
export function fieldTypeScript(type: string): string {
	switch (type.toLowerCase()) {
		case "checkbox":
			return "boolean";
		case "currency":
		case "number":
		case "percent":
			return "number";
		case "location":
			return "{ latitude: number; longitude: number }";
		default:
			// Text, dates, times and IDs all arrive as strings in JSON.
			return TEXT_FIELD_TYPES.has(type.toLowerCase()) ||
				APEX_TYPES.has(type.toLowerCase())
				? "string"
				: "unknown";
	}
}
