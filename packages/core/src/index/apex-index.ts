import {
	type ApexFactsExtractor,
	decodeApexFacts,
} from "../apex/encoded-facts";
import {
	type ApexFacts,
	type ApexFactsInput,
	type ApexMember,
	type ApexType,
	exposeTypes,
	extractApexFacts,
} from "../apex/facts";
import { tokenize } from "../apex/lexer";
import { SymbolPool } from "../apex/symbol-pool";
import type {
	SalesforceProject,
	SourceUnit,
	Visibility,
	WorkspaceModel,
} from "../workspace/model";
import { normalizePath } from "../workspace/paths";
import { type LexedText, LexedTexts } from "./lexed-texts";

/** A type declaration with the file and package directory it was found in. */
export type IndexedType = {
	readonly file: string;
	/** Undefined for files outside every package directory. */
	readonly unit: SourceUnit | undefined;
	readonly type: ApexType;
};

/** A resolved type, with how the referring file sees it. */
export type TypeResolution = IndexedType & {
	readonly visibility: Visibility;
};

/** A member with the type that declares it. */
export type MemberOf = {
	readonly owner: IndexedType;
	readonly member: ApexMember;
};

/**
 * Whether code may use a member, as the compiler judges it. `unknown` where
 * the rule is not established or the files do not decide it; callers treat
 * it as accessible, so no valid member is rejected for want of evidence.
 */
export type Access = "accessible" | "inaccessible" | "unknown";

/** A member's access modifier, or undefined where its default is not established. */
type Modifier = "private" | "protected" | "public" | "global";

/**
 * Type relationships derived from the whole index, valid while `version`
 * equals the index's declaration version. `children` is built eagerly;
 * `ancestors` fills in as types are asked about.
 */
type Hierarchy = {
	readonly version: number;
	/** Types each supertype is directly extended or implemented by. */
	readonly children: ReadonlyMap<ApexType, IndexedType[]>;
	readonly ancestors: Map<
		ApexType,
		{
			readonly types: ReadonlyArray<IndexedType>;
			readonly complete: boolean;
			readonly outside: ReadonlySet<string>;
		}
	>;
};

type FileEntry = {
	readonly facts: ApexFacts;
	readonly types: ReadonlyArray<IndexedType>;
};

/**
 * Platform types that projects replace with test doubles. An unrelated package's
 * double must not hide the real one.
 */
const PLATFORM_NAMES = new Set(
	"apexclass apexpages approval assert auth blob boolean cache callable comparable connectapi continuation crypto database datetime date decimal dom double encodingutil event eventbus exception flow http httprequest httpresponse httpcalloutmock id integer iterable iterator json label limits list logginglevel long map matcher math messaging metadata network object organization page pagereference pattern process profile queueable queueablecontext queryexception quiddity reports request restcontext schedulable schema search security set site sobject sobjecttype string system test time timezone trigger triggeroperation type url user userinfo uuid version".split(
		" ",
	),
);

/** Preference among equally named candidates: lower is nearer. */
const RANK: Record<Visibility, number> = { own: 0, declared: 1, undeclared: 2 };

/**
 * Incrementally maintained Apex declarations for one workspace.
 *
 * Files are indexed by normalized path and types by lower-case simple name.
 * Identifiers are interned in a shared pool, and each file keeps the ids it
 * mentions as a sorted array, so `filesMentioning` is one binary search per
 * file rather than a text search.
 */
export class ApexIndex {
	private readonly pool = new SymbolPool();
	private readonly files = new Map<string, FileEntry>();
	/** Lower-case simple name to declarations. */
	private readonly byName = new Map<string, IndexedType[]>();
	/** The declaration version; see `declarationVersion`. */
	private changes = 0;
	/**
	 * Valid while its version equals `changes`. `update` also clears it on body
	 * edits, which keep the version but replace the `ApexType` objects it keys.
	 */
	private cachedHierarchy?: Hierarchy;
	/** Tokens of open documents, from `update`; see {@link LexedTexts}. */
	private readonly lexed = new LexedTexts();

	constructor(private model: WorkspaceModel) {
		this.pool.trackUnclaimed();
	}

	/**
	 * An open document's tokens, when `text` is the text last indexed for it;
	 * undefined otherwise.
	 */
	lexedText(path: string, text: string): LexedText | undefined {
		return this.lexed.get(normalizePath(path), text);
	}

	/** Records bracket pairs for an entry `lexedText` returned. */
	keepPairs(path: string, entry: LexedText, pairs: Int32Array): void {
		this.lexed.keepPairs(normalizePath(path), entry, pairs);
	}

