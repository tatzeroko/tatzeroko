import { pathToFileURL } from "node:url";
import {
	type ApexItemsAt,
	isApexFile,
	type TemplateCompletionItem,
} from "@tatzeroko/core";
import {
	type CancellationToken,
	type CompletionItem,
	CompletionItemKind,
	type DocumentSymbol,
	type Hover,
	LSPErrorCodes,
	MarkupKind,
	type Range,
	ResponseError,
	type SignatureHelp,
	type SymbolInformation,
	type TypeHierarchyItem,
	type WorkspaceSymbol,
} from "vscode-languageserver/node";
import {
	incomingCalls,
	outgoingCalls,
	prepareCallHierarchy,
} from "./call-hierarchy";
import {
	type DocumentPosition,
	readSpanText,
	resolveDocumentPosition,
	type ServerContext,
	toDefinitionResults,
	toLocations,
	toPath,
} from "./context";
import { toDocumentSymbols, toSymbolInformation } from "./document-symbols";
import {
	canSeeApexDeclaration,
	isApexCompletionCoveredBySalesforce,
	isLwcTemplate,
	isNestedLwcTemplate,
	shouldAnswerApexDocumentSymbols,
	shouldAnswerApexFeature,
	shouldReturnNavigationResult,
	shouldReturnReference,
} from "./routing";
import { createTextSnapshot } from "./snapshot";
import {
	implementationsAtName,
	prepareTypeHierarchy,
	relatedTypes,
} from "./type-hierarchy";
import { WORKSPACE_SYMBOL_LIMIT } from "./workspace/symbol-keys";
import {
	resolveWorkspaceSymbol,
	toLocatedSymbols,
	toUnresolvedSymbols,
} from "./workspace-symbols";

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
	decorateDocumentSymbols(context);
	decorateWorkspaceSymbols(context);
	decorateTypeHierarchy(context);
	decorateCallHierarchy(context);
	decorateImplementation(context);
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

		return toDefinitionResults(
			definitions,
			readSpanText(state, service.readText),
			state.canLinkDefinitions === true,
		);
	});
};

/**
 * Registers completion of component tags and `@api` attributes in templates,
 * and in Apex, SOQL and SObject fields and variables in binds.
 */
const decorateCompletion = ({
	connection,
	documents,
	state,
}: ServerContext) => {
	connection.onCompletion(({ textDocument, position }, token) => {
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
			return token.isCancellationRequested
				? null
				: completeApex(state, documents, textDocument.uri, request);
		}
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
 *
 * A call with an overload the file may not be shown (`canSeeApexDeclaration`)
 * gets none: the rest would count and select the overloads wrongly.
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
			const isShown = help?.signatures.every(({ declared }) =>
				canSeeApexDeclaration(options, service, request.file, declared.file),
			);
			if (!help || !isShown) {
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

const APEX_ITEM_KINDS = {
	object: CompletionItemKind.Class,
	field: CompletionItemKind.Field,
	relationship: CompletionItemKind.Reference,
	variable: CompletionItemKind.Variable,
	method: CompletionItemKind.Method,
	type: CompletionItemKind.Class,
	enumValue: CompletionItemKind.EnumMember,
} as const;

/** A type item's kind, from its detail (`class`, `interface`, `enum`). */
const TYPE_ITEM_KINDS: Readonly<Record<string, CompletionItemKind>> = {
	interface: CompletionItemKind.Interface,
	enum: CompletionItemKind.Enum,
};

/**
 * Apex completion where the setting and routing leave it to Tatzeroko:
 * SOQL objects and fields, fields of `new SObject(`, variables in a bind.
 * Nothing where metadata does not decide the items.
 *
 * An item declared where the file may not be shown it
 * (`canSeeApexDeclaration`) is left out; so is a name with any such overload,
 * whose detail counts them all.
 */
const completeApex = (
	state: ServerContext["state"],
	documents: ServerContext["documents"],
	uri: string,
	{ file, text, offset }: DocumentPosition,
): CompletionItem[] | null => {
	const { service, options, salesforceRoot } = state;
	const completion = service?.apexCompletion(file, text, offset);
	const document = documents.get(uri);
	const items = completion?.items.filter(({ files = [] }) =>
		files.every((target) =>
			canSeeApexDeclaration(options, service, file, target),
		),
	);
	if (!service || !completion || !items?.length || !document) {
		return null;
	}
	const isInSalesforceProject =
		salesforceRoot !== undefined &&
		service.projectRootOf(file) === salesforceRoot;
	if (
		!shouldAnswerApexFeature(
			options.apexCompletion,
			isApexCompletionCoveredBySalesforce(
				completion.context,
				isInSalesforceProject,
			),
			options.salesforceApex,
		)
	) {
		return null;
	}

	const { replaceOffset, replaceLength } = completion;
	const range: Range = {
		start: document.positionAt(replaceOffset),
		end: document.positionAt(replaceOffset + replaceLength),
	};
	return items.map(({ label, kind, detail }) => ({
		label,
		kind:
			(kind === "type" && detail && TYPE_ITEM_KINDS[detail]) ||
			APEX_ITEM_KINDS[kind],
		...(detail ? { detail } : {}),
		textEdit: { range, newText: label },
	}));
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

/** Show existing metadata answers first. Declaration hovers are opt-in. */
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
			const metadata = service.apexHover(file, text, offset);
			if (metadata || !state.options.apexDeclarationHover) {
				return toMarkdownHover(metadata);
			}
			const found = service.apexItemsAt(file, text, offset);
			if (!found) {
				return null;
			}
			const [candidate] = found.items;
			if (
				candidate &&
				!canSeeApexDeclaration(
					state.options,
					service,
					file,
					candidate.item.file,
				)
			) {
				return null;
			}
			return toMarkdownHover(declarationHover(found));
		}
		const isNested =
			state.options.lwcTemplateNavigation && isNestedLwcTemplate(file);
		if (!isLwcTemplate(file) && !isNested) {
			return null;
		}

		return toMarkdownHover(await service.templateHover(file, text, offset));
	});
};

