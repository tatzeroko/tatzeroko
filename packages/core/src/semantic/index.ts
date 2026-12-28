import type {
	ApexCallsFrom,
	ApexCompletion,
	ApexDocumentSymbols,
	ApexEngine,
	ApexImplementations,
	ApexItemsAt,
	ApexRelations,
	ApexSchema,
	ApexSubtypes,
	ApexSupertypes,
	ApexSymbolKey,
	ApexWorkspaceSymbol,
	ApexWorkspaceSymbols,
	SignatureHelp,
} from "../apex/engine";
import { lwcImports } from "../lwc/facts";
import { LwcIndex } from "../lwc/lwc-index";
import { LinkIndex } from "../metadata/link-index";
import { metadataKind } from "../metadata/links";
import { NamedIndex } from "../metadata/named-index";
import {
	isDescribeFile,
	isSObjectFile,
	type SchemaSnapshot,
	SObjectIndex,
} from "../metadata/sobject-index";
import { WorkspaceModel } from "../workspace/model";
import { normalizePath } from "../workspace/paths";
import { isApexFile, isComponentMetaFile, isLwcFile } from "../workspace/scan";
import { apexLayout, createApexSchema } from "./apex-host";
import { type IncomingCallsReport, incomingCallsOf } from "./calls";
import { apexHoverAt, templateHoverAt } from "./hovers";
import { componentUses, referencesAt } from "./references";
import { importAt, symbolsAt } from "./resolution";
import { spanOf } from "./symbols";
import type {
	ReadText,
	Reference,
	ReferenceReport,
	Span,
	WorkspaceIndexes,
} from "./types";

export type {
	IncomingCaller,
	IncomingCallsReport,
	IncompleteCall,
} from "./calls";
export type { Reference, ReferenceReport, Relation, Span } from "./types";

/** Settings fixed for a workspace's lifetime. */
export type HostWorkspaceOptions = {
	/**
	 * Resolves a loop binding or a component member named in a template. Off by
	 * default: Salesforce's LWC server answers these where it runs.
	 */
	readonly lwcTemplateNavigation?: boolean;
	readonly crossProjectApex?: boolean;
};

/**
 * A workspace's projects, components and metadata, and questions across its
 * languages.
 *
 * The workspace owns the model and one index per kind of source other than
 * Apex, and it decides which index takes a file. Apex belongs to the engine:
 * the workspace gives it files, the package layout and the objects it asks
 * for, and joins its answers with what the indexes know. Without an engine,
 * questions about Apex have no answer and the others still do.
 *
 * Questions are answered by the modules beside it, which keep no state
 * between questions. Paths are accepted in any form.
 */
export class HostWorkspace implements WorkspaceIndexes {
	/** Only `setModel` replaces it, so that the indexes always share it. */
	private currentModel = new WorkspaceModel([]);
	private readonly apexFiles = new Set<string>();
	private engine: ApexEngine | undefined;
	private readonly crossProjectApex: boolean;
	readonly lwcTemplateNavigation: boolean;
	readonly lwc: LwcIndex;
	readonly sobjects = new SObjectIndex(this.currentModel, (texts) =>
		this.apex?.describeObjects(texts),
	);
	readonly links = new LinkIndex();
	readonly named = new NamedIndex(this.currentModel);

	/**
	 * `createEngine` starts an empty engine that asks `schema` for objects.
	 * With `crossProjectApex`, Apex resolves types of projects a file's own
	 * neither is nor declares; without it, they do not resolve at all.
	 */
	constructor(
		createEngine?: (schema: ApexSchema) => ApexEngine,
		options: HostWorkspaceOptions = {},
	) {
		this.crossProjectApex = options.crossProjectApex === true;
		this.lwcTemplateNavigation = options.lwcTemplateNavigation === true;
		this.lwc = new LwcIndex(this.currentModel, this.lwcTemplateNavigation);
		this.engine = createEngine?.(createApexSchema(this.sobjects));
	}

	/** Undefined when none was given, and once `stopApex` was called. */
	get apex(): ApexEngine | undefined {
		return this.engine;
	}

