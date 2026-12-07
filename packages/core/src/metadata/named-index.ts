import type { SalesforceProject, WorkspaceModel } from "../workspace/model";
import { normalizePath } from "../workspace/paths";
import {
	type NamedDefinition,
	type NamedKind,
	namedDefinitions,
	namedKindOf,
} from "./named";

/** A named definition with the file and project that declare it. */
export type IndexedNamed = NamedDefinition & {
	readonly file: string;
	readonly project: SalesforceProject;
};

/**
 * A definition as `resolve` finds it by name. `fileOrder` and `index` place it
 * where a walk over every file, in index order, would meet it.
 */
type NamedEntry = {
	readonly definition: NamedDefinition;
	readonly file: string;
	readonly fileOrder: number;
	readonly index: number;
};

/** The order in which a walk over every file meets two entries. */
const byIndexOrder = (a: NamedEntry, b: NamedEntry) =>
	a.fileOrder - b.fileOrder || a.index - b.index;

/** Kind and lower-case name: what `resolve` asks for. */
const nameKey = (kind: NamedKind, name: string) =>
	`${kind}\0${name.toLowerCase()}`;

/** Labels, custom permissions, static resources and message channels. */
export class NamedIndex {
	private readonly files = new Map<string, ReadonlyArray<NamedDefinition>>();
	/**
	 * Definitions by kind and lower-case name, so that `resolve` reads only
	 * the definitions of one name instead of copying every definition of the
	 * workspace: a label reference search asks for every named import of
	 * every component and every label use it checks. Each list is in the
	 * order a walk over `files` would meet its definitions, which decides the
	 * order of answers. Kept in step with `files` by `update` and `remove`; it
	 * does not depend on the model.
	 */
	private readonly byName = new Map<string, NamedEntry[]>();
	/** When each indexed file was added: the order of `files`. */
	private readonly fileOrders = new Map<string, number>();
	private nextFileOrder = 0;

	constructor(private model: WorkspaceModel) {}

	/** Replaces the model used to find each file's project; entries stay. */
	setModel(model: WorkspaceModel) {
		this.model = model;
	}

	/**
	 * Returns true for any file of a definition kind, even one with no
	 * definitions; false for other files, which are not indexed.
	 */
	update(path: string, text: string): boolean {
		const file = normalizePath(path);
		if (namedKindOf(file) === undefined) {
			return false;
		}

		const definitions = namedDefinitions(file, text);
		this.forgetNames(file);
		// A file indexed again keeps its place, as it does in `files`.
		const fileOrder = this.fileOrders.get(file) ?? this.nextFileOrder++;
		this.fileOrders.set(file, fileOrder);
		this.files.set(file, definitions);

		const changedLists = new Set<NamedEntry[]>();
		for (const [index, definition] of definitions.entries()) {
			const key = nameKey(definition.kind, definition.name);
			const entry = { definition, file, fileOrder, index };
			const entries = this.byName.get(key);
			// Most names have one definition: a literal holds it without spare room.
			if (entries) {
				entries.push(entry);
				changedLists.add(entries);
			} else {
				this.byName.set(key, [entry]);
			}
		}
		for (const entries of changedLists) {
			entries.sort(byIndexOrder);
		}
		return true;
	}

	/** Forgets a file. Returns true when it was indexed. */
	remove(path: string): boolean {
		const file = normalizePath(path);
		this.forgetNames(file);
		this.fileOrders.delete(file);
		return this.files.delete(file);
	}

	/** Takes a file's definitions out of `byName`. */
	private forgetNames(file: string) {
		const keys = new Set(
			(this.files.get(file) ?? []).map(({ kind, name }) => nameKey(kind, name)),
		);
		for (const key of keys) {
			const remaining = (this.byName.get(key) ?? []).filter(
				(entry) => entry.file !== file,
			);
			if (remaining.length > 0) {
				this.byName.set(key, remaining);
			} else {
				this.byName.delete(key);
			}
		}
	}

	paths(): IterableIterator<string> {
		return this.files.keys();
	}

