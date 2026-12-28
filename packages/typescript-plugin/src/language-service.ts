import type * as ts from "typescript/lib/tsserverlibrary";
import {
	isVirtual,
	isVirtualMethod,
	VIRTUAL_FOLDER,
	type VirtualFiles,
} from "./virtual-files";

/** Matches every virtual file, wherever its project is. */
const VIRTUAL_FILE_PATTERN = "**/.tatzeroko-virtual/**";

/** Jest's functions whose first argument is a module name. */
const JEST_MODULE_FUNCTIONS = new Set([
	"jest.mock",
	"jest.unmock",
	"jest.doMock",
	"jest.dontMock",
	"jest.setMock",
	"jest.requireActual",
	"jest.requireMock",
	"jest.createMockFromModule",
	"jest.genMockFromModule",
]);

/**
 * Adjusts a project's language service to virtual declarations: definitions,
 * what is shown of an import, auto-imports, imports a refactor writes and
 * module-name completion.
 */
export const decorateLanguageService = (
	typescript: typeof ts,
	service: ts.LanguageService,
	virtualFiles: VirtualFiles,
): void => {
	decorateDefinitions(service, virtualFiles);
	decorateShownAlias(typescript, service);
	decorateAutoImportExclusion(service);
	decorateRefactorImports(service, virtualFiles);
	decorateModuleCompletion(typescript, service, virtualFiles);
};

/**
 * One Apex method is one declaration, but TypeScript answers with its constant
 * and its call signature. Both lead to the same place, so the first is enough.
 * A named module's stub leads on to its declaration, and so to the metadata.
 */
const decorateDefinitions = (
	service: ts.LanguageService,
	virtualFiles: VirtualFiles,
): void => {
	const getDefinitionAtPosition = service.getDefinitionAtPosition.bind(service);
	service.getDefinitionAtPosition = (...args) =>
		mergeDefinitions(virtualFiles, getDefinitionAtPosition(...args));

	// The type of a named module is its stub too.
	const getTypeDefinitionAtPosition =
		service.getTypeDefinitionAtPosition.bind(service);
	service.getTypeDefinitionAtPosition = (...args) =>
		mergeDefinitions(virtualFiles, getTypeDefinitionAtPosition(...args));

	const getDefinitionAndBoundSpan =
		service.getDefinitionAndBoundSpan.bind(service);
	service.getDefinitionAndBoundSpan = (...args) => {
		const result = getDefinitionAndBoundSpan(...args);
		if (!result) {
			return result;
		}

		return {
			...result,
			definitions: mergeDefinitions(virtualFiles, result.definitions),
		};
	};
};

/**
 * Redirects named modules' stubs to their declarations, then keeps the first
 * definition in each Apex method's file.
 */
const mergeDefinitions = <T extends { readonly fileName: string }>(
	virtualFiles: VirtualFiles,
	definitions: readonly T[] | undefined,
): T[] | undefined => {
	if (!definitions) {
		return undefined;
	}

	const seenMethodFiles = new Set<string>();
	const merged: T[] = [];

	for (const definition of definitions) {
		const target = toNamedDeclaration(virtualFiles, definition);

		if (isVirtualMethod(target.fileName)) {
			if (seenMethodFiles.has(target.fileName)) {
				continue;
			}
			seenMethodFiles.add(target.fileName);
		}

		merged.push(target);
	}

	return merged;
};

const toNamedDeclaration = <T extends { readonly fileName: string }>(
	virtualFiles: VirtualFiles,
	definition: T,
): T => {
	const declaration = virtualFiles.findNamedDeclaration(definition.fileName);
	if (!declaration) {
		return definition;
	}

	return {
		...definition,
		fileName: declaration.fileName,
		textSpan: { start: declaration.start, length: declaration.length },
	};
};

/**
 * An Apex method's declaration has an empty namespace beside its constant,
 * without which TypeScript 5.9 fails when it moves code that calls the method.
 * The namespace says nothing, so hover and completion leave its line out.
 */