	/** Leaves Apex unanswered from now on, as after a failure of its engine. */
	stopApex() {
		this.engine = undefined;
	}

	/** The projects and package directories files are read against. */
	get model(): WorkspaceModel {
		return this.currentModel;
	}

	/** Replaces the model; every index that reads it follows. */
	setModel(model: WorkspaceModel) {
		this.currentModel = model;
		this.named.setModel(model);
		this.lwc.setModel(model);
		this.sobjects.setModel(model);
		this.apex?.setLayout(apexLayout(model, this.crossProjectApex));
	}

	/**
	 * Gives a file's text to the indexes that read it. Links are recorded for
	 * any metadata file; then the first index that claims the file takes it.
	 * Returns true when generated declarations may have changed.
	 *
	 * `indexApex` gives an Apex file to the engine another way than as text,
	 * such as from a syntax tree the caller keeps.
	 */
	update(
		path: string,
		text: string,
		indexApex = (file: string) => this.apex?.updateFile(file, text),
	): boolean {
		const file = normalizePath(path);
		const claimed = this.updateBesideApex(file, text);
		if (claimed !== "apex") {
			return claimed;
		}

		indexApex(file);
		this.apexFiles.add(file);
		// Offsets move with any edit, and declaration maps follow them.
		return true;
	}

	/**
	 * Gives texts to the indexes, as `update` would one after another, with the
	 * Apex files parsed together. Returns true when generated declarations may
	 * have changed.
	 */
	updateAll(
		files: ReadonlyArray<readonly [path: string, text: string]>,
	): boolean {
		let changed = false;
		const apexFiles: [string, string][] = [];
		const describeFiles: [string, string][] = [];
		for (const [path, text] of files) {
			const file = normalizePath(path);
			const claimed = this.updateBesideApex(file, text, describeFiles);
			if (claimed === "apex") {
				apexFiles.push([file, text]);
			} else {
				changed = claimed || changed;
			}
		}
		// Describe files touch no other index, so the engine reads them
		// together after the others; they keep their order, as the last
		// describe of an object in a project is the one kept.
		this.sobjects.updateDescribedFiles(describeFiles);

		if (apexFiles.length === 0) {
			return changed;
		}
		this.apex?.indexFiles(apexFiles);
		for (const [file] of apexFiles) {
			this.apexFiles.add(file);
		}
		return true;
	}

	/**
	 * Everything `update` does before Apex: returns "apex" when the file is the
	 * engine's to take, otherwise whether generated declarations may have
	 * changed. A describe file goes to `describeFiles` when given, for the
	 * caller to index with the others, and is indexed now otherwise.
	 */
	private updateBesideApex(
		file: string,
		text: string,
		describeFiles?: [string, string][],
	): boolean | "apex" {
		if (metadataKind(file) !== undefined) {
			this.links.update(file, text);
		}

		// Generated declarations include a module per definition.
		if (this.named.update(file, text)) {
			return true;
		}

		if (isDescribeFile(file)) {
			if (describeFiles) {
				describeFiles.push([file, text]);
			} else {
				this.sobjects.update(file, text);
			}
			return true;
		}

		if (isApexFile(file)) {
			return "apex";
		}

		if (isSObjectFile(file)) {
			this.sobjects.update(file, text);
			return true;
		}

		return (
			(isLwcFile(file) || isComponentMetaFile(file)) &&
			this.lwc.update(file, text)
		);
	}

	/**
	 * Gives the project at `root` an org schema snapshot, or takes it away
	 * with undefined. Returns true: generated declarations may have changed.
	 */
	setSchemaSnapshot(
		root: string,
		snapshot: SchemaSnapshot | undefined,
	): boolean {
		this.sobjects.setSnapshot(root, snapshot);
		return true;
	}

	/** Forgets a file in every index. */
	remove(path: string) {
		const file = normalizePath(path);
		if (this.apexFiles.delete(file)) {
			this.apex?.removeFile(file);
		}
		this.sobjects.remove(file);
		this.lwc.remove(file);
		this.links.remove(file);
		this.named.remove(file);
	}

