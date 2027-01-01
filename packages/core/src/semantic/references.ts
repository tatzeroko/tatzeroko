// TODO: need deeper review

import type { ApexEngine, ApexOccurrence, ApexRelations } from "../apex/engine";
import { propertyOfAttribute } from "../lwc/facts";
import type { LwcIndex } from "../lwc/lwc-index";
import type { LinkIndex, LinkUse } from "../metadata/link-index";
import type { LinkTarget } from "../metadata/link-target";
import { type NamedUse, namedModule } from "../metadata/named";
import { ACTIVITY_OBJECTS } from "../metadata/sobject-index";
import { APEX_MODULE, SCHEMA_MODULE } from "../typings/generate";
import type { SalesforceProject } from "../workspace/model";
import {
	apexNameSymbols,
	labelUse,
	moduleSymbols,
	symbolsAt,
} from "./resolution";
import {
	apexSymbol,
	isDeclaration,
	keyOf,
	namedSymbol,
	nameOf,
	type SemanticSymbol,
	spanOf,
} from "./symbols";
import type {
	ReadText,
	Reference,
	ReferenceReport,
	Span,
	WorkspaceIndexes,
} from "./types";

/**
 * How many candidate files are read ahead of the one being searched. Their
 * reads wait on the disk together; the bound keeps open files and the texts
 * held at once small. Measured on NPSP: 8 searches as fast as 16 to 64,
 * with no more peak memory or event-loop delay than 16.
 */
const READ_AHEAD = 8;

type Settled =
	| { readonly text: string | undefined }
	| { readonly error: unknown };

/** What a read that lost to a cancellation stands for. */
const ABORTED = Symbol("aborted");

/**
 * How long a reference or incoming calls search runs between turns of the
 * event loop, in milliseconds. With texts in memory every read settles
 * without one, so without these turns a cancellation, or any other request,
 * waits for the whole search. A cancellation waits at most this long plus
 * one engine question: every question that grows with the workspace or a
 * file is asked in pages or windows ({@link FILES_PER_PAGE} here, the
 * per-file windows beside each search). A read from disk does not hold a
 * cancellation up: the search stops without waiting for it.
 */
export const YIELD_AFTER_MS = 4;

/**
 * Files asked per `filesMentioningPage`. The engine's work for a page grows
 * with it: on synthetic large in WebAssembly, before V8 optimizes the code,
 * the 4,175 files that mention `log` took 9 to 10 ms in one question.
 */
export const FILES_PER_PAGE = 256;

/**
 * Lets the event loop turn, and then lets the work queued in that turn run
 * before the search goes on. vscode-jsonrpc decodes a message it reads in a
 * setImmediate queued during the turn, behind the search's own, and cancels
 * the request's token only then: with one setImmediate the search would run
 * another {@link YIELD_AFTER_MS} before seeing it. The reader decodes one
 * message per setImmediate, so a cancellation read behind N other messages
 * in one chunk is seen after N turns, each at most {@link YIELD_AFTER_MS}
 * apart.
 */
export const turn = async () => {
	await new Promise((resolve) => setImmediate(resolve));
	await new Promise((resolve) => setImmediate(resolve));
};

/**
 * Paces a search over files: the first `pace` takes a turn of the event
 * loop, so that a cancellation read with the request is seen before any
 * file is asked, and later ones take one once `YIELD_AFTER_MS` have passed
 * since the last. Each answers whether `signal` is aborted.
 */
export const createPacer = (signal: AbortSignal | undefined) => {
	let lastTurn = Number.NEGATIVE_INFINITY;
	return async (): Promise<boolean> => {
		if (performance.now() - lastTurn > YIELD_AFTER_MS) {
			await turn();
			lastTurn = performance.now();
		}
		return signal?.aborted === true;
	};
};

/**
 * The files that mention a name, in path order, asked in pages with `pace`
 * before each; undefined once it says the search is cancelled.
 */
export async function filesMentioningPaced(
	apex: ApexEngine,
	name: string,
	pace: () => Promise<boolean>,
): Promise<string[] | undefined> {
	const files: string[] = [];
	for (;;) {
		if (await pace()) {
			return undefined;
		}
		const page = apex.filesMentioningPage(name, files.at(-1), FILES_PER_PAGE);
		files.push(...page.files);
		if (!page.hasMore) {
			return files;
		}
	}
}

