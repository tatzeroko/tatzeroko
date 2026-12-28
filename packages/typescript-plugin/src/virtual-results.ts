/**
 * Keeps virtual files out of what the language service answers. Edits are
 * guarded in every editor. The rest is for editors that can only open a file
 * from disk: such an editor opens an empty buffer at a virtual path, and saving
 * it would write into the workspace.
 */
import type * as ts from "typescript/lib/tsserverlibrary";
import { isVirtual, namesVirtualFile, VIRTUAL_FOLDER } from "./virtual-files";

const isOnDisk = ({ fileName }: { readonly fileName: string }): boolean =>
	!isVirtual(fileName);

/**
 * Whether edits change only files on disk, and write no path into one that
 * leads to a virtual file, as an import or an inferred type of one would.
 */
const writesOnlyDisk = (edits: readonly ts.FileTextChanges[]): boolean =>
	edits.every(
		(edit) =>
			isOnDisk(edit) &&
			edit.textChanges.every(({ newText }) => !namesVirtualFile(newText)),
	);

/**
 * Whatever would edit a virtual file, or write its path, is not offered at all:
 * an edit of the rest alone would leave the script out of step.
 */
export const decorateVirtualEdits = (service: ts.LanguageService): void => {
	decorateEdits(service);
	decorateRefactors(service);
	decorateFileRenames(service);
};

/**
 * Renaming a folder above a project moves its virtual folder too, so TypeScript
 * updates the imports of generated modules to paths into it. Those changes are
 * left out; the module names they replace stay correct. The other updates, such
 * as a configuration's paths, remain.
 */
const decorateFileRenames = (service: ts.LanguageService): void => {
	const getEditsForFileRename = service.getEditsForFileRename.bind(service);
	service.getEditsForFileRename = (...args) =>
		getEditsForFileRename(...args)
			.filter(isOnDisk)
			.map((edit) => ({
				...edit,
				// Only the text between the quotes is replaced.
				textChanges: edit.textChanges.filter(
					({ newText }) => !newText.includes(VIRTUAL_FOLDER.slice(1)),
				),
			}))
			.filter((edit) => edit.textChanges.length > 0);
};

/**
 * Locations in virtual files are left out of answers.
 *
 * Definitions need the declaration's source map: see `virtual-definitions`.
 */
export const decorateVirtualResults = (service: ts.LanguageService): void => {
	decorateLocations(service);
	decorateNavigation(service);
	decorateRelatedInformation(service);
	decorateInlayHints(service);
	decorateDocumentationLinks(service);
	decorateCallHierarchy(service);
};

const decorateLocations = (service: ts.LanguageService): void => {
	const getReferencesAtPosition = service.getReferencesAtPosition.bind(service);
	service.getReferencesAtPosition = (...args) =>
		getReferencesAtPosition(...args)?.filter(isOnDisk);

	const findReferences = service.findReferences.bind(service);
	service.findReferences = (...args) =>
		findReferences(...args)?.map((symbol) => ({
			...symbol,
			references: symbol.references.filter(isOnDisk),
		}));

	const getImplementationAtPosition =
		service.getImplementationAtPosition.bind(service);
	service.getImplementationAtPosition = (...args) =>
		getImplementationAtPosition(...args)?.filter(isOnDisk);
};

/** Workspace symbols and the uses of a file. */
const decorateNavigation = (service: ts.LanguageService): void => {
	const getNavigateToItems = service.getNavigateToItems.bind(service);
	service.getNavigateToItems = (...args) =>
		getNavigateToItems(...args).filter(isOnDisk);

	const getFileReferences = service.getFileReferences.bind(service);
	service.getFileReferences = (...args) =>
		getFileReferences(...args).filter(isOnDisk);
};

const decorateEdits = (service: ts.LanguageService): void => {
	const findRenameLocations = service.findRenameLocations.bind(service);
	// Its overloads take the preferences as a flag or an object.
	const renamed = findRenameLocations as (
		...args: unknown[]
	) => readonly ts.RenameLocation[] | undefined;
	service.findRenameLocations = ((...args: unknown[]) => {
		const locations = renamed(...args);
		return locations?.every(isOnDisk) ? locations : undefined;
	}) as ts.LanguageService["findRenameLocations"];

	const getRenameInfo = service.getRenameInfo.bind(service) as (
		...args: unknown[]
	) => ts.RenameInfo;
	service.getRenameInfo = ((...args: unknown[]) => {
		const info = getRenameInfo(...args);
		// The preferences decide whether a destructured name renames its
		// declaration or only the script's own.
		const [fileName, position, preferences] = args as [string, number, unknown];
		if (
			!info.canRename ||
			renamed(fileName, position, false, false, preferences)?.every(
				isOnDisk,
			) !== false
		) {
			return info;
		}
		return {
			canRename: false,
			localizedErrorMessage: "Rename this in Apex or its metadata.",
		};
	}) as ts.LanguageService["getRenameInfo"];

	const getCodeFixesAtPosition = service.getCodeFixesAtPosition.bind(service);
	service.getCodeFixesAtPosition = (...args) =>
		getCodeFixesAtPosition(...args).filter(({ changes }) =>
			writesOnlyDisk(changes),
		);

	const getCombinedCodeFix = service.getCombinedCodeFix.bind(service);
	service.getCombinedCodeFix = (...args) => {
		const fix = getCombinedCodeFix(...args);
		return writesOnlyDisk(fix.changes) ? fix : { changes: [] };
	};
};