	/** Bytes the open documents' kept tokens take. */
	get lexedBytes(): number {
		return this.lexed.size;
	}

	/** Increases whenever declarations change, but not for body-only edits. */
	get declarationVersion() {
		return this.changes;
	}

	/** Number of indexed files. */
	get size() {
		return this.files.size;
	}

	/** Replaces the workspace model and re-assigns files to their units. */
	setModel(model: WorkspaceModel) {
		this.model = model;

		const indexedFiles = [...this.files];
		this.files.clear();
		this.byName.clear();
		for (const [file, entry] of indexedFiles) {
			this.store(file, entry.facts);
		}
		this.pool.trim();
		this.changes++;
	}

	/**
	 * Re-indexes a file's text. Returns true when its declarations changed;
	 * offsets and bodies do not count, and doc comments count only for
	 * `@AuraEnabled` members, whose copied doc text is kept (see the
	 * module-level `signature` function).
	 *
	 * The tokens of an open document's text are kept for questions about the
	 * same text; any other update forgets them.
	 */
	update(path: string, text: string, isOpen = false): boolean {
		const file = normalizePath(path);
		const tokens = tokenize(text);
		if (isOpen) {
			this.lexed.keep(file, text, tokens);
		} else {
			this.lexed.forget(file);
		}
		const changed = this.replace(
			file,
			extractApexFacts(text, this.pool, tokens),
		);
		this.pool.trim();
		return changed;
	}

	/**
	 * Re-indexes an open document's text, as `update(path, text, true)`
	 * would, with its facts extracted by `extract`: the facts of a store
	 * that keeps the document parsed between edits.
	 *
	 * @throws What `extract` throws, before anything changes.
	 */
	updateOpen(path: string, text: string, extract: ApexFactsExtractor): boolean {
		const file = normalizePath(path);
		const [facts] = decodeApexFacts(extract([text]), [text], this.pool);
		if (!facts) {
			throw new Error(`no Apex facts for ${file}`);
		}

		this.lexed.keep(file, text, tokenize(text));
		const changed = this.replace(file, facts);
		this.pool.trim();
		return changed;
	}

	/**
	 * Re-indexes the texts of files that are not open, as `update` would one
	 * after another, with their facts extracted together by `extract`.
	 * Returns true when any file's declarations changed.
	 *
	 * @throws What `extract` throws, before any file changes.
	 */
	updateAll(
		files: ReadonlyArray<readonly [path: string, text: string]>,
		extract: ApexFactsExtractor,
	): boolean {
		const texts = files.map(([, text]) => text);
		const facts = decodeApexFacts(extract(texts), texts, this.pool);

		return this.updateAllFacts(files, facts);
	}

	/**
	 * Re-indexes facts already extracted by another parser. Identifiers are
	 * interned into this index's pool before dependency search uses them.
	 */
	updateAllFacts(
		files: ReadonlyArray<readonly [path: string, text: string]>,
		facts: ReadonlyArray<ApexFactsInput | ApexFacts>,
	): boolean {
		if (files.length !== facts.length) {
			throw new Error("Apex fact count does not match source file count");
		}
		const internedFacts = facts.map((file, index) => {
			if (!("identifiers" in file)) {
				return file;
			}
			return {
				types: exposeTypes(file.types, files[index][1]),
				symbols: Uint32Array.from(
					file.identifiers.map((identifier) => this.pool.intern(identifier)),
				).sort(),
			};
		});
		let changed = false;
		for (const [index, [path]] of files.entries()) {
			const file = normalizePath(path);
			this.lexed.forget(file);
			changed = this.replace(file, internedFacts[index]) || changed;
		}
		this.pool.trim();
		return changed;
	}

	/** Stores a file's new facts; true when its declarations changed. */
	private replace(file: string, facts: ApexFacts): boolean {
		const previous = this.files.get(file);
		const changed = !previous || signature(previous.facts) !== signature(facts);

		// The pool keeps what the old facts held until `store` records the new
		// ones, so an id both sides use is never released and reassigned.
		this.drop(file, false);
		this.store(file, facts);
		if (changed) {
			this.changes++;
		}
		// Even a body edit replaces the type objects the hierarchy refers to.
		this.cachedHierarchy = undefined;
		return changed;
	}

