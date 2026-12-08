import * as vscode from "vscode";
import type { ProjectTypings } from "../typings";
import type { HelperRequests } from "./helper-requests";
import { isDeclaredModuleAt, type LspRange } from "./modules";

/** An LSP diagnostic, as the middleware and the server report it. */
type Diagnostic = {
	readonly code?: unknown;
	readonly message?: string;
	readonly severity?: number;
	readonly source?: string;
	readonly range: LspRange;
};

type DiagnosticReport = { readonly items?: ReadonlyArray<Diagnostic> };

/** "Cannot find module" in its variants. */
const UNRESOLVED_MODULE_CODES = new Set([2307, 2792, 7016]);

/** "Unused '@ts-expect-error' directive." */
const UNUSED_DIRECTIVE_CODE = 2578;

/** The protocol's `DiagnosticSeverity`, by the name the server reports. */
const SEVERITY_BY_NAME: Readonly<Record<string, number>> = {
	error: 1,
	warning: 2,
	information: 3,
	hint: 4,
};
const ERROR_SEVERITY = 1;

/**
 * Corrects TypeScript 7's diagnostics for a document. TypeScript 7 sees the
 * modules Tatzeroko declares as unresolved, so in open documents their import
 * errors go. When the server answers for the same version of the document,
 * the diagnostics it finds with Tatzeroko's types that TypeScript 7 did not
 * report are added, and it decides whether a `@ts-expect-error` is unused.
 * TypeScript 7's own diagnostics are otherwise kept: a missing type can hide
 * an error, and the unused directive is the one error it makes appear. An
 * unchanged report is returned as the same object.
 */
export const correctDiagnostics = async (
	helpers: HelperRequests,
	projects: ReadonlyArray<ProjectTypings>,
	result: unknown,
	params: unknown,
): Promise<unknown> => {
	const report = result as DiagnosticReport | null;
	const uri = (params as { textDocument?: { uri?: string } }).textDocument?.uri;
	if (!report?.items || !uri) {
		return result;
	}

	const versionBefore = documentVersion(uri);
	const typedItems = await helpers.send<ReadonlyArray<Diagnostic>>(
		"tatzeroko/diagnostics",
		{ uri },
	);
	// The document moved on meanwhile: the two reports may not describe the
	// same text, so nothing is added.
	const isSameVersion =
		versionBefore !== undefined && documentVersion(uri) === versionBefore;

	const reportedItems = report.items;
	// Where TypeScript 7 sees `any`, the line under a `@ts-expect-error` has
	// no error, so the directive looks unused; only the typed report can tell.
	const typedKeys =
		isSameVersion && typedItems ? new Set(typedItems.map(diagnosticKey)) : null;
	const remainingItems = reportedItems.filter(
		(item) =>
			!isDeclaredModuleError(uri, item, projects) &&
			!(
				typedKeys &&
				Number(item.code) === UNUSED_DIRECTIVE_CODE &&
				!typedKeys.has(diagnosticKey(item))
			),
	);
	const items = isSameVersion
		? [...remainingItems, ...missingItems(remainingItems, typedItems)]
		: remainingItems;

	const isUnchanged =
		items.length === reportedItems.length &&
		items.every((item, index) => item === reportedItems[index]);

	return isUnchanged ? result : { ...report, items };
};

/** Whether a diagnostic says that a module the project declares is missing. */
const isDeclaredModuleError = (
	uri: string,
	{ code, range }: Diagnostic,
	projects: ReadonlyArray<ProjectTypings>,
): boolean =>
	UNRESOLVED_MODULE_CODES.has(Number(code)) &&
	isDeclaredModuleAt(uri, range, projects);

/** The open document's version, or undefined when it is not open. */
export const documentVersion = (uri: string): number | undefined =>
	vscode.workspace.textDocuments.find(
		(document) => document.uri.toString() === uri,
	)?.version;

/** Diagnostics made with Tatzeroko's types that TypeScript did not report. */
const missingItems = (
	reportedItems: ReadonlyArray<Diagnostic>,
	typedItems: ReadonlyArray<Diagnostic> | null,
): Diagnostic[] => {
	if (!typedItems) {
		return [];
	}

	const reportedKeys = new Set(reportedItems.map(diagnosticKey));

	return typedItems
		.filter((item) => !reportedKeys.has(diagnosticKey(item)))
		.map(({ code, message, range, severity }) => ({
			code,
			message,
			range,
			severity: SEVERITY_BY_NAME[String(severity)] ?? ERROR_SEVERITY,
			source: "ts",
		}));
};

/** The same error at the same range, whatever its message's wording. */
const diagnosticKey = ({ code, range: { start, end } }: Diagnostic): string =>
	`${code}:${start.line}:${start.character}:${end.line}:${end.character}`;
