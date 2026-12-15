import type { ApexIndex } from "../index/apex-index";
import { type ApexReference, FileResolver } from "../index/infer";
import { type SoqlAnswer, type SoqlPlace, soqlAt } from "../index/soql";
import { type LwcImport, propertyOfAttribute } from "../lwc/facts";
import { LwcIndex } from "../lwc/lwc-index";
import { parseLinkTarget } from "../metadata/link-target";
import { metadataKind, metadataLinks } from "../metadata/links";
import {
	labelUsesInApex,
	type NamedUse,
	namedKindOf,
	namedModule,
	namedUsesInMarkup,
} from "../metadata/named";
import { NamedIndex } from "../metadata/named-index";
import {
	isDescribeFile,
	isSObjectFile,
	type SObjectField,
	type SObjectIndex,
} from "../metadata/sobject-index";
import {
	APEX_MODULE,
	importableMethods,
	SCHEMA_MODULE,
} from "../typings/generate";
import type { SalesforceProject } from "../workspace/model";
import { isApexFile, isLwcFile } from "../workspace/scan";
import {
	fieldSymbol,
	namedSymbol,
	objectSymbols,
	type SemanticSymbol,
} from "./symbols";
import type { WorkspaceIndexes } from "./types";

/** How far around an offset a quoted module name is looked for. */
const MODULE_STRING_SEARCH_LIMIT = 200;

/**
 * Resolves names in one Apex file's text, with SObject fields and types
 * answered from the workspace's objects.
 */
export function createResolver(
	{ apex, sobjects }: Pick<WorkspaceIndexes, "apex" | "sobjects">,
	file: string,
	text: string,
): FileResolver {
	return new FileResolver(
		apex,
		file,
		text,
		(object, field) =>
			sobjects.fieldType(object.type, field, object.file) ??
			// A field whose metadata gives no type, as a retrieved standard field
			// often has none, is still that field: named, not typed.
			(sobjects.field(object.type, field, object.file) ? "" : undefined),
		(type) => sobjects.object(type.type, type.file) !== undefined,
	);
}

/**
 * Declarations the name at an offset stands for, decided by the kind of
 * file: named metadata, a describe class, Apex, then files of a project
 * (markup names, metadata links, an object's own file, field metadata, test
 * strings, and a component's tags, `@api` members and imports). Several
 * when the name is ambiguous; empty when it is unresolved.
 *
 * All the symbols returned are of one kind: each branch answers one kind of
 * declaration, and the resolver's references at an offset are one variable,
 * types only, members only or one SObject field. `referencesAt` relies on
 * this when it answers every symbol by the first one's kind.
 *
 * `text` may be unsaved, so for named-metadata and LWC files a throwaway
 * index is built from `text` instead of reading the shared one. A caller
 * that already has an Apex file's resolver for `text` passes it to save
 * lexing the file again.
 */
export function symbolsAt(
	indexes: WorkspaceIndexes,
	file: string,
	text: string,
	offset: number,
	resolver?: FileResolver,
	soql?: SoqlAnswer,
): SemanticSymbol[] {
	const { model, sobjects, named } = indexes;
	if (namedKindOf(file) !== undefined) {
		// The text asked about may be unsaved.
		const index = new NamedIndex(model);
		index.update(file, text);
		return index.at(file, offset).map(namedSymbol);
	}

	if (isDescribeFile(file)) {
		return fieldSymbolsIn(sobjects, file, offset);
	}

	if (isApexFile(file)) {
		const apexResolver = resolver ?? createResolver(indexes, file, text);
		const query = soql
			? soql.place
			: soqlAt(text, offset, apexResolver.tokens, apexResolver.pairs);
		if (query) {
			return soqlSymbols(sobjects, query, file);
		}

		return apexSymbolsOutsideSoql(indexes, file, offset, apexResolver);
	}

	const project = model.projectOf(file);
	if (!project) {
		return [];
	}

	// A formula of a field names labels too.
	const namedUse = namedUsesInMarkup(text).find((candidate) =>
		covers(candidate, offset),
	);
	if (namedUse) {
		return namedOf(named, namedUse, file);
	}

	const linked = linkSymbols(indexes, file, text, offset, project);
	if (linked) {
		return linked;
	}

	const objectName = /\/objects\/([^/]+)\/\1\.object(?:-meta\.xml)?$/.exec(
		file,
	)?.[1];
	if (objectName !== undefined) {
		const view = sobjects.object(objectName, file);
		return view?.file === file
			? [{ kind: "object", file, name: view.name }]
			: [];
	}

	if (isSObjectFile(file)) {
		return fieldSymbolsIn(sobjects, file, offset);
	}

	if (!isLwcFile(file)) {
		// A module name in a string, as Jest tests mock them.
		const quoted = moduleStringAt(text, offset);
		return quoted ? moduleSymbols(indexes, quoted, project) : [];
	}

	// Facts of the text asked about, which may be unsaved.
	const index = new LwcIndex(model);
	index.update(file, text);
	const { imports = [], tags = [] } = index.entry(file) ?? {};
	const isWithin = (start: { offset: number }, length: number) =>
		start.offset <= offset && offset <= start.offset + length;
	for (const tag of tags) {
		if (isWithin(tag, tag.length)) {
			return moduleSymbols(indexes, tag.module, project);
		}

		for (const attribute of tag.attributes) {
			if (isWithin(attribute, attribute.name.length)) {
				return apiOf(indexes.lwc, tag.module, attribute.name, project);
			}
		}
	}

	const api = index
		.entry(file)
		?.api.find((member) => isWithin(member, member.length));
	if (api) {
		return [
			{
				kind: "api",
				span: { file, offset: api.offset, length: api.length },
				name: api.name,
				component: file,
			},
		];
	}

	const found = importAt(imports, text, offset);
	return found ? moduleSymbols(indexes, found.module, project) : [];
}