	/** Every definition, with its project. Files outside projects are left out. */
	*all(): Generator<IndexedNamed> {
		for (const [file, definitions] of this.files) {
			const project = this.model.projectOf(file);
			if (project) {
				for (const definition of definitions) {
					yield { ...definition, file, project };
				}
			}
		}
	}

	/**
	 * Definitions at an offset of a definition file. A definition of length 0
	 * is the whole file (a static resource, say) and matches any offset.
	 */
	at(path: string, offset: number): IndexedNamed[] {
		const file = normalizePath(path);
		const project = this.model.projectOf(file);
		if (!project) {
			return [];
		}

		return (this.files.get(file) ?? [])
			.filter(
				(definition) =>
					definition.length === 0 ||
					(definition.offset <= offset &&
						offset <= definition.offset + definition.length),
			)
			.map((definition) => ({ ...definition, file, project }));
	}

	/**
	 * What a name means where it is written. `c`, the project's own namespace
	 * and no namespace all mean the project's namespace, where only the
	 * project's own definitions and those of projects it declares a dependency
	 * on count. The project's own outrank the others; names are matched
	 * without regard to case, as Salesforce does.
	 */
	resolve(
		kind: NamedKind,
		namespace: string | undefined,
		name: string,
		from: string,
	): IndexedNamed[] {
		const project = this.model.projectOf(normalizePath(from));
		if (!project) {
			return [];
		}

		const ownNamespace = project.namespace.toLowerCase();
		const wantedNamespace =
			namespace === undefined || namespace.toLowerCase() === "c"
				? ownNamespace
				: namespace.toLowerCase();
		const candidates = this.byName.get(nameKey(kind, name)) ?? [];
		const found: IndexedNamed[] = [];
		for (const { definition, file } of candidates) {
			// Files outside projects declare nothing, as in `all`.
			const definingProject = this.model.projectOf(file);
			if (
				definingProject &&
				definingProject.namespace.toLowerCase() === wantedNamespace &&
				// The own namespace's names, unprefixed, could be any project's.
				(wantedNamespace !== ownNamespace ||
					this.model.reaches(project, file)) &&
				// Protected labels stay inside their namespace.
				!(definition.protected === true && wantedNamespace !== ownNamespace)
			) {
				found.push({ ...definition, file, project: definingProject });
			}
		}

		const foundInProject = found.filter(
			(definition) => definition.project === project,
		);
		return foundInProject.length > 0 ? foundInProject : found;
	}

	/**
	 * Definitions a project can import, with the namespace it writes them in
	 * (empty for its own); in its own namespace, only its own and those of
	 * projects it declares a dependency on. One per kind, namespace and name,
	 * preferring the project's own; sorted by file and offset.
	 */
	visible(
		project: SalesforceProject,
	): Array<IndexedNamed & { readonly namespace: string }> {
		const ownNamespace = project.namespace.toLowerCase();
		const visibleByKey = new Map<
			string,
			IndexedNamed & { readonly namespace: string }
		>();
		for (const definition of this.all()) {
			const theirNamespace = definition.project.namespace.toLowerCase();
			const isSameNamespace = theirNamespace === ownNamespace;
			// The own namespace's names, unprefixed, could be any project's.
			if (isSameNamespace && !this.model.reaches(project, definition.file)) {
				continue;
			}
			// Another namespace is reachable only for packaged, unprotected names.
			if (
				!isSameNamespace &&
				(theirNamespace === "" || definition.protected === true)
			) {
				continue;
			}

			const key = `${definition.kind}\0${isSameNamespace ? "" : theirNamespace}\0${definition.name.toLowerCase()}`;
			if (!visibleByKey.has(key) || definition.project === project) {
				visibleByKey.set(key, {
					...definition,
					namespace: isSameNamespace ? "" : definition.project.namespace,
				});
			}
		}

		return [...visibleByKey.values()].sort((a, b) => {
			if (a.file === b.file) {
				return a.offset - b.offset;
			}
			return a.file < b.file ? -1 : 1;
		});
	}
}
