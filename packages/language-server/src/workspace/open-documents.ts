import { isApexFile } from "@tatzeroko/core";
import type { ApexDocuments } from "@tatzeroko/native";
import { stopApex, updateFiles } from "./indexing";
import type { DocumentVersion, WorkspaceContext } from "./types";

/**
 * Indexes an open document's text. An Apex document goes through the engine's
 * store: the store applies the editor's changes, re-parsing one block when it
 * can, and says whether generated declarations changed, so that an edit inside
 * a body does not republish them. Returns true when generated declarations may
 * have changed.
 */
export const updateOpenDocument = (
	context: WorkspaceContext,
	file: string,
	text: string,
	version: DocumentVersion | undefined,
): boolean => {
	const {
		options: { apex },
		state: { workspace, engine },
	} = context;
	if (!isApexFile(file)) {
		return workspace.update(file, text);
	}
	if (!apex || "failure" in apex || !engine || !version) {
		updateFiles(context, workspace, [[file, text]]);
		return true;
	}

	try {
		const mayChangeDeclarations = applyToStore(
			context,
			apex.documents,
			file,
			text,
			version,
		);
		// Questions name the file as the workspace indexes it.
		workspace.update(file, text, (indexed) => {
			engine.updateFileFromDocument(file, apex.documents, {
				file: indexed,
				text,
			});
		});
		return mayChangeDeclarations;
	} catch (error) {
		stopApex(context, workspace, error);
		return true;
	}
};

/**
 * Forgets a document the store may hold: closed in the editor, or changed
 * where the service does not follow it. A change it missed would leave its
 * text behind the editor's, so it is opened again with the whole text.
 */
export const forgetOpenDocument = (
	{ options: { apex }, state }: WorkspaceContext,
	file: string,
): void => {
	if (!state.isDisposed && apex && "documents" in apex) {
		apex.documents.close(file);
	}
};

/**
 * Applies a version to the store: its changes when the store holds the
 * version before them, or else the whole text. True when generated
 * declarations may have changed.
 */
const applyToStore = (
	{ options }: WorkspaceContext,
	documents: ApexDocuments,
	file: string,
	text: string,
	{ version, changes }: DocumentVersion,
): boolean => {
	if (changes && documents.version(file) !== undefined) {
		try {
			return documents.change(file, version, changes).declarations;
		} catch (error) {
			// A refused change closes the document in the store.
			options.log?.(
				`[tatzeroko] reopening ${file} in the Apex document store: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	documents.open(file, version, text);
	return true;
};