/**
 * Declarations the name at an offset of an Apex file stands for, for a caller
 * that already knows the offset is not in inline SOQL: what the resolver
 * finds there, or else, in a file where `Label` is the platform's, a custom
 * label the offset names. `resolver` must be the file's, for the text asked
 * about; its tokens are reused, so the file is not lexed again.
 */
export function apexSymbolsOutsideSoql(
	{ apex, sobjects, named }: WorkspaceIndexes,
	file: string,
	offset: number,
	resolver: FileResolver,
): SemanticSymbol[] {
	const found = resolver
		.at(offset)
		.references.flatMap((reference) => toSymbol(sobjects, reference));
	if (found.length > 0 || !labelIsPlatform(apex, file)) {
		return found;
	}

	const { tokens } = resolver;
	const use = labelUsesInApex(tokens.text, tokens, offset).uses.find(
		(candidate) => covers(candidate, offset),
	);
	return use ? namedOf(named, use, file) : [];
}

/**
 * What a name in metadata or markup stands for, where its format says so
 * (a controller, an Apex action, a record's field). Undefined when no such
 * name is at the offset; names a format leaves open, such as formula
 * operands, are not followed.
 */
function linkSymbols(
	{ model, apex, lwc, sobjects }: WorkspaceIndexes,
	file: string,
	text: string,
	offset: number,
	project: SalesforceProject,
): SemanticSymbol[] | undefined {
	if (metadataKind(file) === undefined) {
		return undefined;
	}

	const link = metadataLinks(file, text).find(
		(candidate) =>
			candidate.certain &&
			candidate.offset <= offset &&
			offset <= candidate.offset + candidate.length,
	);
	if (!link) {
		return undefined;
	}

	const { kind, name } = parseLinkTarget(link.target);
	const topLevelTypes = (reference: string) =>
		apex
			.resolveType(reference, file)
			.filter((owner) => owner.type.outer === undefined);
	const lastDot = name.lastIndexOf(".");
	switch (kind) {
		case "class":
			return topLevelTypes(name).map((owner) => ({ kind: "type", owner }));
		case "method":
			return topLevelTypes(name.slice(0, lastDot)).flatMap((owner) =>
				apex
					.resolveMember(owner, name.slice(lastDot + 1))
					.filter(({ member }) => member.kind === "method")
					.map(
						(found): SemanticSymbol => ({
							kind: "member",
							owner: found.owner,
							member: found.member,
						}),
					),
			);
		case "field": {
			const separator = name.indexOf(".");
			const object = name.slice(0, separator);
			if (object === "*") {
				return [];
			}

			const found = sobjects.field(object, name.slice(separator + 1), file);
			if (!found) {
				return [];
			}

			// Names without a prefix belong to the namespace they are written in,
			// as for the uses of a field.
			const ownerNamespace = model.projectOf(found.file)?.namespace ?? "";
			const isPrefixed =
				ownerNamespace !== "" &&
				object.startsWith(`${ownerNamespace.toLowerCase()}__`);
			return ownerNamespace === project.namespace || isPrefixed
				? [fieldSymbol(found)]
				: [];
		}
		case "object": {
			const view = sobjects.object(name, file);
			// A describe file declares an object no metadata file does.
			const declared = view?.file ?? view?.declaration?.file;
			if (!view || !declared) {
				return [];
			}

			const ownerNamespace = model.projectOf(declared)?.namespace ?? "";
			const isPrefixed =
				ownerNamespace !== "" &&
				name.startsWith(`${ownerNamespace.toLowerCase()}__`);
			return ownerNamespace === project.namespace || isPrefixed
				? objectSymbols(view)
				: [];
		}
		case "component": {
			const [namespace, component] = name.split("/");
			if (namespace !== "c" && namespace !== project.namespace.toLowerCase()) {
				return [];
			}

			for (const [module, target] of lwc.components(project)) {
				if (module.toLowerCase() === `c/${component}`) {
					return [{ kind: "component", file: target }];
				}
			}
			return [];
		}
		default:
			// Labels and the like are read as named uses.
			return undefined;
	}
}