/** Render only signatures and types confirmed by the engine. */
const declarationHover = ({
	items,
	detail,
}: ApexItemsAt): string | undefined => {
	const [candidate] = items;
	if (!candidate) {
		return detail ? `\`\`\`apex\n${detail}\n\`\`\`` : undefined;
	}
	const { item } = candidate;
	if (
		items.length !== 1 ||
		candidate.class !== "confirmed" ||
		item.incomplete
	) {
		return undefined;
	}
	const owner = [item.namespace, item.container].filter(Boolean).join(".");
	const modifiers = item.modifiers?.join(" ");
	let declaration: string;
	switch (item.kind) {
		case "constructor":
		case "method":
			if (!detail) {
				return undefined;
			}
			declaration = detail;
			break;
		case "property":
		case "field":
			if (!detail) {
				return undefined;
			}
			declaration = `${detail} ${item.name}`;
			break;
		case "enumValue":
			declaration = item.name;
			break;
		default:
			declaration = `${item.kind} ${item.name}`;
	}
	const signature = [modifiers, declaration].filter(Boolean).join(" ");
	const code = `\`\`\`apex\n${signature}\n\`\`\``;
	return owner ? `${code}\nMember of \`${owner}\`` : code;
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
		// The token aborts the search, which then asks no other file.
		const controller = new AbortController();
		const listening = token.onCancellationRequested(() => controller.abort());
		try {
			for (let attempt = 1; ; attempt++) {
				if (token.isCancellationRequested) {
					return new ResponseError(LSPErrorCodes.RequestCancelled, "cancelled");
				}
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
					controller.signal,
				);
				if (token.isCancellationRequested) {
					return new ResponseError(LSPErrorCodes.RequestCancelled, "cancelled");
				}
				const routedReferences = references.filter((span) =>
					shouldReturnReference(
						state.options,
						service,
						file,
						declarations,
						span,
					),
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
		} finally {
			listening.dispose();
		}
	});
};

/**
 * Registers document symbols in Apex: the outline of an open file's
 * declarations, from its syntax only. The answer is read from the text of
 * the open document and converted with that document's positions, with no
 * await between, so no edit can come between the two. Where routing leaves
 * the outline to Salesforce's extension, there is none. A client that
 * registers dynamically is not registered then (`syncDocumentSymbols`);
 * this check serves the others and a request already on its way.
 *
 * The token is read before the engine call and again before the answer.
 * Both reads fall in one synchronous turn, so with the default cancellation
 * strategy, which delivers a cancellation as a message, the second sees only
 * what the first saw. It is kept for a strategy that can cancel during the
 * call.
 */