	/** Files the workspace holds; a file held by several indexes is listed by each. */
	*paths(): Generator<string> {
		yield* this.apexFiles;
		yield* this.lwc.paths();
		yield* this.sobjects.paths();
		yield* this.links.paths();
		yield* this.named.paths();
	}

	/** How many Apex files the engine was given. */
	get apexFileCount(): number {
		return this.apexFiles.size;
	}

	/** Module a script's name refers to, at its import or at a use of its binding. */
	moduleAt(path: string, text: string, offset: number): string | undefined {
		const file = normalizePath(path);
		if (!isLwcFile(file) || file.endsWith(".html")) {
			return undefined;
		}

		return importAt(lwcImports(text), text, offset)?.module;
	}

	/**
	 * Targets of the name at an offset, one per declaration. Empty rather than
	 * a guess.
	 */
	definitions(path: string, text: string, offset: number): Span[] {
		const file = normalizePath(path);
		const spansByKey = new Map<string, Span>();
		for (const symbol of symbolsAt(this, file, text, offset)) {
			const span = spanOf(symbol);
			spansByKey.set(`${span.file}\0${span.offset}`, span);
		}

		return [...spansByKey.values()];
	}

	/**
	 * Uses of the symbol at an offset, without its declaration, together with the
	 * places that could not be decided. Nothing is answered when the offset
	 * names declarations of different names.
	 *
	 * Apex is searched only in files that mention the name; `text` stands in
	 * for the file asked about, which may be unsaved. The search lets the
	 * event loop turn between files and stops, answering `cancelled`, once
	 * `signal` is aborted, without waiting for reads in flight.
	 */
	references(
		path: string,
		text: string,
		offset: number,
		readText: ReadText,
		signal?: AbortSignal,
	): Promise<ReferenceReport> {
		return referencesAt(
			this,
			normalizePath(path),
			text,
			offset,
			readText,
			signal,
		);
	}

	/**
	 * The declarations a call of the Apex member at a place may reach
	 * instead, and whether the files decide them all; undefined without an
	 * Apex engine.
	 */
	apexRelations(path: string, offset: number): ApexRelations | undefined {
		return this.apex?.relations([{ file: normalizePath(path), offset }]);
	}

	/**
	 * The calls of the Apex method or constructor a key names, grouped by
	 * caller, in every file that mentions its name, read with `readText`.
	 * Undefined without an Apex engine or when no declaration has the key.
	 * The search lets the event loop turn between files and stops, answering
	 * `cancelled`, once `signal` is aborted, without waiting for reads in
	 * flight.
	 */
	incomingCalls(
		key: ApexSymbolKey,
		readText: ReadText,
		signal?: AbortSignal,
	): Promise<IncomingCallsReport | undefined> {
		return this.apex
			? incomingCallsOf(this.apex, key, readText, signal)
			: Promise.resolve(undefined);
	}

	/** Imports and template tags of the component whose main script this is. */
	componentUses(path: string): Reference[] {
		return componentUses(this, normalizePath(path));
	}

	/**
	 * Markdown for a component tag, an attribute setting an `@api` member,
	 * or a template loop binding. Undefined where the files do not decide.
	 */
	templateHover(
		path: string,
		text: string,
		offset: number,
		readText: ReadText,
	): Promise<string | undefined> {
		return templateHoverAt(this, normalizePath(path), text, offset, readText);
	}

	/**
	 * Markdown for a label or a name in inline SOQL in Apex: a label's text,
	 * a field's type, what a child relationship holds. Undefined for anything
	 * else, which Apex's own tools describe.
	 */
	apexHover(path: string, text: string, offset: number): string | undefined {
		return apexHoverAt(this, normalizePath(path), text, offset);
	}

	/**
	 * Completion in an Apex file where Tatzeroko answers it: SOQL objects,
	 * fields and relationship paths, fields of `new SObject(`, members, names
	 * and types. Undefined elsewhere. Items are sorted by label.
	 */
	apexCompletion(
		path: string,
		text: string,
		offset: number,
	): ApexCompletion | undefined {
		const file = normalizePath(path);
		const completion = isApexFile(file)
			? this.apex?.completionAt(file, text, offset)
			: undefined;
		return (
			completion && {
				...completion,
				items: [...completion.items].sort((left, right) =>
					left.label.localeCompare(right.label),
				),
			}
		);
	}