	/** Forgets a file. Returns false when it was not indexed. */
	remove(path: string): boolean {
		this.lexed.forget(normalizePath(path));
		const removed = this.drop(normalizePath(path));
		if (removed) {
			this.changes++;
		}
		this.pool.trim();
		return removed;
	}

	facts(path: string): ApexFacts | undefined {
		return this.files.get(normalizePath(path))?.facts;
	}

	paths(): IterableIterator<string> {
		return this.files.keys();
	}

	/** Types declared in a file, inner types included; empty when not indexed. */
	typesIn(path: string): ReadonlyArray<IndexedType> {
		return this.files.get(normalizePath(path))?.types ?? [];
	}

	/**
	 * Resolves `Name`, `Outer.Inner`, `ns.Name` or `ns.Outer.Inner` as seen from
	 * a file. Returns the best-ranked candidates only; more than one means the
	 * reference is ambiguous and callers must not pick silently.
	 *
	 * Type arguments and a trailing `[]` are ignored. A simple name first means
	 * an inner type of the referring file. Otherwise every declaration of the
	 * last name is checked against the qualifier (`matches`) and against what
	 * the referring unit may see (`visibilityOf`); among the rest, `own` beats
	 * `declared`, which beats `undeclared`.
	 */
	resolveType(reference: string, fromFile: string): TypeResolution[] {
		const fromPath = normalizePath(fromFile);
		const parts = reference
			.replace(/<.*$/s, "")
			.replace(/\[\]$/, "")
			.split(".")
			.map((part) => part.trim().toLowerCase());
		const unit = this.model.unitOf(fromPath);
		const project = unit?.project ?? this.model.projectOf(fromPath);

		if (parts.length === 1) {
			const inner = this.typesIn(fromPath).find(
				({ type }) =>
					type.outer !== undefined && type.name.toLowerCase() === parts[0],
			);
			if (inner) {
				return [{ ...inner, visibility: "own" }];
			}
		}

		const candidates: TypeResolution[] = [];
		const name = parts[parts.length - 1];
		for (const candidate of this.byName.get(name) ?? []) {
			if (!matches(candidate, parts, project?.namespace ?? "")) {
				continue;
			}
			const visibility = this.visibilityOf(unit, project, candidate);
			if (visibility === undefined) {
				continue;
			}
			// A class named like a platform type shadows it only where it is
			// surely deployed: not from undeclared packages, nor into code outside
			// package directories, which is deployed on its own.
			const unsure =
				visibility === "undeclared" ||
				(unit === undefined && candidate.unit !== undefined);
			if (unsure && PLATFORM_NAMES.has(parts[0])) {
				continue;
			}
			candidates.push({ ...candidate, visibility });
		}

		if (candidates.length < 2) {
			return candidates;
		}
		const bestRank = Math.min(
			...candidates.map((candidate) => RANK[candidate.visibility]),
		);
		return candidates.filter(
			(candidate) => RANK[candidate.visibility] === bestRank,
		);
	}

	/**
	 * Members of a name on a type and its resolvable supertypes. Of members with
	 * one signature only the nearest is returned, classes before interfaces.
	 * Overloads have different signatures, so all of them are returned; fields
	 * and properties are keyed by name alone.
	 */
	resolveMember(owner: IndexedType, name: string): MemberOf[] {
		const wanted = name.toLowerCase();
		const found = new Map<string, MemberOf>();
		for (const current of [owner, ...this.ancestors(owner).types]) {
			for (const member of current.type.members) {
				if (member.name.toLowerCase() !== wanted) {
					continue;
				}
				const memberSignature = this.signature(current, member);
				if (!found.has(memberSignature)) {
					found.set(memberSignature, { owner: current, member });
				}
			}
		}
		return [...found.values()];
	}

	/**
	 * Every member of a type and its resolvable supertypes, the nearest of
	 * each signature, as `resolveMember` keeps them for one name. Members of
	 * supertypes outside the workspace are not known, so not listed.
	 */
	membersOf(owner: IndexedType): MemberOf[] {
		const found = new Map<string, MemberOf>();
		for (const current of [owner, ...this.ancestors(owner).types]) {
			for (const member of current.type.members) {
				const memberSignature = this.signature(current, member);
				if (!found.has(memberSignature)) {
					found.set(memberSignature, { owner: current, member });
				}
			}
		}
		return [...found.values()];
	}