/**
 * Places a file spells a name at, read per `occurrencesWindow`. The
 * engine's work for a window grows with it: NPSP's `fflib_InOrderTest.cls`
 * spells `add` 555 times, 3.5 ms in one question with Node-API.
 */
export const OCCURRENCES_PER_WINDOW = 64;

/** What {@link occurrencesPaced} answers once `pace` says the search is cancelled. */
const CANCELLED = Symbol("cancelled");

/**
 * The places a file spells a name at, asked in windows with `pace` after
 * each. Undefined when a window finds the text stale, so that none of the
 * file's places are used; {@link CANCELLED} once `pace` says so.
 */
async function occurrencesPaced(
	apex: ApexEngine,
	file: string,
	text: string,
	name: string,
	{ isType, isCall }: { readonly isType: boolean; readonly isCall: boolean },
	pace: () => Promise<boolean>,
): Promise<ApexOccurrence[] | undefined | typeof CANCELLED> {
	const occurrences: ApexOccurrence[] = [];
	let from: number | undefined = 0;
	while (from !== undefined) {
		const found = apex.occurrencesWindow(file, text, name, isType, {
			from,
			limit: OCCURRENCES_PER_WINDOW,
			isCall,
		});
		if (!found) {
			return undefined;
		}
		occurrences.push(...found.occurrences);
		from = found.next;
		if (from !== undefined && (await pace())) {
			return CANCELLED;
		}
	}
	return occurrences;
}

/** A search's answer once its signal is aborted. */
const CANCELLED_REFERENCES: ReferenceReport = {
	references: [],
	undecided: [],
	complete: false,
	cancelled: true,
};

/**
 * Each candidate with its text, in candidate order. Up to
 * {@link READ_AHEAD} later candidates are read while one is searched, so
 * the reads wait on the disk together rather than one after another: with
 * the one awaited, up to {@link READ_AHEAD} + 1 are in flight. `file` is
 * given `text`, unread. A failed read throws when its candidate's turn
 * comes, as reading it then would have. Every read started has settled by
 * the time this ends, early or not, so none outlives the search, unless
 * `signal` is aborted: then this ends at once, without waiting for the read
 * awaited, and the reads in flight finish unobserved, their texts dropped.
 */
export async function* textsInOrder(
	candidates: Iterable<string>,
	file: string,
	text: string,
	readText: ReadText,
	signal?: AbortSignal,
): AsyncGenerator<readonly [string, string | undefined]> {
	const files = [...candidates];
	// Reads started and not yet taken, in candidate order. A read leaves as
	// its candidate's turn comes, so that a search holds only the texts
	// ahead of it: holding every text read to the end kept them alive past
	// young collections and raised peak memory by tens of MiB on NPSP.
	const pending: Promise<Settled>[] = [];
	let started = 0;
	const startRead = (candidate: string): Promise<Settled> =>
		candidate === file
			? Promise.resolve({ text })
			: readText(candidate).then(
					(read) => ({ text: read }),
					(error: unknown) => ({ error }),
				);
	// Listed first, so that it wins a race against a read already settled.
	let stop: (() => void) | undefined;
	const aborted =
		signal &&
		new Promise<typeof ABORTED>((resolve) => {
			stop = () => resolve(ABORTED);
			if (signal.aborted) {
				stop();
			} else {
				signal.addEventListener("abort", stop, { once: true });
			}
		});
	try {
		for (let index = 0; index < files.length; index++) {
			while (started < files.length && started <= index + READ_AHEAD) {
				pending.push(startRead(files[started++]));
			}
			const [reading] = pending.splice(0, 1);
			const settled = aborted
				? await Promise.race([aborted, reading])
				: await reading;
			if (settled === ABORTED) {
				return;
			}
			if ("error" in settled) {
				throw settled.error;
			}
			yield [files[index], settled.text];
		}
	} finally {
		if (signal && stop) {
			signal.removeEventListener("abort", stop);
		}
		// Reads settle to a value, never a rejection, so those left behind
		// on a cancellation cannot fail unobserved.
		if (!signal?.aborted) {
			await Promise.all(pending);
		}
	}
}