/** Refactorings, and the edits a paste adds, such as imports. */
const decorateRefactors = (service: ts.LanguageService): void => {
	const getEditsForRefactor = service.getEditsForRefactor.bind(service);
	service.getEditsForRefactor = (...args) => {
		const result = getEditsForRefactor(...args);
		return !result || writesOnlyDisk(result.edits) ? result : undefined;
	};

	// TypeScript before 5.7, which a workspace may bring, has no paste edits.
	if (!service.getPasteEdits) {
		return;
	}
	const getPasteEdits = service.getPasteEdits.bind(service);
	service.getPasteEdits = (...args) => {
		const result = getPasteEdits(...args);
		return writesOnlyDisk(result.edits) ? result : { ...result, edits: [] };
	};
};

/** A diagnostic's "declared here" notes, which would open the declaration. */
const decorateRelatedInformation = (service: ts.LanguageService): void => {
	const withoutVirtualNotes = <T extends ts.Diagnostic>(diagnostic: T): T =>
		diagnostic.relatedInformation
			? {
					...diagnostic,
					relatedInformation: diagnostic.relatedInformation.filter(
						({ file }) => !file || !isVirtual(file.fileName),
					),
				}
			: diagnostic;

	const getSemanticDiagnostics = service.getSemanticDiagnostics.bind(service);
	service.getSemanticDiagnostics = (...args) =>
		getSemanticDiagnostics(...args).map(withoutVirtualNotes);

	const getSuggestionDiagnostics =
		service.getSuggestionDiagnostics.bind(service);
	service.getSuggestionDiagnostics = (...args) =>
		getSuggestionDiagnostics(...args).map(withoutVirtualNotes);

	// Large files are checked a region at a time, from TypeScript 5.6, by a
	// method tsserver has and its public types leave out.
	const regions = service as RegionDiagnostics;
	const getRegionSemanticDiagnostics =
		regions.getRegionSemanticDiagnostics?.bind(service);
	if (!getRegionSemanticDiagnostics) {
		return;
	}
	regions.getRegionSemanticDiagnostics = (...args) => {
		const result = getRegionSemanticDiagnostics(...args);
		return (
			result && {
				...result,
				diagnostics: result.diagnostics.map(withoutVirtualNotes),
			}
		);
	};
};

type RegionDiagnostics = {
	getRegionSemanticDiagnostics?: (
		...args: unknown[]
	) => { readonly diagnostics: readonly ts.Diagnostic[] } | undefined;
};

/** `{@link}` in documentation links to what it names, virtual or not. */
const decorateDocumentationLinks = (service: ts.LanguageService): void => {
	const getQuickInfoAtPosition = service.getQuickInfoAtPosition.bind(service);
	service.getQuickInfoAtPosition = (...args) =>
		withoutVirtualLinks(getQuickInfoAtPosition(...args));

	const getCompletionEntryDetails =
		service.getCompletionEntryDetails.bind(service);
	service.getCompletionEntryDetails = (...args) =>
		withoutVirtualLinks(getCompletionEntryDetails(...args));

	const getSignatureHelpItems = service.getSignatureHelpItems.bind(service);
	service.getSignatureHelpItems = (...args) =>
		withoutVirtualLinks(getSignatureHelpItems(...args));
};

/**
 * A link to a virtual file, wherever it is in an answer, loses its target. The
 * part cannot stay a `linkName`, which tsserver requires a target of. As
 * `linkText` it is shown, unless the link brings a text of its own.
 */
const withoutVirtualLinks = <T>(answer: T): T => {
	if (Array.isArray(answer)) {
		return answer.map(withoutVirtualLinks) as T;
	}
	if (typeof answer !== "object" || answer === null) {
		return answer;
	}

	const { target, text } = answer as Partial<ts.JSDocLinkDisplayPart>;
	if (target && isVirtual(target.fileName)) {
		return { text, kind: "linkText" } as T;
	}
	return Object.fromEntries(
		Object.entries(answer).map(([key, value]) => [
			key,
			withoutVirtualLinks(value),
		]),
	) as T;
};

/** A hint's type names link to their declarations; virtual ones lose the link. */
const decorateInlayHints = (service: ts.LanguageService): void => {
	const provideInlayHints = service.provideInlayHints.bind(service);
	service.provideInlayHints = (...args) =>
		provideInlayHints(...args).map((hint) =>
			hint.displayParts
				? {
						...hint,
						displayParts: hint.displayParts.map((part) =>
							part.file && isVirtual(part.file) ? { text: part.text } : part,
						),
					}
				: hint,
		);
};

const decorateCallHierarchy = (service: ts.LanguageService): void => {
	const isItemOnDisk = ({ file }: ts.CallHierarchyItem): boolean =>
		!isVirtual(file);

	const prepareCallHierarchy = service.prepareCallHierarchy.bind(service);
	service.prepareCallHierarchy = (...args) => {
		const result = prepareCallHierarchy(...args);
		const items = [result ?? []].flat().filter(isItemOnDisk);
		return items.length > 0 ? items : undefined;
	};

	const provideIncomingCalls =
		service.provideCallHierarchyIncomingCalls.bind(service);
	service.provideCallHierarchyIncomingCalls = (...args) =>
		provideIncomingCalls(...args).filter(({ from }) => isItemOnDisk(from));

	const provideOutgoingCalls =
		service.provideCallHierarchyOutgoingCalls.bind(service);
	service.provideCallHierarchyOutgoingCalls = (...args) =>
		provideOutgoingCalls(...args).filter(({ to }) => isItemOnDisk(to));
};