	/**
	 * Types code in a file can name, each spelled as it would: its own inner
	 * types and the top-level types of its namespace by name, those of other
	 * namespaces as `ns.Name`. A spelling is kept only when `resolveType`
	 * gives exactly that type, and the type is the file's own package's or a
	 * declared dependency's: ambiguous types, and types of projects the file
	 * does not depend on, which resolution still finds, are left out.
	 */
	typesNamedFrom(fromFile: string): { label: string; target: IndexedType }[] {
		const fromPath = normalizePath(fromFile);
		const project =
			this.model.unitOf(fromPath)?.project ?? this.model.projectOf(fromPath);
		const ownNamespace = (project?.namespace ?? "").toLowerCase();
		const named: { label: string; target: IndexedType }[] = [];
		for (const inner of this.typesIn(fromPath)) {
			if (inner.type.outer !== undefined) {
				named.push({ label: inner.type.name, target: inner });
			}
		}
		for (const declarations of this.byName.values()) {
			for (const declaration of declarations) {
				if (declaration.type.outer !== undefined) {
					continue;
				}
				const namespace = declaration.unit?.project.namespace ?? "";
				const label =
					namespace !== "" && namespace.toLowerCase() !== ownNamespace
						? `${namespace}.${declaration.type.name}`
						: declaration.type.name;
				const resolved = this.resolveType(label, fromPath);
				if (
					resolved.length === 1 &&
					resolved[0].type === declaration.type &&
					resolved[0].visibility !== "undeclared"
				) {
					named.push({ label, target: declaration });
				}
			}
		}
		return named;
	}

	/**
	 * Supertypes, nearest first and classes before interfaces at each level.
	 *
	 * Walks breadth first, one inheritance level at a time, resolving each
	 * declared supertype from the file that declares it. A supertype that does
	 * not resolve to exactly one workspace type ends that branch: it is
	 * recorded in `outside` and makes the result incomplete. Cycles are cut by
	 * remembering visited types. Results are cached in the hierarchy.
	 */
	ancestors(owner: IndexedType): {
		readonly types: ReadonlyArray<IndexedType>;
		/** False when a supertype is outside the workspace or ambiguous. */
		readonly complete: boolean;
		/**
		 * Supertypes that did not resolve to one workspace type, ambiguous ones
		 * included, spelled by `platformName`.
		 */
		readonly outside: ReadonlySet<string>;
	} {
		const cached = this.hierarchy().ancestors.get(owner.type);
		if (cached) {
			return cached;
		}
		const seen = new Set<ApexType>([owner.type]);
		const types: IndexedType[] = [];
		const outside = new Set<string>();

		let level: IndexedType[] = [owner];
		while (level.length > 0) {
			const nextLevel: IndexedType[] = [];
			for (const current of level) {
				for (const superType of current.type.superTypes) {
					const resolved = this.resolveType(superType, current.file);
					if (resolved.length !== 1) {
						outside.add(platformName(superType));
					} else if (!seen.has(resolved[0].type)) {
						seen.add(resolved[0].type);
						nextLevel.push(resolved[0]);
					}
				}
			}
			const rank = ({ type }: IndexedType) =>
				type.kind === "interface" ? 1 : 0;
			// Stable, so declaration order holds within classes and interfaces.
			nextLevel.sort((a, b) => rank(a) - rank(b));
			types.push(...nextLevel);
			level = nextLevel;
		}

		const result = { types, complete: outside.size === 0, outside };
		this.hierarchy().ancestors.set(owner.type, result);
		return result;
	}

	/** Every workspace type that extends or implements a type, at any depth. */
	descendants(owner: IndexedType): IndexedType[] {
		const { children } = this.hierarchy();
		const found: IndexedType[] = [];
		const seen = new Set<ApexType>([owner.type]);

		// Depth first over the cached child lists; `seen` cuts cycles.
		const pending = [owner.type];
		for (let type = pending.pop(); type; type = pending.pop()) {
			for (const child of children.get(type) ?? []) {
				if (seen.has(child.type)) {
					continue;
				}
				seen.add(child.type);
				found.push(child);
				pending.push(child.type);
			}
		}

		return found;
	}

	/**
	 * Whether `subtype` is `supertype` or inherits from it; undefined when an
	 * unresolved supertype of `subtype` might still lead there.
	 */
	isSubtype(subtype: IndexedType, supertype: IndexedType): boolean | undefined {
		if (subtype.type === supertype.type) {
			return true;
		}

		const { types, complete } = this.ancestors(subtype);
		if (types.some(({ type }) => type === supertype.type)) {
			return true;
		}

		return complete ? false : undefined;
	}

