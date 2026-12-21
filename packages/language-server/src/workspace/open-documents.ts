import { isApexFile, normalizePath, type SoqlAnswer } from "@tatzeroko/core";
import type {
	ApexDocuments,
	PositionSyntax,
	SyntaxDelta,
} from "@tatzeroko/native";
import { recordBackendFailure, rescan } from "./indexing";
import { updateRustFile } from "./rust-semantic";
import { enqueue } from "./schedule";
import type { DocumentVersion, WorkspaceContext } from "./types";

const rustMayChangeDeclarations = (
	report: NonNullable<ReturnType<typeof updateRustFile>>,
): boolean =>
	report.report.kind === "Removed" || report.report.changedTypes > 0;

/**
 * Indexes an open document's text. An Apex document goes through the facts
 * backend's store when it has one: the store applies the editor's changes,
 * re-parsing one block when it can, and says whether generated declarations
 * changed, so that an edit inside a body does not republish them. Otherwise,
 * or once the backend has failed, TypeScript indexes the text. Returns true
 * when generated declarations may have changed.
 */
export const updateOpenDocument = (
	context: WorkspaceContext,
	file: string,
	text: string,
	version: DocumentVersion | undefined,
): boolean => {
	const { options, state } = context;
	const documents = options.apexFacts?.documents;
	if (
		!documents ||
		!version ||
		!isApexFile(file) ||
		state.isDisposed ||
		state.apexFactsFailure !== undefined
	) {
		const hadRustWorkspace = Boolean(state.rustSemantic?.workspace);
		const rustUpdate = updateRustFile(state, file, text);
		if (rustUpdate && "facts" in rustUpdate && rustUpdate.facts) {
			state.workspace.updateNonApex(file, text);
			return rustMayChangeDeclarations(rustUpdate);
		}
		if (rustUpdate) {
			return rustMayChangeDeclarations(rustUpdate);
		}
		if (state.rustSemantic) {
			return false;
		}
		if (hadRustWorkspace) {
			void enqueue(context, () => rescan(context));
		}
		return state.workspace.update(file, text, true);
	}

	try {
		const storeStarted = performance.now();
		const storeChange = applyToStore(context, documents, file, text, version);
		if (state.rustSemantic) {
			state.rustSemantic.documentStoreMilliseconds +=
				performance.now() - storeStarted;
		}
		if (state.rustSemantic?.workspace) {
			const rustUpdate = updateRustFile(
				state,
				file,
				text,
				storeChange.syntaxDelta,
			);
			if (rustUpdate) {
				return (
					storeChange.declarations || rustMayChangeDeclarations(rustUpdate)
				);
			}
			state.workspace.updateOpen(file, text, () => {
				const facts = documents.facts(file);
				if (!facts) {
					throw new Error(`the Apex document store does not hold ${file}`);
				}
				return facts;
			});
			void enqueue(context, () => rescan(context));
			return storeChange.declarations;
		}
		state.workspace.updateOpen(file, text, () => {
			const facts = documents.facts(file);
			if (!facts) {
				throw new Error(`the Apex document store does not hold ${file}`);
			}
			return facts;
		});
		updateRustFile(state, file, text);
		return storeChange.declarations;
	} catch (error) {
		recordBackendFailure(context, error);
		if (state.rustSemantic) {
			return false;
		}
		updateRustFile(state, file, text);
		return state.workspace.update(file, text, true);
	}
};

/**
 * Forgets a document the store may hold: closed in the editor, or changed
 * where the service does not follow it. A change it missed would leave its
 * text behind the editor's, so it is opened again with the whole text.
 */
export const forgetOpenDocument = (
	{ options, state }: WorkspaceContext,
	file: string,
): void => {
	if (!state.isDisposed) {
		options.apexFacts?.documents?.close(file);
	}
};

/**
 * Applies a version to the store: its changes when the store holds the
 * version before them, or else the whole text. True when generated
 * declarations may have changed.
 */
type AppliedStoreChange = {
	readonly declarations: boolean;
	readonly syntaxDelta?: SyntaxDelta;
};

const applyToStore = (
	{ options }: WorkspaceContext,
	documents: ApexDocuments,
	file: string,
	text: string,
	{ version, changes }: DocumentVersion,
): AppliedStoreChange => {
	if (changes && documents.version(file) !== undefined) {
		try {
			const change = documents.change(file, version, changes);
			return {
				declarations: change.declarations,
				syntaxDelta: change.syntaxDelta,
			};
		} catch (error) {
			// A refused change closes the document in the store.
			options.log?.(
				`[tatzeroko] reopening ${file} in the Apex document store: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	documents.open(file, version, text);
	return { declarations: true };
};

/**
 * The syntax at an offset of an open Apex document, from the store's tree,
 * when the store holds exactly the editor's `version` of it. Otherwise
 * undefined, and core reads the text itself: before the store has caught up
 * with an edit, once the backend has failed, and when the store cannot
 * answer.
 *
 * The store keys documents by `normalizePath` (as `documentChanged` writes
 * them), while a request's path is the editor's URI as `fileURLToPath` gives
 * it — backslashes and either drive-letter case on Windows — so the lookup
 * normalizes it here.
 */
export const storedPositionSyntax = (
	{ options, state }: WorkspaceContext,
	file: string,
	version: number | undefined,
	offset: number,
): PositionSyntax | undefined => {
	const documents = options.apexFacts?.documents;
	if (
		!documents ||
		version === undefined ||
		state.isDisposed ||
		state.apexFactsFailure !== undefined
	) {
		return undefined;
	}
	try {
		return documents.positionSyntax(normalizePath(file), version, offset);
	} catch (error) {
		options.log?.(
			`[tatzeroko] reading ${file}'s syntax from the Apex document store: ${error instanceof Error ? error.message : String(error)}`,
		);
		return undefined;
	}
};

/**
 * The place at an offset of an open Apex document in inline SOQL, from the
 * store's tree, when the store holds exactly the editor's `version` of it:
 * `{ place }` with `place` undefined where no query holds the offset. When
 * the store cannot answer — no store, no version, another revision, a failed
 * backend — undefined, and core reads the text itself, as for
 * `storedPositionSyntax`, which its lookup rules also follow.
 */
export const storedSoqlPlace = (
	{ options, state }: WorkspaceContext,
	file: string,
	version: number | undefined,
	offset: number,
): SoqlAnswer | undefined => {
	const documents = options.apexFacts?.documents;
	if (
		!documents ||
		version === undefined ||
		state.isDisposed ||
		state.apexFactsFailure !== undefined
	) {
		return undefined;
	}
	try {
		const path = normalizePath(file);
		// The store answers for its own revision; another one's text is read
		// by core instead, as `soqlPlace` cannot tell a revision apart from
		// an offset no query holds.
		if (documents.version(path) !== version) {
			return undefined;
		}
		return { place: documents.soqlPlace(path, version, offset) };
	} catch (error) {
		options.log?.(
			`[tatzeroko] reading ${file}'s SOQL place from the Apex document store: ${error instanceof Error ? error.message : String(error)}`,
		);
		return undefined;
	}
};
