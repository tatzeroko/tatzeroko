import type { ApexFactsExtractor } from "../apex/encoded-facts";
import type { ApexFactsInput } from "../apex/facts";
import { ApexIndex } from "../index/apex-index";
import type { FileResolver } from "../index/infer";
import type { SoqlAnswer } from "../index/soql";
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
import type { PositionSyntax } from "../syntax/positions";
import { WorkspaceModel } from "../workspace/model";
import { normalizePath } from "../workspace/paths";
import { isApexFile, isComponentMetaFile, isLwcFile } from "../workspace/scan";
import { type ApexCompletion, apexCompletionAt } from "./apex-completion";
import { apexHoverAt, templateHoverAt } from "./hovers";
import { componentUses, referencesAt } from "./references";
import { createResolver, importAt, symbolsAt } from "./resolution";
import { type SignatureHelp, signatureHelpAt } from "./signatures";
import { spanOf } from "./symbols";
import type {
	ReadText,
	Reference,
	ReferenceReport,
	Span,
	WorkspaceIndexes,
} from "./types";

export type { ApexCompletion, ApexCompletionItem } from "./apex-completion";
export type { Signature, SignatureHelp } from "./signatures";
export type { Reference, ReferenceReport, Relation, Span } from "./types";

/**
 * Everything known about a workspace, and questions across its languages.
 *
 * The workspace owns the model and one index per kind of source, and it
 * decides which index takes a file. Questions are answered by the modules
 * beside it, which read the indexes and keep no state between questions.
 * Questions, `update` and `remove` accept paths in any form; `resolver`
 * passes its path on unchanged.
 */
export class SemanticWorkspace implements WorkspaceIndexes {
	/** Only `setModel` replaces it, so that the indexes always share it. */
	private currentModel = new WorkspaceModel([]);
	readonly apex = new ApexIndex(this.currentModel);
	readonly lwc = new LwcIndex(this.currentModel);
	readonly sobjects = new SObjectIndex(this.currentModel);
	readonly links = new LinkIndex();
	readonly named = new NamedIndex(this.currentModel);

	/** The projects and package directories files are read against. */
	get model(): WorkspaceModel {
		return this.currentModel;
	}

	/** Replaces the model; every index that reads it follows. */
	setModel(model: WorkspaceModel) {
		this.currentModel = model;
		this.named.setModel(model);
		this.apex.setModel(model);
		this.lwc.setModel(model);
		this.sobjects.setModel(model);
	}

	/**
	 * Gives a file's text to the indexes that read it. Links are recorded for
	 * any metadata file; then the first index that claims the file takes it.
	 * Returns true when generated declarations may have changed.
	 *
	 * `isOpen` says the text is an editor's open document: an Apex file's
	 * tokens are then kept for questions about the same text.
	 */
	update(path: string, text: string, isOpen = false): boolean {
		const file = normalizePath(path);
		const claimed = this.updateBesideApex(file, text);
		if (claimed !== "apex") {
			return claimed;
		}

		this.apex.update(file, text, isOpen);
		// Offsets move with any edit, and declaration maps follow them.
		return true;
	}

	/**
	 * Updates only indexes other than Apex. Rust-owned Apex files are ignored
	 * so the host can keep metadata and component indexes alive without
	 * rebuilding a second Apex semantic index.
	 */
	updateNonApex(path: string, text: string): boolean {
		const claimed = this.updateBesideApex(normalizePath(path), text);
		return claimed === "apex" ? false : claimed;
	}

	/** Batch form of {@link updateNonApex}. */
	updateAllNonApex(
		files: ReadonlyArray<readonly [path: string, text: string]>,
	): boolean {
		let changed = false;
		for (const [path, text] of files) {
			changed = this.updateNonApex(path, text) || changed;
		}
		return changed;
	}

	/**
	 * Gives an open document's text to the indexes, as `update(path, text,
	 * true)` would, except that an Apex file's facts are extracted by
	 * `extractApex`. Returns true when generated declarations may have
	 * changed.
	 *
	 * @throws What `extractApex` throws, before the Apex index changes.
	 */
	updateOpen(
		path: string,
		text: string,
		extractApex: ApexFactsExtractor,
	): boolean {
		const file = normalizePath(path);
		const claimed = this.updateBesideApex(file, text);
		if (claimed !== "apex") {
			return claimed;
		}

		this.apex.updateOpen(file, text, extractApex);
		return true;
	}

	/**
	 * Gives the texts of files that are not open to the indexes, as `update`
	 * would one after another, except that Apex files' facts are extracted
	 * together by `extractApex`. Returns true when generated declarations may
	 * have changed.
	 *
	 * @throws What `extractApex` throws; files other than Apex ones may have
	 * been updated by then.
	 */
	updateAll(
		files: ReadonlyArray<readonly [path: string, text: string]>,
		extractApex: ApexFactsExtractor,
	): boolean {
		let changed = false;
		const apexFiles: [string, string][] = [];
		for (const [path, text] of files) {
			const file = normalizePath(path);
			const claimed = this.updateBesideApex(file, text);
			if (claimed === "apex") {
				apexFiles.push([file, text]);
			} else {
				changed = claimed || changed;
			}
		}

		if (apexFiles.length === 0) {
			return changed;
		}
		// Only the Apex index's own symbol pool sees these files, so taking
		// them after the others keeps its ids.
		this.apex.updateAll(apexFiles, extractApex);
		return true;
	}