	/**
	 * Declarations a call to this method may reach, itself included: what it
	 * overrides or implements, and what overrides or implements any of those.
	 *
	 * Only instance methods and properties that are not private take part;
	 * anything else is its own family. The walk spreads from the member's type
	 * to supertypes that declare the same signature and, from each type that
	 * declares it, to all descendants plus their supertypes that declare it (a
	 * class can inherit an interface's method from its superclass). Descendants
	 * that do not declare it are still walked, so families connect through
	 * them; supertypes that do not declare it are skipped.
	 */
	overrideFamily({ owner, member }: MemberOf): {
		readonly members: ReadonlyArray<MemberOf>;
		/** False when a platform type may declare it too. */
		readonly complete: boolean;
	} {
		if (!isOverridable(member)) {
			return { members: [{ owner, member }], complete: true };
		}
		const wanted = this.signature(owner, member);
		const members = new Map<ApexMember, MemberOf>();
		const visited = new Set<ApexType>();
		let complete = true;

		const pending = [owner];
		for (let current = pending.pop(); current; current = pending.pop()) {
			if (visited.has(current.type)) {
				continue;
			}
			visited.add(current.type);

			const declared = current.type.members.filter(
				(candidate) =>
					isOverridable(candidate) &&
					this.signature(current, candidate) === wanted,
			);
			for (const candidate of declared) {
				members.set(candidate, { owner: current, member: candidate });
			}

			const above = this.ancestors(current);
			// An unresolved supertype may declare it too.
			if (declared.length > 0 && !above.complete) {
				complete = false;
			}

			// Only supertypes that declare it are walked. `ancestors` is transitive,
			// so one without it does not hide those above it.
			const declaresWanted = (type: IndexedType) =>
				type.type.members.some(
					(candidate) =>
						isOverridable(candidate) &&
						this.signature(type, candidate) === wanted,
				);
			pending.push(...above.types.filter(declaresWanted));
			if (declared.length > 0) {
				for (const below of this.descendants(current)) {
					pending.push(below);
					// A class may inherit the method for an interface it implements.
					pending.push(...this.ancestors(below).types.filter(declaresWanted));
				}
			}
		}

		return { members: [...members.values()], complete };
	}

	/**
	 * Lower-case name, plus canonical parameter types for methods and
	 * constructors, so equal signatures compare equal across files. Fields,
	 * properties and other members are keyed by name alone.
	 */
	private signature(owner: IndexedType, member: ApexMember): string {
		const name = member.name.toLowerCase();
		if (member.kind !== "method" && member.kind !== "constructor") {
			return name;
		}
		const types = member.params.map(({ type }) =>
			this.canonicalType(type, owner.file),
		);
		return `${name}(${types.join(",")})`;
	}

