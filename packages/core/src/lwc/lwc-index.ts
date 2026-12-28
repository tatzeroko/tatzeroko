import type { SalesforceProject, WorkspaceModel } from "../workspace/model";
import { normalizePath } from "../workspace/paths";
import { isComponentMetaFile } from "../workspace/scan";
import {
	type LwcApi,
	type LwcImport,
	type LwcTag,
	lwcApi,
	lwcExposed,
	lwcImports,
	lwcMembers,
	lwcTags,
} from "./facts";
import { templateMemberUses } from "./template-locals";

/** What the index keeps of one component file; scripts have no tags, templates no imports. */
type Entry = {
	readonly imports: ReadonlyArray<LwcImport>;
	readonly tags: ReadonlyArray<LwcTag>;
	/** Public members, for a component's own script. */
	readonly api: ReadonlyArray<LwcApi>;
	/** Instance members of a component's class, for its templates. */
	readonly members: ReadonlyArray<{ name: string; offset: number }>;
	/** Names a template reads from its component's class. */
	readonly memberUses?: ReadonlyMap<string, readonly number[]>;
	/** `isExposed` of a bundle's metadata; undefined for anything else. */
	readonly exposed?: boolean;
};

/** Imports and template tags of the workspace's components. */
export class LwcIndex {
	private readonly files = new Map<string, Entry>();

	/** Without `templateNames`, nothing only template names need is read. */
	constructor(
		private model: WorkspaceModel,
		private readonly templateNames = false,
	) {}

	/** The number of indexed files. */
	get size() {
		return this.files.size;
	}

	/** Replaces the model used to find each file's project; entries stay. */
	setModel(model: WorkspaceModel) {
		this.model = model;
	}

	paths(): IterableIterator<string> {
		return this.files.keys();
	}

	/**
	 * Indexes a script, template or component metadata file, replacing what was
	 * known. Returns true when the file is new, or when its component's
	 * exposure changed.
	 */
	update(path: string, text: string): boolean {
		const file = normalizePath(path);
		const isNew = !this.files.has(file);
		if (isComponentMetaFile(file)) {
			const exposed = lwcExposed(text);
			const changed = this.files.get(file)?.exposed !== exposed;
			this.files.set(file, {
				imports: [],
				tags: [],
				api: [],
				members: [],
				exposed,
			});
			return isNew || changed;
		}

		const isTemplate = file.endsWith(".html");
		this.files.set(file, {
			imports: isTemplate ? [] : lwcImports(text),
			tags: isTemplate ? lwcTags(text) : [],
			api: !isTemplate && isComponentScript(file) ? lwcApi(text) : [],
			members:
				this.templateNames && !isTemplate && isComponentScript(file)
					? lwcMembers(text)
					: [],
			...(this.templateNames && isTemplate
				? { memberUses: templateMemberUses(text) }
				: {}),
		});

		return isNew;
	}

	/** Forgets a file. Returns true when it was indexed. */
	remove(path: string): boolean {
		return this.files.delete(normalizePath(path));
	}

	entry(path: string): Entry | undefined {
		return this.files.get(normalizePath(path));
	}

	/**
	 * Where each indexed template of a component script's bundle reads `name`
	 * from the class. A template in a subfolder is not indexed.
	 */
	*ownUses(
		script: string,
		name: string,
	): Generator<[string, readonly number[]]> {
		const folder = script.slice(0, script.lastIndexOf("/") + 1);
		for (const [file, { memberUses }] of this.files) {
			const uses = memberUses?.get(name);
			if (uses && file.startsWith(folder)) {
				yield [file, uses];
			}
		}
	}

	/** Templates and their tags, for every template of the workspace. */
	*templates(): Generator<[string, ReadonlyArray<LwcTag>]> {
		for (const [file, { tags }] of this.files) {
			if (tags.length > 0) {
				yield [file, tags];
			}
		}
	}

	/**
	 * Component modules a project can import, with their script files. Its own
	 * namespace's components are `c/name`, from its own project and those it
	 * declares a dependency on; other namespaced projects' keep their
	 * namespace, and components of other unnamespaced projects are left out.
	 * A component of another namespace counts only when its bundle is exposed,
	 * and a bundle whose metadata is missing or unreadable is not. The
	 * project's own component outranks another; a module that two components
	 * of the same rank provide is left out, as which one the org has is not
	 * known.
	 */
	components(project: SalesforceProject): Map<string, string> {
		const modules = new Map<string, string>();
		const ambiguousModules = new Set<string>();
		for (const file of [...this.files.keys()].sort()) {
			const match = /\/lwc\/([^/]+)\/([^/]+)\.(js|ts)$/.exec(file);
			if (!match || match[1] !== match[2]) {
				continue;
			}
			const owner = this.model.projectOf(file);
			if (!owner) {
				continue;
			}

			const isSameNamespace =
				owner.namespace.toLowerCase() === project.namespace.toLowerCase();
			if (!isSameNamespace && owner.namespace === "") {
				continue;
			}
			// `c/name` of an unrelated project would pass for the project's own.
			if (isSameNamespace && !this.model.reaches(project, file)) {
				continue;
			}
			// Salesforce offers another namespace only what the bundle exposes.
			if (!isSameNamespace && !this.isExposed(file)) {
				continue;
			}
			const module = `${isSameNamespace ? "c" : owner.namespace}/${match[1]}`;
			const existing = modules.get(module);
			const isOwn = owner === project;
			const isExistingOwn =
				existing !== undefined && this.model.projectOf(existing) === project;
			if (existing === undefined || (isOwn && !isExistingOwn)) {
				modules.set(module, file);
				ambiguousModules.delete(module);
			} else if (isOwn === isExistingOwn) {
				ambiguousModules.add(module);
			}
		}

		for (const module of ambiguousModules) {
			modules.delete(module);
		}
		return modules;
	}

	/**
	 * Uses of a module, from any project that sees it under that name: import
	 * specifiers and template tags. `matches` decides, per file's project,
	 * whether a written module name refers to the wanted one.
	 */
	uses(
		matches: (module: string, project: SalesforceProject) => boolean,
	): Array<{ file: string; offset: number; length: number }> {
		const locations: Array<{ file: string; offset: number; length: number }> =
			[];
		for (const [file, { imports, tags }] of this.files) {
			const project = this.model.projectOf(file);
			if (!project) {
				continue;
			}

			for (const { module, offset } of imports) {
				if (matches(module, project)) {
					locations.push({ file, offset, length: module.length });
				}
			}
			for (const { module, offset, length } of tags) {
				if (matches(module, project)) {
					locations.push({ file, offset, length });
				}
			}
		}

		return locations;
	}

	/** Whether a component's bundle metadata says it is exposed. */
	private isExposed(script: string): boolean {
		return (
			this.files.get(script.replace(/\.(?:js|ts)$/, ".js-meta.xml"))
				?.exposed === true
		);
	}
}

/** `lwc/name/name.js`: the script that defines a component's class. */
export const isComponentScript = (file: string) =>
	/\/lwc\/([^/]+)\/\1\.(?:js|ts)$/.test(file);