const decorateShownAlias = (
	typescript: typeof ts,
	service: ts.LanguageService,
): void => {
	const getQuickInfoAtPosition = service.getQuickInfoAtPosition.bind(service);
	service.getQuickInfoAtPosition = (...args) => {
		const info = getQuickInfoAtPosition(...args);
		const [fileName, position] = args;
		const isDeclaredVirtually = () =>
			service
				.getDefinitionAtPosition(fileName, position)
				?.some((definition) => isVirtual(definition.fileName)) ?? false;

		return info?.displayParts
			? {
					...info,
					displayParts: withoutNamespaceLine(
						info.displayParts,
						isDeclaredVirtually,
					),
				}
			: info;
	};

	const getCompletionEntryDetails =
		service.getCompletionEntryDetails.bind(service);
	service.getCompletionEntryDetails = (...args) => {
		const details = getCompletionEntryDetails(...args);
		const [fileName, position, name, , source] = args;
		const isDeclaredVirtually = () => {
			let symbol = service.getCompletionEntrySymbol(
				fileName,
				position,
				name,
				source,
			);
			// An import is an alias of what its module declares.
			if (symbol && symbol.flags & typescript.SymbolFlags.Alias) {
				symbol = service
					.getProgram()
					?.getTypeChecker()
					.getAliasedSymbol(symbol);
			}

			return (
				symbol?.declarations?.some((declaration) =>
					isVirtual(declaration.getSourceFile().fileName),
				) ?? false
			);
		};

		return details
			? {
					...details,
					displayParts: withoutNamespaceLine(
						details.displayParts,
						isDeclaredVirtually,
					),
				}
			: details;
	};
};

/** Without a first line `(alias) namespace …` of a virtual declaration. */
const withoutNamespaceLine = (
	parts: ts.SymbolDisplayPart[],
	isDeclaredVirtually: () => boolean,
): ts.SymbolDisplayPart[] => {
	const end = parts.findIndex((part) => part.kind === "lineBreak");
	const firstLine = parts
		.slice(0, end)
		.map((part) => part.text)
		.join("");

	return end > 0 &&
		firstLine.startsWith("(alias) namespace ") &&
		isDeclaredVirtually()
		? parts.slice(end + 1)
		: parts;
};

/**
 * Virtual files are reached by module name, never by path. Auto-imports would
 * offer each of their exports with a relative path to a file that is not on
 * disk, and indexing them for that costs tens of megabytes.
 */
const decorateAutoImportExclusion = (service: ts.LanguageService): void => {
	const getCompletionsAtPosition =
		service.getCompletionsAtPosition.bind(service);
	service.getCompletionsAtPosition = (fileName, position, options, ...rest) =>
		getCompletionsAtPosition(
			fileName,
			position,
			withVirtualFilesExcluded(options),
			...rest,
		);

	const getCompletionEntryDetails =
		service.getCompletionEntryDetails.bind(service);
	service.getCompletionEntryDetails = (
		fileName,
		position,
		name,
		format,
		source,
		preferences,
		...rest
	) =>
		getCompletionEntryDetails(
			fileName,
			position,
			name,
			format,
			source,
			withVirtualFilesExcluded(preferences),
			...rest,
		);

	const getCodeFixesAtPosition = service.getCodeFixesAtPosition.bind(service);
	service.getCodeFixesAtPosition = (
		fileName,
		start,
		end,
		errorCodes,
		format,
		preferences,
	) =>
		getCodeFixesAtPosition(
			fileName,
			start,
			end,
			errorCodes,
			format,
			withVirtualFilesExcluded(preferences),
		);

	const getCombinedCodeFix = service.getCombinedCodeFix.bind(service);
	service.getCombinedCodeFix = (scope, fixId, format, preferences) =>
		getCombinedCodeFix(
			scope,
			fixId,
			format,
			withVirtualFilesExcluded(preferences),
		);

	// A paste builds the same list of exports that completion reads afterwards.
	// TypeScript before 5.7, which a workspace may bring, has no paste edits.
	if (!service.getPasteEdits) {
		return;
	}
	const getPasteEdits = service.getPasteEdits.bind(service);
	service.getPasteEdits = (args, format) =>
		getPasteEdits(
			{ ...args, preferences: withVirtualFilesExcluded(args.preferences) },
			format,
		);
};

/**
 * A quoted module name leading into a virtual folder: relative, or shortened by
 * `baseUrl`. Captures the part after the folder.
 */
const VIRTUAL_SPECIFIER_PATTERN =
	/(["'])(?:[^"'\n/]+\/)*\.tatzeroko-virtual\/([^"'\n]*)\1/g;

/**
 * A refactor that moves code writes the imports it needs from the file that
 * declares them: for a virtual module, a relative path to a file that is not
 * on disk. Such a path is written back as the module's name.
 */