const decorateDocumentSymbols = ({
	connection,
	documents,
	state,
}: ServerContext) => {
	connection.onDocumentSymbol(
		(
			{ textDocument },
			token,
		): DocumentSymbol[] | SymbolInformation[] | ResponseError<void> | null => {
			state.documentSymbolRequests = (state.documentSymbolRequests ?? 0) + 1;
			if (token.isCancellationRequested) {
				return new ResponseError(LSPErrorCodes.RequestCancelled, "cancelled");
			}
			const { service, options } = state;
			const document = documents.get(textDocument.uri);
			const file = toPath(textDocument.uri);
			if (
				!service ||
				!document ||
				!file ||
				!isApexFile(file) ||
				!shouldAnswerApexDocumentSymbols(options)
			) {
				return null;
			}

			const outline = service.apexDocumentSymbols(file, document.getText());
			if (token.isCancellationRequested) {
				return new ResponseError(LSPErrorCodes.RequestCancelled, "cancelled");
			}
			if (!outline) {
				return null;
			}
			const positionAt = (offset: number) => document.positionAt(offset);
			return state.canNestDocumentSymbols
				? toDocumentSymbols(outline.items, positionAt)
				: toSymbolInformation(outline.items, textDocument.uri, positionAt);
		},
	);
};

/**
 * Registers workspace symbols: the Apex types and members of every project
 * whose name matches the query, at most `WORKSPACE_SYMBOL_LIMIT`, from the
 * engine's index. Salesforce's pinned Apex server offers none (the
 * `salesforce-coverage` suite), so there is nothing to route around, and no
 * setting. No project boundary applies: the query is asked from no file,
 * and each symbol's container and path name its project. Other languages'
 * providers answer beside it, and VS Code merges the lists.
 *
 * A client that resolves `location.range` gets symbols without ranges, so
 * no file is read while the query is typed, and `workspaceSymbol/resolve`
 * gives the range of the one chosen. Any other client gets each range now,
 * from texts the engine is checked to hold. Both requests read the token
 * before they start and after their reads.
 */
const decorateWorkspaceSymbols = ({ connection, state }: ServerContext) => {
	connection.onWorkspaceSymbol(
		async (
			{ query },
			token,
		): Promise<
			WorkspaceSymbol[] | SymbolInformation[] | ResponseError<void>
		> => {
			const cancelled = () =>
				new ResponseError(LSPErrorCodes.RequestCancelled, "cancelled");
			if (token.isCancellationRequested) {
				return cancelled();
			}
			const { service } = state;
			const answer = service?.apexWorkspaceSymbols(
				query,
				WORKSPACE_SYMBOL_LIMIT,
			);
			if (!service || !answer) {
				return [];
			}
			if (state.canResolveWorkspaceSymbols) {
				return toUnresolvedSymbols(answer);
			}
			const located = await toLocatedSymbols(
				service,
				query,
				answer,
				() => token.isCancellationRequested,
			);
			return located ?? cancelled();
		},
	);
	connection.onWorkspaceSymbolResolve(
		async (symbol, token): Promise<WorkspaceSymbol | ResponseError<void>> => {
			const cancelled = () =>
				new ResponseError(LSPErrorCodes.RequestCancelled, "cancelled");
			const { service } = state;
			if (token.isCancellationRequested) {
				return cancelled();
			}
			if (!service) {
				return symbol;
			}
			const resolved = await resolveWorkspaceSymbol(
				service,
				symbol,
				() => token.isCancellationRequested,
			);
			return resolved ?? cancelled();
		},
	);
};

/**
 * Registers the type hierarchy of Apex types: the one type the name at a
 * place stands for, then its direct supertypes and subtypes, from the
 * engine. Salesforce's pinned Apex server offers none (the
 * `salesforce-coverage` suite), so there is no setting. VS Code asks only
 * the first type hierarchy provider for a document, so the capability
 * names Apex files only (`lifecycle.ts`), and other languages keep theirs.
 *
 * Each request reads the token before the engine is asked and again after
 * the files it converts in are read. Incoming calls search every file that
 * mentions the name, so they stop as soon as the token is cancelled: the
 * token aborts the search's signal, which answers without waiting for the
 * file it is reading.
 */