/** Stands in where a file has no project, and so no components. */
const NO_PROJECT: SalesforceProject = {
	root: "",
	namespace: "",
	units: [],
	problems: [],
};

/** Answers `HostWorkspace.references` for a normalised path. */
export async function referencesAt(
	indexes: WorkspaceIndexes,
	file: string,
	text: string,
	offset: number,
	readText: ReadText,
	signal?: AbortSignal,
): Promise<ReferenceReport> {
	if (signal?.aborted) {
		return CANCELLED_REFERENCES;
	}
	const { apex, sobjects } = indexes;
	const symbols = symbolsAt(indexes, file, text, offset);
	const names = new Set(symbols.map(nameOf));
	if (symbols.length === 0 || names.size > 1) {
		return { references: [], undecided: [], complete: false };
	}

	// One kind for all of them: symbolsAt never mixes kinds.
	const [symbol] = symbols;
	if (symbol.kind === "named") {
		return namedReferences(indexes, symbols, file, text, readText, signal);
	}

	// A template's own uses; the class's `this.name` and other templates are
	// not read, so the list is never complete.
	if (symbol.kind === "loop" || symbol.kind === "member") {
		const { name, uses } = symbol.kind === "loop" ? symbol.local : symbol;
		return {
			references: uses.map((offset) => ({
				file,
				offset,
				length: name.length,
				certain: true,
				relation: "direct",
			})),
			undecided: [],
			complete: false,
		};
	}
	if (symbol.kind === "api") {
		return apiReferences(indexes, symbol);
	}

	const references: Reference[] = lwcUses(indexes, symbols).map((span) => ({
		...span,
		certain: true,
		relation: "direct",
	}));
	references.push(...linkUses(indexes, symbols));
	const undecided: Span[] = [];
	if (symbol.kind === "component") {
		return { references, undecided, complete: true };
	}

	// Apex names objects in too many ways (types, SOQL, describes) to list.
	if (symbol.kind === "object") {
		return { references, undecided, complete: false };
	}

	// Without an engine nothing in Apex is read, so uses may be missing.
	if (!apex) {
		return { references, undecided, complete: false };
	}

	const targets = new Set(symbols.map(keyOf));
	const { relations, platformTypes, isFamilyComplete } = relationsOf(
		apex,
		symbols,
	);
	// Also incomplete when a file that may hold uses cannot be read, or was
	// read with other text than the engine indexed.
	let complete = isFamilyComplete;
	const stale: string[] = [];
	const isType = symbol.kind === "apex" && symbol.declared.member === undefined;
	const pace = createPacer(signal);
	// Which spellings each file mentions, so that no file is asked for one it
	// does not hold.
	const mentioned = new Map<string, Spelling[]>();
	const isConstructor =
		symbol.kind === "apex" && symbol.declared.member?.kind === "constructor";
	const sought = {
		isType,
		isCall:
			isConstructor ||
			(symbol.kind === "apex" && symbol.declared.member?.kind === "method"),
	};
	for (const spelling of spellingsOf(indexes.model, symbols)) {
		const files = await filesMentioningPaced(apex, spelling.name, pace);
		if (!files) {
			return CANCELLED_REFERENCES;
		}
		for (const candidate of files) {
			const known = mentioned.get(candidate);
			if (known) {
				known.push(spelling);
			} else {
				mentioned.set(candidate, [spelling]);
			}
		}
	}
	// A constructor is also run by a chain, which spells no class name; a file
	// that chains to it mentions the class all the same.
	if (isConstructor) {
		for (const spellings of mentioned.values()) {
			spellings.push(
				{ name: "this", isPrefixed: false, isChain: true },
				{ name: "super", isPrefixed: false, isChain: true },
			);
		}
	}
	for await (const [candidate, source] of textsInOrder(
		[...mentioned.keys()].sort(),
		file,
		text,
		readText,
		signal,
	)) {
		// After the previous file's question, so that a cancellation read in
		// the turn it took stops the search before another file is asked.
		if (await pace()) {
			return CANCELLED_REFERENCES;
		}
		if (source === undefined) {
			complete = false;
			continue;
		}

		const occurrences: (ApexOccurrence & { readonly spelling: Spelling })[] =
			[];
		let isStale = false;
		for (const spelling of mentioned.get(candidate) ?? []) {
			// A prefixed name reaches the field from any project that writes it;
			// the search follows only declared dependencies.
			if (
				spelling.isPrefixed &&
				candidate !== file &&
				!reachesSymbols(indexes, symbols, candidate)
			) {
				continue;
			}
			const found = await occurrencesPaced(
				apex,
				candidate,
				source,
				spelling.name,
				sought,
				pace,
			);
			if (found === CANCELLED) {
				return CANCELLED_REFERENCES;
			}
			if (!found) {
				isStale = true;
				break;
			}
			occurrences.push(...found.map((use) => ({ ...use, spelling })));
		}
		if (isStale) {
			stale.push(candidate);
			complete = false;
			continue;
		}

		occurrences.sort((a, b) => a.offset - b.offset);
		for (const found of occurrences) {
			const span = {
				file: candidate,
				offset: found.offset,
				length: found.spelling.name.length,
			};
			// Where `new T(` names the type, only the constructor it runs counts.
			const uses = (
				isConstructor ? (found.constructors ?? []) : found.names
			).flatMap((use) => apexNameSymbols(sobjects, use, candidate));
			if (uses.some((use) => isDeclaration(use, candidate, found.offset))) {
				continue;
			}

			// `this.name` and `super.name` are no chains.
			if (uses.length === 0 && isConstructor && found.spelling.isChain) {
				continue;
			}
			if (uses.length === 0) {
				// A call through a platform interface that the class implements.
				if (
					found.isUnfollowed &&
					mayRead(indexes, symbols, candidate, found.spelling)
				) {
					// A query reads it through a step nothing describes.
					references.push({ ...span, certain: false, relation: "direct" });
				} else if (found.receiver && platformTypes.has(found.receiver)) {
					references.push({
						...span,
						certain: false,
						relation: "mayDispatch",
					});
				} else if (found.isUndecided) {
					undecided.push(span);
				}
				continue;
			}

			// How each declaration this use fits relates to the symbol, if at all.
			const related = uses.flatMap((use) => {
				const key = keyOf(use);
				if (targets.has(key)) {
					return ["direct" as const];
				}
				const relation = relations.get(key);
				return relation ? [relation] : [];
			});
			if (related.length === 0) {
				continue;
			}

			references.push({
				...span,
				certain:
					related.length === uses.length &&
					!found.isIncomplete &&
					!found.isUnfollowed,
				relation: related.includes("direct") ? "direct" : related[0],
				...(found.isIncomplete ? { incomplete: true } : {}),
			});
		}
	}

	if (signal?.aborted) {
		return CANCELLED_REFERENCES;
	}
	return {
		references,
		undecided,
		complete,
		...(stale.length > 0 ? { stale } : {}),
	};
}