const decorateRefactorImports = (
	service: ts.LanguageService,
	virtualFiles: VirtualFiles,
): void => {
	const getEditsForRefactor = service.getEditsForRefactor.bind(service);
	service.getEditsForRefactor = (...args) => {
		const result = getEditsForRefactor(...args);
		if (!result) {
			return result;
		}

		const [originalFile] = args;
		// The path below a project's virtual folder tells its modules apart.
		const modules = new Map(
			[...virtualFiles.modulesOf(originalFile)].flatMap((module) => {
				const file = virtualFiles.resolveModule(module, originalFile);
				return file && isVirtual(file)
					? [[withinVirtualFolder(file), module] as const]
					: [];
			}),
		);
		return {
			...result,
			edits: result.edits.map((edit) => ({
				...edit,
				textChanges: edit.textChanges.map((change) => ({
					...change,
					newText: change.newText.replace(
						VIRTUAL_SPECIFIER_PATTERN,
						(written, quote: string, specifier: string) => {
							const module = modules.get(withoutExtension(specifier));
							return module ? `${quote}${module}${quote}` : written;
						},
					),
				})),
			})),
		};
	};
};

const withinVirtualFolder = (file: string): string =>
	withoutExtension(
		file.slice(file.indexOf(VIRTUAL_FOLDER) + VIRTUAL_FOLDER.length),
	);

const withoutExtension = (file: string): string =>
	file.replace(/(\.d)?\.[jt]s$/, "");

const withVirtualFilesExcluded = <T extends ts.UserPreferences>(
	preferences: T | undefined,
): T =>
	// Spreading a possibly undefined `T` loses the type parameter.
	({
		...preferences,
		autoImportFileExcludePatterns: [
			...(preferences?.autoImportFileExcludePatterns ?? []),
			VIRTUAL_FILE_PATTERN,
		],
	}) as T;

/**
 * TypeScript completes ambient module names, as Salesforce's stubs declare
 * them, but not modules found by resolution. Virtual modules are offered where
 * a module name is being written and starts like one.
 */
const decorateModuleCompletion = (
	typescript: typeof ts,
	service: ts.LanguageService,
	virtualFiles: VirtualFiles,
): void => {
	const getCompletionsAtPosition =
		service.getCompletionsAtPosition.bind(service);

	service.getCompletionsAtPosition = (fileName, position, ...rest) => {
		const completions = getCompletionsAtPosition(fileName, position, ...rest);

		const sourceFile = service.getProgram()?.getSourceFile(fileName);
		const specifier =
			sourceFile && findModuleSpecifierAt(typescript, sourceFile, position);
		if (!sourceFile || !specifier) {
			return completions;
		}

		// The text starts after the opening quote.
		const textStart = specifier.getStart(sourceFile) + 1;
		const typedPrefix = specifier.text
			.slice(0, position - textStart)
			.toLowerCase();
		if (typedPrefix === "") {
			return completions;
		}

		const offeredNames = new Set(completions?.entries.map(({ name }) => name));
		const missingModules = [...virtualFiles.modulesOf(fileName)]
			.filter(
				(module) =>
					module.toLowerCase().startsWith(typedPrefix) &&
					!offeredNames.has(module),
			)
			.sort();
		if (missingModules.length === 0) {
			return completions;
		}

		const replacementSpan = { start: textStart, length: specifier.text.length };
		const moduleEntries = missingModules.map((name) => ({
			name,
			kind: typescript.ScriptElementKind.externalModuleName,
			kindModifiers: "",
			sortText: "0",
			replacementSpan,
		}));

		return {
			isGlobalCompletion: false,
			isMemberCompletion: false,
			isNewIdentifierLocation: true,
			...completions,
			entries: [...(completions?.entries ?? []), ...moduleEntries],
		};
	};
};

/**
 * The module name being written at a position: the string of an import,
 * export, `import()` or `jest.mock()`-style call around it.
 */
const findModuleSpecifierAt = (
	typescript: typeof ts,
	sourceFile: ts.SourceFile,
	position: number,
): ts.StringLiteralLike | undefined => {
	const isModuleSpecifier = (node: ts.StringLiteralLike): boolean => {
		const { parent } = node;
		if (
			typescript.isImportDeclaration(parent) ||
			typescript.isExportDeclaration(parent)
		) {
			return true;
		}
		if (!typescript.isCallExpression(parent) || parent.arguments[0] !== node) {
			return false;
		}

		return (
			parent.expression.kind === typescript.SyntaxKind.ImportKeyword ||
			JEST_MODULE_FUNCTIONS.has(parent.expression.getText(sourceFile))
		);
	};

	const visit = (node: ts.Node): ts.StringLiteralLike | undefined => {
		if (position <= node.getStart(sourceFile) || position > node.getEnd()) {
			return undefined;
		}
		if (!typescript.isStringLiteralLike(node)) {
			return typescript.forEachChild(node, visit);
		}

		// Inside the quotes, not after the closing one.
		const isInside = position < node.getEnd();

		return isModuleSpecifier(node) && isInside ? node : undefined;
	};

	return visit(sourceFile);
};