/**
 * What a module a project imports stands for: an Apex method, named
 * metadata, an object or field, or a component. Names resolve as from a file
 * at the project's root.
 */
export function moduleSymbols(
	{ model, apex, lwc, sobjects, named }: WorkspaceIndexes,
	module: string,
	project: SalesforceProject,
): SemanticSymbol[] {
	if (module.startsWith(APEX_MODULE)) {
		const found = importableMethods(model, apex, project).find(
			(item) => item.module.toLowerCase() === module.toLowerCase(),
		);
		return found
			? [{ kind: "member", owner: found.indexed, member: found.method }]
			: [];
	}

	const namedImport = namedModule(module);
	if (namedImport) {
		return named
			.resolve(
				namedImport.kind,
				namedImport.namespace,
				namedImport.name,
				`${project.root}/_`,
			)
			.map(namedSymbol);
	}

	if (module.startsWith(SCHEMA_MODULE)) {
		return schemaSymbols(sobjects, module.slice(SCHEMA_MODULE.length), project);
	}

	const file = lwc.components(project).get(module);
	return file ? [{ kind: "component", file }] : [];
}

/**
 * `Object`, `Object.Field` or `Object.Parent__r.Field`: the object, or the
 * last field, following each relationship before it.
 */
function schemaSymbols(
	sobjects: SObjectIndex,
	path: string,
	project: SalesforceProject,
): SemanticSymbol[] {
	const [object, ...fields] = path.split(".");
	// A file at the project's root, so names resolve as the project sees them.
	const from = `${project.root}/_`;
	if (fields.length === 0) {
		const view = sobjects.object(object, from);
		return view ? objectSymbols(view) : [];
	}

	let current = object;
	for (const [i, name] of fields.entries()) {
		const field = sobjects.field(current, name, from);
		if (!field) {
			return [];
		}

		if (i === fields.length - 1) {
			return [fieldSymbol(field)];
		}

		current = sobjects.target(field, from);
	}

	return [];
}

/**
 * A name in inline SOQL: the queried object, a field along a path, or in
 * a child subquery, the relationship's lookup and the child's fields.
 */
function soqlSymbols(
	sobjects: SObjectIndex,
	place: SoqlPlace,
	file: string,
): SemanticSymbol[] {
	if (place.kind === "other") {
		return [];
	}

	if (place.kind === "object") {
		const view = sobjects.object(place.object, file);
		return view ? objectSymbols(view) : [];
	}

	if (place.kind === "relationship") {
		const child = sobjects.childRelationship(
			place.parent,
			place.relationship,
			file,
		);
		return child ? [fieldSymbol(child.field)] : [];
	}

	const found = soqlField(sobjects, place, file);
	return found ? [fieldSymbol(found.field)] : [];
}

/**
 * The field a name in a query's field list is, and the object it is on. In
 * a subquery, the path starts from the child relationship's object.
 */
export function soqlField(
	sobjects: SObjectIndex,
	place: Extract<SoqlPlace, { kind: "field" }>,
	file: string,
): { readonly object: string; readonly field: SObjectField } | undefined {
	let current = place.object;
	if (place.parent !== undefined) {
		const child = sobjects.childRelationship(place.parent, place.object, file);
		if (!child) {
			return undefined;
		}

		current = child.object;
	}

	for (const [i, name] of place.path.entries()) {
		const field = sobjects.field(current, name, file);
		if (!field) {
			return undefined;
		}

		if (i === place.segment) {
			return { object: current, field };
		}

		current = sobjects.target(field, file);
	}

	return undefined;
}

/**
 * Fields declared in an object's file: the one a field metadata file holds,
 * or in a describe class, the one whose name is at the offset.
 */