/** One way Apex writes the name of what is searched for. */
interface Spelling {
	readonly name: string;
	/** Whether it carries the namespace prefix of the declaring project. */
	readonly isPrefixed: boolean;
	/** Whether it is `this` or `super`, which chain to a constructor. */
	readonly isChain?: boolean;
}

/**
 * The names Apex may write the symbols with. A custom field is also written
 * with its project's namespace prefix, and a custom lookup by its
 * relationship, `Parent__r` for `Parent__c`. Anything else has its own name
 * only. What each spelling stands for is still decided where it is written.
 */
function spellingsOf(
	model: WorkspaceIndexes["model"],
	symbols: ReadonlyArray<SemanticSymbol>,
): Spelling[] {
	const spellings = new Map<string, Spelling>();
	const add = (name: string, isPrefixed: boolean) => {
		spellings.set(name.toLowerCase(), { name, isPrefixed });
	};
	for (const symbol of symbols) {
		if (symbol.kind !== "field") {
			add(nameOf(symbol), false);
			continue;
		}

		// A view from outside the namespace names the field with its prefix.
		const declared = symbol.name.slice(-symbol.span.length);
		if (!/__c$/i.test(declared)) {
			add(symbol.name, false);
			continue;
		}

		const namespace = model.projectOf(symbol.span.file)?.namespace;
		const names = symbol.isLookup
			? [declared, `${declared.slice(0, -1)}r`]
			: [declared];
		for (const name of names) {
			add(name, false);
			if (namespace) {
				add(`${namespace}__${name}`, true);
			}
		}
	}
	return [...spellings.values()];
}