const decorateTypeHierarchy = ({
	connection,
	documents,
	state,
}: ServerContext) => {
	connection.languages.typeHierarchy.onPrepare(
		({ textDocument, position }, token) => {
			const { service } = state;
			if (token.isCancellationRequested) {
				return new ResponseError(LSPErrorCodes.RequestCancelled, "cancelled");
			}
			const request = resolveDocumentPosition(
				documents,
				textDocument.uri,
				position,
			);
			if (!service || !request || !isApexFile(request.file)) {
				return null;
			}
			return prepareTypeHierarchy(
				service,
				state.options,
				request,
				() => token.isCancellationRequested,
			);
		},
	);
	const answerRelated =
		(direction: "supertypes" | "subtypes") =>
		(
			{ item }: { item: TypeHierarchyItem },
			token: CancellationToken,
		): ReturnType<typeof relatedTypes> | ResponseError<void> | null => {
			const { service } = state;
			if (token.isCancellationRequested) {
				return new ResponseError(LSPErrorCodes.RequestCancelled, "cancelled");
			}
			if (!service) {
				return null;
			}
			return relatedTypes(
				service,
				state.options,
				item,
				direction,
				() => token.isCancellationRequested,
			);
		};
	connection.languages.typeHierarchy.onSupertypes(answerRelated("supertypes"));
	connection.languages.typeHierarchy.onSubtypes(answerRelated("subtypes"));
};

/**
 * Registers the call hierarchy of Apex: the one method, constructor or
 * trigger the name at a place stands for, then what its code calls and
 * what calls it, from the engine. Salesforce's pinned
 * Apex server offers no call hierarchy (the `salesforce-coverage` suite),
 * so there is no routing against it and no setting. VS Code asks only the
 * first call hierarchy provider for a document, so the capability names
 * Apex files only (`lifecycle.ts`), and TypeScript's stays alone for
 * scripts.
 *
 * Each request reads the token before the engine is asked and again after
 * the files it converts in are read.
 */
const decorateCallHierarchy = ({
	connection,
	documents,
	state,
}: ServerContext) => {
	connection.languages.callHierarchy.onPrepare(
		({ textDocument, position }, token) => {
			const { service } = state;
			if (token.isCancellationRequested) {
				return new ResponseError(LSPErrorCodes.RequestCancelled, "cancelled");
			}
			const request = resolveDocumentPosition(
				documents,
				textDocument.uri,
				position,
			);
			if (!service || !request || !isApexFile(request.file)) {
				return null;
			}
			return prepareCallHierarchy(
				service,
				state.options,
				request,
				() => token.isCancellationRequested,
			);
		},
	);
	connection.languages.callHierarchy.onOutgoingCalls(({ item }, token) => {
		const { service } = state;
		if (token.isCancellationRequested) {
			return new ResponseError(LSPErrorCodes.RequestCancelled, "cancelled");
		}
		if (!service) {
			return null;
		}
		return outgoingCalls(
			service,
			state.options,
			item,
			() => token.isCancellationRequested,
		);
	});
	connection.languages.callHierarchy.onIncomingCalls(
		async ({ item }, token) => {
			const { service } = state;
			if (token.isCancellationRequested) {
				return new ResponseError(LSPErrorCodes.RequestCancelled, "cancelled");
			}
			if (!service) {
				return null;
			}
			const controller = new AbortController();
			const listening = token.onCancellationRequested(() => controller.abort());
			try {
				return await incomingCalls(
					service,
					state.options,
					item,
					controller.signal,
					(message) => connection.console.log(message),
				);
			} finally {
				listening.dispose();
			}
		},
	);
};

/**
 * Registers go to implementation in Apex: the classes that extend or
 * implement a type, at any depth, and the methods and properties that
 * implement or override a method or property.
 * Salesforce's pinned Apex server advertises no implementation provider
 * and fails the request (the `salesforce-coverage` suite), so there is no
 * routing and no setting. VS Code merges every provider's locations,
 * sorted by place, each place once. The capability names Apex files only,
 * so scripts keep TypeScript's answers alone.
 */
const decorateImplementation = ({
	connection,
	documents,
	state,
}: ServerContext) => {
	connection.onImplementation(({ textDocument, position }, token) => {
		const { service } = state;
		if (token.isCancellationRequested) {
			return new ResponseError(LSPErrorCodes.RequestCancelled, "cancelled");
		}
		const request = resolveDocumentPosition(
			documents,
			textDocument.uri,
			position,
		);
		if (!service || !request || !isApexFile(request.file)) {
			return null;
		}
		return implementationsAtName(
			service,
			state.options,
			request,
			state.canLinkImplementations === true,
			() => token.isCancellationRequested,
		);
	});
};
