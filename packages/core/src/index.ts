/*
 * The package's public names. Core is private to this repository, so each
 * name is here because something outside the package uses it: the language
 * server, the TypeScript plugin's tests, or the scripts in scripts/.
 * Core's own tests import any other name from the module that defines it.
 */

export {
	type ApexFactsExtractor,
	decodeApexFacts,
	type EncodedApexFacts,
	encodeApexFacts,
} from "./apex/encoded-facts";
export type {
	ApexAnnotation,
	ApexMember,
	ApexMemberKind,
	ApexParam,
	ApexType,
} from "./apex/facts";
export { extractApexFacts } from "./apex/facts";
export { SymbolPool } from "./apex/symbol-pool";
export { FileResolver } from "./index/infer";
export type { SoqlAnswer } from "./index/soql";
export { lwcImports } from "./lwc/facts";
export {
	completeInTemplate,
	type TemplateCompletion,
	type TemplateCompletionItem,
} from "./lwc/template-completion";
export { isNamedByPath, metadataLinks } from "./metadata/links";
export {
	labelUsesInApex,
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
	type ApexCompletion,
	SemanticWorkspace,
	type SignatureHelp,
	type Span,
} from "./semantic";
export type {
	ApexTypeResolution,
	ApexTypeResolver,
} from "./typings/apex-types";
export {
	expandTypings,
	generateTypings,
	NAMED_FILE,
	namedExport,
	type ProjectTypings,
	type ScriptDeclaration,
	type TypingMethod,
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