/** Whether a file's project reaches one of the symbols' declarations. */
function reachesSymbols(
	{ model }: WorkspaceIndexes,
	symbols: ReadonlyArray<SemanticSymbol>,
	file: string,
): boolean {
	const project = model.projectOf(file);
	return symbols.some(
		(symbol) =>
			project !== undefined && model.reaches(project, spanOf(symbol).file),
	);
}

/**
 * Whether a file can name one of the fields among the symbols so spelled:
 * its project reaches the field's, in the same namespace unless the spelling
 * carries the prefix.
 */
function mayRead(
	{ model }: WorkspaceIndexes,
	symbols: ReadonlyArray<SemanticSymbol>,
	file: string,
	{ isPrefixed }: Spelling,
): boolean {
	const project = model.projectOf(file);
	return symbols.some(
		(symbol) =>
			symbol.kind === "field" &&
			project !== undefined &&
			(isPrefixed ||
				project.namespace === model.projectOf(symbol.span.file)?.namespace) &&
			model.reaches(project, symbol.span.file),
	);
}

/** Answers `HostWorkspace.componentUses` for a normalised path. */
export function componentUses(
	indexes: WorkspaceIndexes,
	file: string,
): Reference[] {
	const symbol: SemanticSymbol = { kind: "component", file };
	return [
		...lwcUses(indexes, [symbol]).map((span) => ({
			...span,
			certain: true,
			relation: "direct" as const,
		})),
		...linkUses(indexes, [symbol]),
	];
}

/**
 * Other declarations whose calls can reach the Apex members among the
 * symbols, or the reverse, by key, and platform types they may be called
 * through. Incomplete when a family reaches outside the workspace.
 */
function relationsOf(
	apex: ApexEngine,
	symbols: ReadonlyArray<SemanticSymbol>,
): {
	readonly relations: ReadonlyMap<
		string,
		ApexRelations["related"][number]["relation"]
	>;
	readonly platformTypes: ReadonlySet<string>;
	readonly isFamilyComplete: boolean;
} {
	const members = symbols.flatMap((symbol) =>
		symbol.kind === "apex" && symbol.declared.member
			? [{ file: symbol.declared.file, offset: symbol.declared.offset }]
			: [],
	);
	const { related, platformTypes, isComplete } = apex.relations(members);
	return {
		relations: new Map(
			related.map(({ file, offset, relation }) => [
				`${file}\0${offset}`,
				relation,
			]),
		),
		platformTypes: new Set(platformTypes),
		isFamilyComplete: isComplete,
	};
}

/**
 * Attributes that set an `@api` member, in every template that uses the
 * component. Never complete: scripts and tests may set it too, and a spread
 * may set it without naming it, which is undecided.
 */
function apiReferences(
	indexes: WorkspaceIndexes,
	symbol: Extract<SemanticSymbol, { kind: "api" }>,
): ReferenceReport {
	const { templateUses, name: member } = symbol;
	// The component's own templates, so that asking from one and from the
	// declaration lists the same; the text asked about may be newer.
	const own = new Map(indexes.lwc.ownUses(symbol.component, member));
	if (templateUses) {
		own.set(templateUses.file, templateUses.offsets);
	}
	const references: Reference[] = [...own].flatMap(([file, offsets]) =>
		offsets.map((offset) => ({
			file,
			offset,
			length: member.length,
			certain: true,
			relation: "direct" as const,
		})),
	);
	const undecided: Span[] = [];
	const componentsOf = componentsByProject(indexes.lwc);
	for (const [file, tags] of indexes.lwc.templates()) {
		const project = indexes.model.projectOf(file);
		if (!project) {
			continue;
		}

		for (const tag of tags) {
			if (componentsOf(project).get(tag.module) !== symbol.component) {
				continue;
			}

			for (const { name, offset } of tag.attributes) {
				const span = { file, offset, length: name.length };
				if (propertyOfAttribute(name) === symbol.name) {
					references.push({ ...span, certain: true, relation: "direct" });
				} else if (name === "lwc:spread") {
					undecided.push(span);
				}
			}
		}
	}

	return { references, undecided, complete: false };
}

