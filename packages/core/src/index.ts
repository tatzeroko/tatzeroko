/*
 * The package's public names. Core is private to this repository, so each
 * name is here because something outside the package uses it: the language
 * server, the TypeScript plugin's tests, or the scripts in scripts/.
 * Core's own tests import any other name from the module that defines it.
 */

export type {
	ApexCallsFrom,
	ApexCompletion,
	ApexCompletionItem,
	ApexConfirmedItem,
	ApexDeclaration,
	ApexDescribed,
	ApexDocumentSymbol,
	ApexDocumentSymbols,
	ApexEngine,
	ApexFacts,
	ApexImplementations,
	ApexItem,
	ApexItemsAt,
	ApexLayout,
	ApexRelations,
	ApexSchema,
	ApexSubtypes,
	ApexSupertypes,
	ApexSymbolKey,
	ApexWorkspaceSymbol,
	ApexWorkspaceSymbols,
	SignatureHelp,
} from "./apex/engine";
export { lwcImports } from "./lwc/facts";
export {
	completeInTemplate,
	type TemplateCompletion,
	type TemplateCompletionItem,
} from "./lwc/template-completion";
export { isNamedByPath, metadataLinks } from "./metadata/links";
export {
	namedKindOf,
	namedUsesInMarkup,
} from "./metadata/named";
export {
	ORG_DOCUMENT_SCHEME,
	type OrgDocumentAddress,
	parseOrgDocumentUri,
	renderSnapshotObject,
} from "./metadata/org-documents";
export {
	type AliasBinding,
	aliasPath,
	type CacheProblem,
	type DescribedObject,
	id15,
	type OrgIdentity,
	type Parsed,
	parseAliasBinding,
	parseSchemaGeneration,
	parseSchemaPointer,
	type SchemaPointer,
	schemaFolder,
	schemaGenerationPath,
	schemaPointerPath,
	serializeAliasBinding,
	serializeSchemaGeneration,
	serializeSchemaPointer,
} from "./metadata/schema-cache";
export type { SchemaSnapshot } from "./metadata/sobject-index";
export {
	HostWorkspace,
	type IncomingCaller,
	type IncomingCallsReport,
	type IncompleteCall,
	type Reference,
	type Span,
} from "./semantic";
export {
	expandTypings,
	generateTypings,
	NAMED_FILE,
	namedExport,
	type ProjectTypings,
	type ScriptDeclaration,
	type TypingsCache,
	VIRTUAL_FOLDER,
} from "./typings/generate";
export { originalPosition } from "./typings/source-map";
export {
	parseProject,
	type SalesforceProject,
	WorkspaceModel,
} from "./workspace/model";
export { isInside, normalizePath } from "./workspace/paths";
export {
	isApexFile,
	isRelevantPath,
	isWalkedFolder,
	scanWorkspace,
	type WorkspaceScan,
} from "./workspace/scan";