	/**
	 * Signature help in an Apex file: the overloads of the call around an
	 * offset. Undefined outside calls and for callees that do not resolve to
	 * workspace declarations, such as platform methods.
	 */
	signatureHelp(
		path: string,
		text: string,
		offset: number,
	): SignatureHelp | undefined {
		const file = normalizePath(path);
		return isApexFile(file)
			? this.apex?.signatureHelpAt(file, text, offset)
			: undefined;
	}

	/**
	 * The declarations of an Apex file, nested, as its syntax gives them: no
	 * name is resolved. The store's parse answers when it holds `text` for
	 * the file; any other text is parsed for the question. Undefined for
	 * other files and without an engine.
	 */
	apexDocumentSymbols(
		path: string,
		text: string,
	): ApexDocumentSymbols | undefined {
		const file = normalizePath(path);
		return isApexFile(file)
			? this.apex?.documentSymbols(file, text)
			: undefined;
	}

	/**
	 * The Apex declarations of every project whose simple name matches
	 * `query`, at most `limit`, best first, read from the index alone.
	 * Undefined without an engine.
	 */
	apexWorkspaceSymbols(
		query: string,
		limit: number,
	): ApexWorkspaceSymbols | undefined {
		return this.apex?.workspaceSymbols(query, limit);
	}

	/**
	 * The workspace symbol a key from `apexWorkspaceSymbols` names now, at its
	 * current offset; undefined when none has it, or without an engine.
	 */
	apexWorkspaceSymbol(key: ApexSymbolKey): ApexWorkspaceSymbol | undefined {
		return this.apex?.workspaceSymbol(key);
	}

	/**
	 * Whether `text` is the text the engine last indexed for an Apex file, so
	 * that its offsets may be converted in it. False without an engine.
	 */
	apexHoldsText(path: string, text: string): boolean {
		return this.apex?.holdsText(normalizePath(path), text) ?? false;
	}

	/**
	 * The Apex declarations the name at an offset stands for, as items to ask
	 * about again by key. Undefined for other files and without an engine.
	 */
	apexItemsAt(
		path: string,
		text: string,
		offset: number,
	): ApexItemsAt | undefined {
		const file = normalizePath(path);
		return isApexFile(file)
			? this.apex?.itemsAt(file, text, offset)
			: undefined;
	}

	/**
	 * The types the type a key names directly extends or implements;
	 * undefined when the key names no type now, or without an engine.
	 */
	apexSupertypes(key: ApexSymbolKey): ApexSupertypes | undefined {
		return this.apex?.supertypes(key);
	}

	/**
	 * The types that directly extend or implement the type a key names;
	 * undefined when the key names no type now, or without an engine.
	 */
	apexSubtypes(key: ApexSymbolKey): ApexSubtypes | undefined {
		return this.apex?.subtypes(key);
	}

	/**
	 * For the type the name at an offset stands for, the classes that extend
	 * or implement it at any depth; for a method or property, the
	 * declarations with a body that a call to it runs, `confirmed` or
	 * `possible`. Undefined unless the name stands for exactly one type,
	 * method or property, for other files and without an engine.
	 */
	apexImplementationsAt(
		path: string,
		text: string,
		offset: number,
	): ApexImplementations | undefined {
		const file = normalizePath(path);
		return isApexFile(file)
			? this.apex?.implementationsAt(file, text, offset)
			: undefined;
	}

	/**
	 * What the code of the declaration a key names calls, read from `text`,
	 * the text of the key's file. Undefined when the key names no
	 * declaration now, when `text` is not the text indexed for the file, and
	 * without an engine.
	 */
	apexCallsFrom(key: ApexSymbolKey, text: string): ApexCallsFrom | undefined {
		return this.apex?.callsFrom(key, text);
	}
}