/**
 * Components of each project, listed once per question: the lookup it
 * returns computes a project's components on first use and keeps them.
 */
function componentsByProject(lwc: LwcIndex) {
	const cachedComponents = new Map<
		SalesforceProject,
		ReadonlyMap<string, string>
	>();
	return (project: SalesforceProject) => {
		const components = cachedComponents.get(project) ?? lwc.components(project);
		cachedComponents.set(project, components);
		return components;
	};
}

/**
 * The Apex methods each project may import, by lower-case module name without
 * the `@salesforce/apex/` prefix. Listed once per project and question.
 */
function apexModulesByProject({ apex }: WorkspaceIndexes) {
	const cachedModules = new Map<
		SalesforceProject,
		ReadonlyMap<string, string>
	>();
	return (project: SalesforceProject) => {
		const modules =
			cachedModules.get(project) ??
			new Map(
				(apex?.importableMethods(project.root) ?? []).map(
					({ module, declared }) => [
						module.slice(APEX_MODULE.length).toLowerCase(),
						keyOf(apexSymbol(declared)),
					],
				),
			);
		cachedModules.set(project, modules);
		return modules;
	};
}

/**
 * Uses in metadata, markup and tests, read from the link index by target.
 * A target without a namespace prefix is looked up with and without the
 * project's prefix. A certain use is never replaced by an uncertain one.
 */
function linkUses(
	indexes: WorkspaceIndexes,
	symbols: ReadonlyArray<SemanticSymbol>,
): Reference[] {
	const { model, links, sobjects } = indexes;
	const usesByPosition = new Map<string, Reference>();
	const componentsOf = componentsByProject(indexes.lwc);
	const apexModulesOf = apexModulesByProject(indexes);
	const addUse = (use: LinkUse, certain: boolean) => {
		const key = `${use.file}\0${use.offset}`;
		if (usesByPosition.get(key)?.certain) {
			return;
		}

		usesByPosition.set(key, {
			file: use.file,
			offset: use.offset,
			length: use.length,
			certain: certain && use.certain,
			relation: "direct",
		});
	};
	const addUsesOf = (
		target: LinkTarget,
		owner: SalesforceProject | undefined,
		certain = true,
		accepts: (file: string) => boolean = () => true,
	) => {
		for (const use of links.usesOf(target)) {
			const project = model.projectOf(use.file);
			// Names without a prefix belong to the namespace they are written in.
			if (project?.namespace !== owner?.namespace || !accepts(use.file)) {
				continue;
			}

			addUse(use, certain);
		}
	};
	// A test names another namespace's method with that namespace, and it is
	// this method where the test's project may import that module.
	const addNamespacedUsesOf = (module: string, key: string) => {
		for (const use of links.usesOf(`method:${module}`)) {
			const project = model.projectOf(use.file);
			if (project && apexModulesOf(project).get(module.toLowerCase()) === key) {
				addUse(use, true);
			}
		}
	};
	for (const symbol of symbols) {
		const file = spanOf(symbol).file;
		const project = model.projectOf(file);
		const prefixes = project?.namespace ? ["", `${project.namespace}__`] : [""];
		if (symbol.kind === "component") {
			const name = /\/lwc\/([^/]+)\//.exec(file)?.[1];
			if (name) {
				// A namespace also names its own components; without one, only `c/`.
				const modules = project?.namespace
					? [`c/${name}`, `${project.namespace}/${name}`]
					: [`c/${name}`];
				for (const module of modules) {
					addUsesOf(
						`component:${module}`,
						project,
						true,
						// The module, read as `c/`, names this component where it is used.
						(use) =>
							componentsOf(model.projectOf(use) ?? project ?? NO_PROJECT).get(
								module.replace(/^[^/]+/, "c"),
							) === file,
					);
				}
			}
		} else if (symbol.kind === "apex") {
			const { name, owner, isInner, member } = symbol.declared;
			if (isInner) {
				continue;
			}
			if (!member) {
				for (const prefix of prefixes) {
					addUsesOf(`class:${prefix}${name}`, project);
				}
				continue;
			}
			if (member.kind !== "method" || owner === undefined) {
				continue;
			}

			addUsesOf(`method:${owner}.${name}`, project);
			if (project?.namespace) {
				addNamespacedUsesOf(
					`${project.namespace}.${owner}.${name}`,
					keyOf(symbol),
				);
			}
			const annotations = new Set(
				member.annotations.map((annotation) => annotation.toLowerCase()),
			);
			// A flow names the class, and a class has one invocable method.
			if (annotations.has("invocablemethod")) {
				addUsesOf(`class:${owner}`, project, true, (use) =>
					/\.flow(?:-meta\.xml)?$/.test(use),
				);
			}

			// Aura names a method without its class; its bundle's controller decides.
			if (annotations.has("auraenabled")) {
				addUsesOf(`method:*.${name}`, project, false, (use) =>
					isAuraControllerOf(links, use, owner),
				);
			}
		} else if (symbol.kind === "field") {
			const object =
				/\/objects\/([^/]+)\//.exec(file)?.[1] ??
				/([^/]+)\.cls$/.exec(file)?.[1];
			// Only a file of a known object can be named with that object.
			if (object) {
				const declared = symbol.name.slice(-symbol.span.length);
				// An `Activity` field is also a field of `Task` and of `Event`,
				// unless that object declares its own of the name.
				const objects =
					object.toLowerCase() === "activity"
						? [
								object,
								...ACTIVITY_OBJECTS.filter(
									(shared) =>
										sobjects.field(shared, declared, file)?.file === file,
								),
							]
						: [object];
				for (const prefix of prefixes) {
					for (const objectPrefix of prefixes) {
						for (const named of objects) {
							addUsesOf(
								`field:${objectPrefix}${named}.${prefix}${symbol.name}`,
								project,
							);
						}
					}
				}
			}

			// A field named without its object may be this one.
			addUsesOf(`field:*.${symbol.name}`, project, false);
		} else if (symbol.kind === "object") {
			for (const prefix of prefixes) {
				addUsesOf(`object:${prefix}${symbol.name}`, project);
			}
		}
	}

	return [...usesByPosition.values()];
}

