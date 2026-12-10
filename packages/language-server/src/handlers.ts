import { pathToFileURL } from "node:url";
import { isApexFile, type TemplateCompletionItem } from "@tatzeroko/core";
import {
	type CompletionItem,
	CompletionItemKind,
	type Hover,
	LSPErrorCodes,
	MarkupKind,
	type Range,
	ResponseError,
	type SignatureHelp,
} from "vscode-languageserver/node";
import {
	resolveDocumentPosition,
	type ServerContext,
	toLocations,
} from "./context";
import {
	isLwcTemplate,
	shouldAnswerApexFeature,
	shouldReturnNavigationResult,
	shouldReturnReference,
} from "./routing";
import { createTextSnapshot } from "./snapshot";

/**
 * How many times a references search runs while other files it read are
 * edited meanwhile. After the last, their locations are left out.
 */
const REFERENCE_ATTEMPTS = 2;

/**
 * Registers the standard LSP language features. Each handler answers only
 * where the navigation policy in `routing.ts` leaves the answer to Tatzeroko.
 */
export const decorateLanguageHandlers = (context: ServerContext): void => {
	decorateDefinition(context);
	decorateCompletion(context);
	decorateSignatureHelp(context);
	decorateHover(context);
	decorateReferences(context);
};

const decorateDefinition = ({
	connection,
	documents,
	state,
}: ServerContext) => {
	connection.onDefinition(async ({ textDocument, position }) => {
		const { service } = state;
		const request = resolveDocumentPosition(
			documents,
			textDocument.uri,
			position,
		);
		if (!service || !request) {
			return null;
		}

		const { file, text, offset } = request;
		const definitions = service
			.definitions(file, text, offset)
			.filter((span) =>
				shouldReturnNavigationResult(state.options, service, file, span),
			);

		return toLocations(definitions, service.readText);
	});
};

/** Registers completion of component tags and `@api` attributes in templates. */
const decorateCompletion = ({
	connection,
	documents,
	state,
}: ServerContext) => {
	connection.onCompletion(({ textDocument, position }) => {
		const { service } = state;
		const request = resolveDocumentPosition(
			documents,
			textDocument.uri,
			position,
		);
		if (!service || !request) {
			return null;
		}

		const { file, text, offset } = request;
		if (!isLwcTemplate(file)) {
			return null;
		}

		const completion = service.templateCompletion(file, text, offset);
		const document = documents.get(textDocument.uri);
		if (!completion || completion.items.length === 0 || !document) {
			return null;
		}

		const { replace } = completion;
		const range: Range = {
			start: document.positionAt(replace.offset),
			end: document.positionAt(replace.offset + replace.length),
		};

		return completion.items.map((item) => toCompletionItem(item, range));
	});
};

/**
 * Registers signature help in Apex: the overloads of workspace methods and
 * constructors around the cursor. Salesforce's Apex server offers none (the
 * `salesforce-coverage` suite), so `auto` answers wherever the setting is
 * not `off`. Platform methods get none until a model of them exists.
 */
const decorateSignatureHelp = ({
	connection,
	documents,
	state,
}: ServerContext) => {
	connection.onSignatureHelp(
		({ textDocument, position }, token): SignatureHelp | null => {
			const { service, options } = state;
			if (
				token.isCancellationRequested ||
				!service ||
				!shouldAnswerApexFeature(
					options.apexSignatureHelp,
					false,
					options.salesforceApex,
				)
			) {
				return null;
			}
			const request = resolveDocumentPosition(
				documents,
				textDocument.uri,
				position,
			);
			if (!request || !isApexFile(request.file)) {
				return null;
			}

			const help = service.signatureHelp(
				request.file,
				request.text,
				request.offset,
			);
			if (!help) {
				return null;
			}
			return {
				signatures: help.signatures.map(({ label, parameters }) => ({
					label,
					parameters: parameters.map(([start, end]) => ({
						label: state.canLabelParameterOffsets
							? ([start, end] as [number, number])
							: label.slice(start, end),
					})),
				})),
				activeSignature: help.activeSignature,
				activeParameter: help.activeParameter,
			};
		},
	);
};

const toCompletionItem = (
	item: TemplateCompletionItem,
	range: Range,
): CompletionItem => {
	const isTag = item.kind === "tag";

	return {
		label: item.label,
		kind: isTag ? CompletionItemKind.Class : CompletionItemKind.Property,
		detail: isTag ? "Lightning web component" : "@api property",
		textEdit: { range, newText: item.label },
	};
};

/**
 * Registers hovers on labels and query names in Apex, which Apex's own hover
 * does not describe, and on tags and attributes in templates.
 */
const decorateHover = ({ connection, documents, state }: ServerContext) => {
	connection.onHover(async ({ textDocument, position }) => {
		const { service } = state;
		const request = resolveDocumentPosition(
			documents,
			textDocument.uri,
			position,
		);
		if (!service || !request) {
			return null;
		}

		const { file, text, offset } = request;
		if (isApexFile(file)) {
			return toMarkdownHover(service.apexHover(file, text, offset));
		}
		if (!isLwcTemplate(file)) {
			return null;
		}

		return toMarkdownHover(await service.templateHover(file, text, offset));
	});
};

const toMarkdownHover = (value: string | undefined): Hover | null =>
	value ? { contents: { kind: MarkupKind.Markdown, value } } : null;

const decorateReferences = ({
	connection,
	documents,
	state,
}: ServerContext) => {
	// One revision throughout: offsets are computed and converted with the
	// same texts, and a search that saw an edit is run again.
	connection.onReferences(async ({ textDocument, position }, token) => {
		const { service } = state;
		const request = resolveDocumentPosition(
			documents,
			textDocument.uri,
			position,
		);
		if (!service || !request) {
			return null;
		}

		const { file, text, offset } = request;
		for (let attempt = 1; ; attempt++) {
			// Before the search, so both answer for the same workspace; again on
			// a retry, as the file declaring the symbol may be the one edited.
			const declarations = service.definitions(file, text, offset);
			const snapshot = createTextSnapshot(
				service.readText,
				service.openText,
				request,
			);
			const references = await service.references(
				file,
				text,
				offset,
				snapshot.read,
			);
			const routedReferences = references.filter((span) =>
				shouldReturnReference(state.options, service, file, declarations, span),
			);
			const locations = await toLocations(routedReferences, snapshot.read);
			if (token.isCancellationRequested) {
				return new ResponseError(LSPErrorCodes.RequestCancelled, "cancelled");
			}

			// The position asked about belongs to an older revision.
			if (documents.get(textDocument.uri)?.getText() !== text) {
				return new ResponseError(
					LSPErrorCodes.ContentModified,
					"the document changed",
				);
			}

			const changedFiles = snapshot.changedFiles();
			if (changedFiles.length === 0) {
				return locations;
			}

			if (attempt === REFERENCE_ATTEMPTS) {
				const changedUris = new Set(
					changedFiles.map((changed) => pathToFileURL(changed).href),
				);
				return locations.filter(({ uri }) => !changedUris.has(uri));
			}
		}
	});
};