	/**
	 * One spelling per type: qualified workspace names, `List<X>` for `X[]`.
	 *
	 * Whitespace is removed and arrays are rewritten until nothing changes, so
	 * `X[][]` becomes `List<List<X>>`. Every dotted name, type arguments
	 * included, that resolves to exactly one workspace type becomes
	 * `unitId:Outer.Name`; any other loses a `System.` or `Schema.` prefix.
	 * The result is lower case.
	 */
	canonicalType(type: string, file: string): string {
		let canonical = type.replace(/\s+/g, "");
		for (let before = ""; before !== canonical; ) {
			before = canonical;
			canonical = canonical.replace(
				/([\w.]+(?:<[^<>]*(?:<[^<>]*>[^<>]*)*>)?)\[\]/g,
				"List<$1>",
			);
		}

		return canonical
			.replace(/[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*/g, (name) => {
				const found = this.resolveType(name, file);
				if (found.length !== 1) {
					return name.replace(/^(?:system|schema)\./i, "");
				}
				const { type: target, unit } = found[0];
				const path = [target.outer, target.name].filter(Boolean).join(".");
				return `${unit?.id ?? ""}:${path}`;
			})
			.toLowerCase();
	}

	/**
	 * The hierarchy for the current declaration version, rebuilt when
	 * declarations changed or `update` cleared it. Rebuilding resolves every
	 * declared supertype in the workspace once; ambiguous and platform
	 * supertypes have no children list.
	 */
	private hierarchy(): Hierarchy {
		if (this.cachedHierarchy?.version === this.changes) {
			return this.cachedHierarchy;
		}

		const children = new Map<ApexType, IndexedType[]>();
		// Set first, because resolving does not need it but caching does.
		this.cachedHierarchy = {
			version: this.changes,
			children,
			ancestors: new Map(),
		};
		for (const { types } of this.files.values()) {
			for (const entry of types) {
				for (const superType of entry.type.superTypes) {
					const resolved = this.resolveType(superType, entry.file);
					if (resolved.length !== 1) {
						continue;
					}
					const siblings = children.get(resolved[0].type);
					if (siblings) {
						siblings.push(entry);
					} else {
						children.set(resolved[0].type, [entry]);
					}
				}
			}
		}

		return this.cachedHierarchy;
	}

	/**
	 * Files mentioning an identifier. Positions are not stored; use
	 * `findIdentifier` on the text of these files.
	 */
	filesMentioning(identifier: string): string[] {
		const symbolId = this.pool.lookup(identifier);
		// Never interned, so no file mentions it.
		if (symbolId === undefined) {
			return [];
		}

		const mentioning: string[] = [];
		for (const [file, { facts }] of this.files) {
			if (contains(facts.symbols, symbolId)) {
				mentioning.push(file);
			}
		}

		return mentioning;
	}

	/**
	 * How code in `fromUnit` sees a candidate type, or undefined when it cannot
	 * see it at all.
	 *
	 * - From outside package directories, the referring project's own types
	 *   are `own`; other projects' types are `undeclared`, and packaged ones
	 *   are still subject to the namespace rule below.
	 * - A candidate outside package directories is otherwise `undeclared`.
	 * - Between units, the model decides `own`, `declared` or `undeclared`.
	 * - A named package never sees a package directory without a package name.
	 * - When the result is not already `own` and the candidate is packaged, a
	 *   type of a namespaced project is visible outside its own namespace only
	 *   when it and every type enclosing it are `global`, and within the
	 *   namespace only when it and every type enclosing it are
	 *   `@NamespaceAccessible`.
	 *
	 * An inner type is never more visible than the types that enclose it: the
	 * chain's modifiers hold between them, not the inner type's alone.
	 */
	private visibilityOf(
		fromUnit: SourceUnit | undefined,
		fromProject: SalesforceProject | undefined,
		candidate: IndexedType,
	): Visibility | undefined {
		const { unit, file } = candidate;
		if (!fromUnit) {
			// Code outside package directories belongs to its project as a whole,
			// as unpackaged source does.
			const project = unit?.project ?? this.model.projectOf(file);
			if (project === fromProject) {
				return "own";
			}
			if (!unit) {
				return "undeclared";
			}
		} else if (!unit) {
			return "undeclared";
		}

		const visibility = fromUnit
			? this.model.visibility(fromUnit, unit)
			: "undeclared";
		if (visibility === "own") {
			return visibility;
		}

		// A package never contains or depends on unpackaged source.
		if (fromUnit?.packageName !== undefined && unit.packageName === undefined) {
			return undefined;
		}

		const namespaced = unit.project.namespace !== "";
		const sameNamespace =
			unit.project.namespace.toLowerCase() ===
			(fromProject?.namespace ?? "").toLowerCase();
		const enclosing = this.enclosingTypes(candidate);
		// Managed code exposes global, or NamespaceAccessible within a namespace.
		const global = enclosing.every(({ modifiers }) =>
			modifiers.includes("global"),
		);
		if (namespaced && !global) {
			const shared = enclosing.every((type) =>
				hasAnnotation(type, "namespaceaccessible"),
			);
			if (!sameNamespace || !shared) {
				return undefined;
			}
		}

		return visibility;
	}

	/**
	 * A type and the types enclosing it, innermost first, for the access its
	 * chain allows. An inner type is declared in the same file as its outer
	 * types, which the parser lists before it.
	 */
	private enclosingTypes({ file, type }: IndexedType): ApexType[] {
		const chain = [type];
		const declared = this.typesIn(file);
		let current = type;
		while (current.outer !== undefined) {
			const outer = current.outer.toLowerCase();
			const parent = declared.find(
				({ type: candidate }) =>
					candidate.name.toLowerCase() === outer &&
					candidate.offset < current.offset &&
					candidate.end >= current.end,
			);
			if (!parent) {
				break;
			}
			chain.push(parent.type);
			current = parent.type;
		}
		return chain;
	}

	/**
	 * Whether code in `fromFile`, inside `from` (its enclosing types, innermost
	 * first; empty outside any type), may use a member. The one judgement of
	 * member access for every question that resolves members.
	 *
	 * Enforced, from Salesforce's documentation and an org compile:
	 * - Within the top-level type that declares a member, everything is
	 *   accessible.
	 * - `private`, the default, is accessible nowhere else; `protected` only
	 *   in subclasses. A test class sees either when `@TestVisible`.
	 * - Where the declaring type is seen only across a package boundary
	 *   (`visibilityOf` not `own`) in a namespace: `global` from another
	 *   namespace; `global` or `@NamespaceAccessible` from the same one.
	 *
	 * `unknown`, never `inaccessible`, where the rule is not established:
	 * interface members, members without an access modifier that override or
	 * may be overridden, `protected` across a package boundary, `@TestVisible`
	 * across one, and a subclass test through an unresolved supertype.
	 */
	memberAccess(
		fromFile: string,
		from: ReadonlyArray<IndexedType>,
		{ owner, member }: MemberOf,
	): Access {
		const modifier = modifierOf(owner.type, member);
		if (modifier === "global") {
			return "accessible";
		}
		const outermost = from[from.length - 1];
		if (outermost && outermost.file === owner.file) {
			const ownerTop = (owner.type.outer ?? owner.type.name).toLowerCase();
			if (outermost.type.name.toLowerCase() === ownerTop) {
				return "accessible";
			}
		}
		if (modifier === undefined) {
			return "unknown";
		}

		const fromPath = normalizePath(fromFile);
		const unit = this.model.unitOf(fromPath);
		const project = unit?.project ?? this.model.projectOf(fromPath);
		const crossesPackage =
			this.visibilityOf(unit, project, owner) !== "own" &&
			owner.unit !== undefined &&
			owner.unit.project.namespace !== "";
		const testVisible =
			outermost !== undefined &&
			hasAnnotation(outermost.type, "istest") &&
			hasAnnotation(member, "testvisible");

		if (modifier === "public") {
			if (!crossesPackage) {
				return "accessible";
			}
			const sameNamespace =
				owner.unit?.project.namespace.toLowerCase() ===
				(project?.namespace ?? "").toLowerCase();
			return sameNamespace && hasAnnotation(member, "namespaceaccessible")
				? "accessible"
				: "inaccessible";
		}
		if (testVisible) {
			return crossesPackage ? "unknown" : "accessible";
		}
		if (modifier === "private") {
			return "inaccessible";
		}
		const inherits = this.isSubclass(from, owner);
		if (inherits === false) {
			return "inaccessible";
		}
		return inherits && !crossesPackage ? "accessible" : "unknown";
	}

	/**
	 * Whether any of the types extends `owner`; undefined when no resolved
	 * supertype does but one did not resolve.
	 */
	private isSubclass(
		types: ReadonlyArray<IndexedType>,
		owner: IndexedType,
	): boolean | undefined {
		let complete = true;
		for (const type of types) {
			const ancestors = this.ancestors(type);
			if (ancestors.types.some(({ type }) => type === owner.type)) {
				return true;
			}
			complete &&= ancestors.complete;
		}
		return complete ? false : undefined;
	}

	/** Top-level types of a name, in every project. */
	declarationsOf(name: string): ReadonlyArray<IndexedType> {
		return (this.byName.get(name.toLowerCase()) ?? []).filter(
			({ type }) => type.outer === undefined,
		);
	}

	/** Adds a file's types under the unit the current model assigns it. */
	private store(file: string, facts: ApexFacts) {
		const unit = this.model.unitOf(file);
		const types = facts.types.map((type) => ({ file, unit, type }));
		this.files.set(file, { facts, types });
		for (const entry of types) {
			const name = entry.type.name.toLowerCase();
			const sameName = this.byName.get(name);
			if (sameName) {
				sameName.push(entry);
			} else {
				this.byName.set(name, [entry]);
			}
		}
		this.retain(file, facts);
	}

	/**
	 * Records every string, id and list a file's facts hold, so that
	 * `release` can drop the ones no other file holds. Ids are read from the
	 * facts and not assigned again, so a body edit keeps them through
	 * `replace`, which retains the new facts before the old ones go.
	 */
	private retain(file: string, facts: ApexFacts) {
		const strings = new Set<string>();
		const lists: ReadonlyArray<string>[] = [];
		for (const type of facts.types) {
			strings.add(type.name);
			if (type.outer !== undefined) {
				strings.add(type.outer);
			}
			for (const modifier of type.modifiers) {
				strings.add(modifier);
			}
			for (const { name, args } of type.annotations) {
				strings.add(name);
				strings.add(args);
			}
			for (const superType of type.superTypes) {
				strings.add(superType);
			}
			lists.push(type.modifiers);
			for (const member of type.members) {
				strings.add(member.name);
				strings.add(member.type);
				for (const modifier of member.modifiers) {
					strings.add(modifier);
				}
				for (const { name, args } of member.annotations) {
					strings.add(name);
					strings.add(args);
				}
				for (const param of member.params) {
					strings.add(param.name);
					strings.add(param.type);
				}
				if (member.modifiers.length > 0) {
					lists.push(member.modifiers);
				}
			}
		}
		this.pool.retain(file, strings, new Set(facts.symbols), lists);
	}

	/**
	 * Removes a file's types from both maps; false when it was not indexed.
	 * Does not touch the declaration version or the hierarchy cache.
	 * `release` is false while the same file is being re-stored, because the
	 * new facts may hold the same ids and strings.
	 */
	private drop(file: string, release = true): boolean {
		const entry = this.files.get(file);
		if (!entry) {
			return false;
		}
		this.files.delete(file);

		for (const { type } of entry.types) {
			const name = type.name.toLowerCase();
			const remaining = (this.byName.get(name) ?? []).filter(
				(indexed) => indexed.file !== file,
			);
			if (remaining.length > 0) {
				this.byName.set(name, remaining);
			} else {
				this.byName.delete(name);
			}
		}
		if (release) {
			this.pool.release(file);
		}
		return true;
	}
}

/** A platform type without qualifier, type arguments or letter case. */
export const platformName = (type: string) =>
	type
		.replace(/<.*$/s, "")
		.replace(/^(?:system|database|schema)\./i, "")
		.trim()
		.toLowerCase();

/** Whether a declaration carries an annotation, named in lower case. */
const hasAnnotation = (
	{ annotations }: { readonly annotations: ReadonlyArray<{ name: string }> },
	name: string,
) => annotations.some((annotation) => annotation.name.toLowerCase() === name);

/**
 * A member's access. Enum values share their enum's, which type resolution
 * has judged. Without a modifier a class member is private, except one that
 * overrides or may be overridden, and interface members are not judged.
 */
function modifierOf(owner: ApexType, member: ApexMember): Modifier | undefined {
	if (member.kind === "enumValue") {
		return "global";
	}
	const { modifiers } = member;
	if (modifiers.includes("global") || modifiers.includes("webservice")) {
		return "global";
	}
	for (const modifier of ["public", "protected", "private"] as const) {
		if (modifiers.includes(modifier)) {
			return modifier;
		}
	}
	if (
		owner.kind === "interface" ||
		modifiers.includes("override") ||
		modifiers.includes("virtual") ||
		modifiers.includes("abstract")
	) {
		return undefined;
	}
	return "private";
}

/** Instance methods and properties that are not private. */
const isOverridable = ({ kind, modifiers }: ApexMember) =>
	(kind === "method" || kind === "property") &&
	!modifiers.includes("static") &&
	!modifiers.includes("private");

/**
 * Whether lower-case reference parts name a type: `Outer.Inner` exactly, or
 * prefixed with the type's namespace. Triggers are never types.
 */
function matches(
	{ type, unit }: IndexedType,
	parts: ReadonlyArray<string>,
	fromNamespace: string,
): boolean {
	if (type.kind === "trigger") {
		return false;
	}

	const namespace = unit?.project.namespace.toLowerCase() ?? "";
	const typePath = [type.outer?.toLowerCase(), type.name.toLowerCase()].filter(
		(part): part is string => part !== undefined,
	);
	const referencePath = parts.join(".");
	if (
		namespace !== "" &&
		referencePath === `${namespace}.${typePath.join(".")}`
	) {
		return true;
	}
	if (referencePath !== typePath.join(".")) {
		return false;
	}
	// Unqualified names never cross into a foreign namespace.
	return namespace === "" || namespace === fromNamespace.toLowerCase();
}

/** Binary search of a sorted symbol array. */
function contains(sorted: Uint32Array, value: number): boolean {
	let low = 0;
	let high = sorted.length - 1;
	while (low <= high) {
		const mid = (low + high) >> 1;
		if (sorted[mid] === value) {
			return true;
		}
		if (sorted[mid] < value) {
			low = mid + 1;
		} else {
			high = mid - 1;
		}
	}
	return false;
}

/** Declaration shape without offsets, so body edits compare equal. */
function signature(facts: ApexFacts): string {
	return JSON.stringify(facts.types, (key, value) =>
		key === "offset" ||
		key === "end" ||
		key === "doc" ||
		key === "line" ||
		key === "column"
			? undefined
			: value,
	);
}