/** Whether an Aura script belongs to a bundle with this Apex controller. */
function isAuraControllerOf(
	links: LinkIndex,
	script: string,
	className: string,
): boolean {
	const bundleFolder = script.replace(/\/[^/]+$/, "/");
	return links
		.usesOf(`class:${className}`)
		.some((use) => use.file.startsWith(bundleFolder));
}

/**
 * Uses of labels, permissions, resources and channels: imports in
 * components, names in metadata and, for labels, `Label.Name` in Apex. Only
 * labels and channels can be complete; a label is not when Apex reads one
 * by a computed name.
 */
async function namedReferences(
	{ apex, lwc, links, named }: WorkspaceIndexes,
	symbols: ReadonlyArray<SemanticSymbol>,
	file: string,
	text: string,
	readText: ReadText,
	signal: AbortSignal | undefined,
): Promise<ReferenceReport> {
	const targets = new Set(symbols.map(keyOf));
	const definitions = symbols.flatMap((symbol) =>
		symbol.kind === "named" ? [symbol.definition] : [],
	);
	const [{ kind, name }] = definitions;
	const isTargetUse = (use: NamedUse, from: string) =>
		named
			.resolve(use.kind, use.namespace, use.name, from)
			.some((definition) => targets.has(keyOf(namedSymbol(definition))));
	const referencesByPosition = new Map<string, Reference>();
	const addReference = (span: Span, certain: boolean) => {
		const key = `${span.file}\0${span.offset}`;
		if (referencesByPosition.get(key)?.certain) {
			return;
		}

		referencesByPosition.set(key, { ...span, certain, relation: "direct" });
	};

	// A module is resolved as from a file at the root of its importer's project.
	const importsTarget = (module: string, project: SalesforceProject) => {
		const namedImport = namedModule(module);
		return (
			namedImport !== undefined &&
			isTargetUse(
				{ ...namedImport, offset: 0, length: 0, certain: true },
				`${project.root}/_`,
			)
		);
	};
	// Reads that come from memory give the event loop no turn of their own.
	const pace = createPacer(signal);
	for (const use of lwc.uses(importsTarget)) {
		if (await pace()) {
			return CANCELLED_REFERENCES;
		}
		// Where the name starts within the module, so the reference covers it alone.
		const nameStart = namedModule(
			(await readText(use.file))?.slice(use.offset, use.offset + use.length) ??
				"",
		)?.at;
		const span =
			nameStart === undefined
				? use
				: {
						file: use.file,
						offset: use.offset + nameStart,
						length: use.length - nameStart,
					};
		addReference(span, true);
	}

	// Metadata names a definition with or without its namespace.
	const namespaces = new Set([
		"",
		"c",
		...definitions.map((definition) =>
			definition.project.namespace.toLowerCase(),
		),
	]);
	for (const namespace of namespaces) {
		for (const use of links.usesOf(
			`${kind}:${namespace}.${name.toLowerCase()}`,
		)) {
			if (
				isTargetUse(
					{
						kind,
						...(namespace ? { namespace } : {}),
						name,
						offset: 0,
						length: 0,
						certain: true,
					},
					use.file,
				)
			) {
				addReference(use, use.certain);
			}
		}
	}

	const undecided: Span[] = [];
	const stale: string[] = [];
	let complete = kind === "label" || kind === "channel";
	if (kind === "label" && !apex) {
		complete = false;
	} else if (kind === "label" && apex) {
		// Files that name the label, and those that may read one by a computed name.
		const naming = await filesMentioningPaced(apex, name, pace);
		const reading = naming && (await filesMentioningPaced(apex, "Label", pace));
		if (!naming || !reading) {
			return CANCELLED_REFERENCES;
		}
		const candidates = new Set([...naming, ...reading]);
		for await (const [candidate, source] of textsInOrder(
			candidates,
			file,
			text,
			readText,
			signal,
		)) {
			if (await pace()) {
				return CANCELLED_REFERENCES;
			}
			if (source === undefined) {
				complete = false;
				continue;
			}

			const read = apex.labelUses(candidate, source);
			if (!read) {
				stale.push(candidate);
				complete = false;
				continue;
			}

			const { uses, dynamic } = read;
			for (const use of uses.map(labelUse)) {
				if (
					use.name.toLowerCase() === name.toLowerCase() &&
					isTargetUse(use, candidate)
				) {
					addReference(
						{ file: candidate, offset: use.offset, length: use.length },
						use.certain,
					);
				}
			}

			// A label read by a computed name may be this one.
			for (const dynamicOffset of dynamic) {
				undecided.push({
					file: candidate,
					offset: dynamicOffset,
					length: "Label".length,
				});
				complete = false;
			}
		}
	}

	if (signal?.aborted) {
		return CANCELLED_REFERENCES;
	}
	return {
		references: [...referencesByPosition.values()],
		undecided,
		complete,
		...(stale.length > 0 ? { stale } : {}),
	};
}