	/**
	 * Updates files whose Apex facts were extracted by another parser.
	 * Non-Apex indexes still receive their source text normally.
	 */
	updateAllFacts(
		files: ReadonlyArray<readonly [path: string, text: string]>,
		facts: ReadonlyArray<ApexFactsInput>,
	): boolean {
		let changed = false;
		const apexFiles: [string, string][] = [];
		const apexFacts: ApexFactsInput[] = [];
		let factIndex = 0;
		for (const [path, text] of files) {
			const file = normalizePath(path);
			const claimed = this.updateBesideApex(file, text);
			if (claimed === "apex") {
				apexFiles.push([file, text]);
				const fact = facts[factIndex++];
				if (fact === undefined) {
					throw new Error("Apex fact count does not match source files");
				}
				apexFacts.push(fact);
			} else {
				changed = claimed || changed;
			}
		}

		if (factIndex !== facts.length) {
			throw new Error("Apex fact count does not match Apex source files");
		}
		if (apexFiles.length === 0) {
			return changed;
		}
		this.apex.updateAllFacts(apexFiles, apexFacts);
		return true;
	}

	/**
	 * Everything `update` does before the Apex index: returns "apex" when the
	 * file is the Apex index's to take, otherwise whether generated
	 * declarations may have changed.
	 */
	private updateBesideApex(file: string, text: string): boolean | "apex" {
		if (metadataKind(file) !== undefined) {
			this.links.update(file, text);
		}

		// Generated declarations include a module per definition.
		if (this.named.update(file, text)) {
			return true;
		}

		if (isDescribeFile(file)) {
			this.sobjects.update(file, text);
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
		this.apex.remove(path);
		this.sobjects.remove(path);
		this.lwc.remove(path);
		this.links.remove(path);
		this.named.remove(path);
	}

	/** Files the indexes hold; a file held by several is listed by each. */
	*paths(): Generator<string> {
		yield* this.apex.paths();
		yield* this.lwc.paths();
		yield* this.sobjects.paths();
		yield* this.links.paths();
		yield* this.named.paths();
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
	 *
	 * `soql` is the offset's place in inline SOQL when the caller has it for
	 * exactly this text, from the Rust document store; without it, core reads
	 * it.
	 */
	definitions(
		path: string,
		text: string,
		offset: number,
		soql?: SoqlAnswer,
	): Span[] {
		const file = normalizePath(path);
		const spansByKey = new Map<string, Span>();
		for (const symbol of symbolsAt(this, file, text, offset, undefined, soql)) {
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
	 * for the file asked about, which may be unsaved.
	 */
	references(
		path: string,
		text: string,
		offset: number,
		readText: ReadText,
		soql?: SoqlAnswer,
	): Promise<ReferenceReport> {
		return referencesAt(
			this,
			normalizePath(path),
			text,
			offset,
			readText,
			soql,
		);
	}

	/** Imports and template tags of the component whose main script this is. */
	componentUses(path: string): Reference[] {
		return componentUses(this, normalizePath(path));
	}

	/**
	 * Markdown about a component's tag or an attribute that sets one of its
	 * `@api` members, in a template. Undefined for built-in elements and
	 * anything not certain.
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
	 *
	 * `soql` is as for `definitions`.
	 */
	apexHover(
		path: string,
		text: string,
		offset: number,
		soql?: SoqlAnswer,
	): string | undefined {
		return apexHoverAt(this, normalizePath(path), text, offset, soql);
	}

	/**
	 * Completion in an Apex file where Tatzeroko answers it: SOQL objects,
	 * fields and relationship paths, fields of `new SObject(`, and variables
	 * in a bind. Undefined elsewhere.
	 *
	 * `syntax` is the position's syntax when the caller has it for exactly
	 * this text, from the Rust document store; without it, core reads it.
	 */
	apexCompletion(
		path: string,
		text: string,
		offset: number,
		syntax?: PositionSyntax,
	): ApexCompletion | undefined {
		const file = normalizePath(path);
		if (!isApexFile(file)) {
			return undefined;
		}
		return apexCompletionAt(
			this,
			file,
			createResolver(this, file, text),
			offset,
			syntax,
		);
	}

	/**
	 * Signature help in an Apex file: the overloads of the call around an
	 * offset. Undefined outside calls and for callees that do not resolve to
	 * workspace declarations, such as platform methods.
	 *
	 * `syntax` is as for `apexCompletion`.
	 */
	signatureHelp(
		path: string,
		text: string,
		offset: number,
		syntax?: PositionSyntax,
	): SignatureHelp | undefined {
		const file = normalizePath(path);
		if (!isApexFile(file)) {
			return undefined;
		}
		return signatureHelpAt(createResolver(this, file, text), offset, syntax);
	}

	/**
	 * Resolves names in one Apex file's text, with SObject fields and types
	 * answered from the workspace's objects. The path is not normalised.
	 */
	resolver(file: string, text: string): FileResolver {
		return createResolver(this, file, text);
	}
}