function fieldSymbolsIn(
	sobjects: SObjectIndex,
	file: string,
	offset: number,
): SemanticSymbol[] {
	const objectName =
		/\/objects\/([^/]+)\//.exec(file)?.[1] ?? /([^/]+)\.cls$/.exec(file)?.[1];
	if (!objectName) {
		return [];
	}

	return [...(sobjects.object(objectName, file)?.fields.values() ?? [])]
		.filter(
			(field) =>
				field.file === file &&
				// A describe class holds many fields, a metadata file one.
				(!isDescribeFile(file) ||
					(field.offset <= offset &&
						offset <= field.offset + (field.nameLength ?? field.name.length))),
		)
		.map(fieldSymbol);
}

/** The declaration an Apex reference resolves to; empty for any other kind. */
export function toSymbol(
	sobjects: SObjectIndex,
	reference: ApexReference,
): SemanticSymbol[] {
	switch (reference.kind) {
		case "type":
			return [{ kind: "type", owner: reference.target }];
		case "member":
			return [
				{ kind: "member", owner: reference.owner, member: reference.member },
			];
		case "sobjectField": {
			const { object, field } = reference;
			const found =
				sobjects.field(object.type, field, object.file) ??
				// A child relationship is the lookup another object declares.
				sobjects.childRelationship(object.type, field, object.file)?.field;
			return found ? [fieldSymbol(found)] : [];
		}
		default:
			return [];
	}
}

/** The `@api` member an attribute of a component's tag sets. */
function apiOf(
	lwc: LwcIndex,
	module: string,
	attribute: string,
	project: SalesforceProject,
): SemanticSymbol[] {
	const property = propertyOfAttribute(attribute);
	const component = lwc.components(project).get(module);
	if (property === undefined || component === undefined) {
		return [];
	}

	return (lwc.entry(component)?.api ?? [])
		.filter((api) => api.name === property)
		.map((api) => ({
			kind: "api",
			span: { file: component, offset: api.offset, length: api.length },
			...(api.declaration ? { declaration: api.declaration } : {}),
			name: api.name,
			component,
		}));
}

/** Definitions a use names, from where it is written. */
function namedOf(
	named: NamedIndex,
	use: NamedUse,
	file: string,
): SemanticSymbol[] {
	return named
		.resolve(use.kind, use.namespace, use.name, file)
		.map(namedSymbol);
}

/** `Label` in Apex is the platform's unless the workspace declares a type of that name. */
export function labelIsPlatform(apex: ApexIndex, file: string): boolean {
	return apex.resolveType("Label", file).length === 0;
}

/** Whether a range covers an offset, either end included. */
const covers = (use: { offset: number; length: number }, offset: number) =>
	use.offset <= offset && offset <= use.offset + use.length;

/** The import at an offset, or the one whose default binding is named there. */
export function importAt(
	imports: ReadonlyArray<LwcImport>,
	text: string,
	offset: number,
): LwcImport | undefined {
	for (const item of imports) {
		if (item.offset <= offset && offset <= item.offset + item.module.length) {
			return item;
		}
	}

	// `object.load` is a property that merely shares the binding's name.
	const before = text.slice(Math.max(0, offset - 100), offset);
	if (/\.\s*[\w$]*$/.test(before)) {
		return undefined;
	}

	const word = wordAt(text, offset);
	return imports.find((item) => item.local === word);
}

/** A `@salesforce/...` or `c/...` module name in quotes around an offset. */
function moduleStringAt(text: string, offset: number): string | undefined {
	const windowStart = Math.max(0, offset - MODULE_STRING_SEARCH_LIMIT);
	for (const match of text
		.slice(windowStart, offset + MODULE_STRING_SEARCH_LIMIT)
		.matchAll(/(["'])((?:@salesforce|c)\/[^"'\n]+)\1/g)) {
		// After the opening quote.
		const moduleStart = windowStart + match.index + 1;
		if (moduleStart <= offset && offset <= moduleStart + match[2].length) {
			return match[2];
		}
	}

	return undefined;
}

/**
 * The identifier around an offset, which may be empty. Only 100 characters on
 * each side of the offset are searched, so a longer identifier is truncated.
 */
function wordAt(text: string, offset: number): string {
	const before = /[\w$]*$/.exec(text.slice(Math.max(0, offset - 100), offset));
	const after = /^[\w$]*/.exec(text.slice(offset, offset + 100));
	return `${before?.[0] ?? ""}${after?.[0] ?? ""}`;
}