/**
 * Imports and template tags in components that name the first symbol's
 * declaration: a component, any of the symbols' Apex methods, or an object
 * or field through `@salesforce/schema`. Empty for anything else.
 */
function lwcUses(
	indexes: WorkspaceIndexes,
	symbols: ReadonlyArray<SemanticSymbol>,
): Span[] {
	const { model, apex, lwc } = indexes;
	const [symbol] = symbols;
	if (symbol.kind === "component") {
		const componentsOf = componentsByProject(indexes.lwc);
		return lwc.uses(
			(module, project) => componentsOf(project).get(module) === symbol.file,
		);
	}

	if (symbol.kind === "apex" && symbol.declared.member?.kind === "method") {
		const keys = new Set(symbols.map(keyOf));
		// Lower-case modules of the methods, by the project that imports them.
		const modulesByProject = new Map<SalesforceProject, Set<string>>();
		for (const project of model.projects) {
			modulesByProject.set(
				project,
				new Set(
					(apex?.importableMethods(project.root) ?? [])
						.filter(({ declared }) => keys.has(keyOf(apexSymbol(declared))))
						.map(({ module }) => module.toLowerCase()),
				),
			);
		}

		return lwc.uses(
			(module, project) =>
				modulesByProject.get(project)?.has(module.toLowerCase()) === true,
		);
	}

	if (symbol.kind !== "field" && symbol.kind !== "object") {
		return [];
	}

	return lwc.uses(
		(module, project) =>
			module.startsWith(SCHEMA_MODULE) &&
			moduleSymbols(indexes, module, project).some(
				(use) => keyOf(use) === keyOf(symbol),
			),
	);
}
