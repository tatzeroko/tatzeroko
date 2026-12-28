import type { ApexLabelUse, ApexName } from "../apex/engine";
import { type LwcImport, propertyOfAttribute } from "../lwc/facts";
import { LwcIndex } from "../lwc/lwc-index";
import { templateNameAt } from "../lwc/template-locals";
import { parseLinkTarget } from "../metadata/link-target";
import { metadataKind, metadataLinks } from "../metadata/links";
import {
	type NamedUse,
	namedKindOf,
	namedModule,
	namedUsesInMarkup,
} from "../metadata/named";
import { NamedIndex } from "../metadata/named-index";
import {
	isDescribeFile,
	isSObjectFile,
	type SObjectIndex,
} from "../metadata/sobject-index";
import { APEX_MODULE, SCHEMA_MODULE } from "../typings/generate";
import type { SalesforceProject } from "../workspace/model";
import { isApexFile, isLwcFile } from "../workspace/scan";
import {
	apexSymbol,
	fieldSymbol,
	namedSymbol,
	objectSymbols,
	type SemanticSymbol,
} from "./symbols";
import type { WorkspaceIndexes } from "./types";

/** How far around an offset a quoted module name is looked for. */
const MODULE_STRING_SEARCH_LIMIT = 200;

/**
 * Declarations the name at an offset stands for, decided by the kind of
 * file: named metadata, a describe class, Apex, then files of a project
 * (markup names, metadata links, an object's own file, field metadata, test
 * strings, and a component's tags, `@api` members and imports). Several
 * when the name is ambiguous; empty when it is unresolved.
 *
 * All the symbols returned are of one kind: each branch answers one kind of
 * declaration, and what the Apex engine finds at an offset is types only,
 * members only or one SObject field. `referencesAt` relies on this when it
 * answers every symbol by the first one's kind.
 *
 * `text` may be unsaved, so for named-metadata and LWC files a throwaway
 * index is built from `text` instead of reading the shared one.
 */
export function symbolsAt(
	indexes: WorkspaceIndexes,
	file: string,
	text: string,
	offset: number,
): SemanticSymbol[] {
	const { model, sobjects, named, apex } = indexes;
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
		const found = apex?.namesAt(file, text, offset);
		if (found?.label) {
			return namedOf(named, labelUse(found.label), file);
		}
		return (found?.names ?? []).flatMap((name) =>
			apexNameSymbols(sobjects, name, file),
		);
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

	// A bundle may keep templates in subfolders, which `render` chooses between.
	const isSubTemplate =
		indexes.lwcTemplateNavigation && /\/lwc\/[^/]+\/.+\.html$/.test(file);
	if (!isLwcFile(file) && !isSubTemplate) {
		// A module name in a string, as Jest tests mock them.
		const quoted = moduleStringAt(text, offset);
		return quoted ? moduleSymbols(indexes, quoted, project) : [];
	}

	// Facts of the text asked about, which may be unsaved.
	const index = new LwcIndex(model, indexes.lwcTemplateNavigation);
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

	if (file.endsWith(".html") && indexes.lwcTemplateNavigation) {
		return templateSymbols(indexes.lwc, file, text, offset);
	}
	const found = importAt(imports, text, offset);
	return found ? moduleSymbols(indexes, found.module, project) : [];
}

/**
 * A loop binding of the template, or the member of its component's class that
 * a simple expression starts with. A public member is its `@api` symbol.
 */
function templateSymbols(
	lwc: LwcIndex,
	file: string,
	text: string,
	offset: number,
): SemanticSymbol[] {
	const found = templateNameAt(text, offset);
	if (!found) {
		return [];
	}
	if ("local" in found) {
		return [{ kind: "loop", file, local: found.local }];
	}

	const { name, uses } = found.member;
	// A template anywhere in `lwc/name/` renders `lwc/name/name`; two such
	// scripts decide nothing.
	const bundle = /^(.*\/lwc\/([^/]+)\/).+\.html$/.exec(file);
	const scripts = bundle
		? ["js", "ts"]
				.map((extension) => `${bundle[1]}${bundle[2]}.${extension}`)
				.filter((script) => lwc.entry(script))
		: [];
	if (scripts.length !== 1) {
		return [];
	}
	const [script] = scripts;
	const api = lwc.entry(script)?.api.find((member) => member.name === name);
	if (api) {
		return [
			{
				kind: "api",
				span: { file: script, offset: api.offset, length: api.length },
				name,
				component: script,
				templateUses: { file, offsets: uses },
			},
		];
	}
	const member = lwc.entry(script)?.members.find((m) => m.name === name);
	return member
		? [
				{
					kind: "member",
					file: script,
					offset: member.offset,
					name,
					template: file,
					uses,
				},
			]
		: [];
}

/** A label the Apex engine found, as a use of named metadata. */
export const labelUse = ({
	namespace,
	name,
	offset,
	isCertain,
}: ApexLabelUse): NamedUse => ({
	kind: "label",
	...(namespace !== undefined ? { namespace } : {}),
	name,
	offset,
	length: name.length,
	certain: isCertain,
});

/**
 * The declarations a name in an Apex file stands for: the workspace's own, or
 * the metadata that declares an object, a field or a relationship.
 */
export function apexNameSymbols(
	sobjects: SObjectIndex,
	name: ApexName,
	file: string,
): SemanticSymbol[] {
	switch (name.kind) {
		case "declared":
			return [apexSymbol(name)];
		case "field": {
			const found =
				sobjects.field(name.object, name.field, name.file) ??
				// A child relationship is the lookup another object declares.
				sobjects.childRelationship(name.object, name.field, name.file)?.field;
			return found ? [fieldSymbol(found)] : [];
		}
		case "object": {
			const view = sobjects.object(name.name, file);
			return view ? objectSymbols(view) : [];
		}
		case "relationship": {
			const child = sobjects.childRelationship(
				name.parent,
				name.relationship,
				file,
			);
			return child ? [fieldSymbol(child.field)] : [];
		}
	}
}

/**
 * What a name in metadata or markup stands for, where its format says so
 * (a controller, an Apex action, a record's field). Undefined when no such
 * name is at the offset; names a format leaves open, such as formula
 * operands, are not followed.
 */
function linkSymbols(
	indexes: WorkspaceIndexes,
	file: string,
	text: string,
	offset: number,
	project: SalesforceProject,
): SemanticSymbol[] | undefined {
	const { model, apex, lwc, sobjects } = indexes;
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
	const lastDot = name.lastIndexOf(".");
	switch (kind) {
		case "class":
			return (apex?.typesNamed(name, file) ?? [])
				.filter((type) => !type.isInner)
				.map(apexSymbol);
		case "method":
			// With a namespace, the name is a module's: resolved as an import of it.
			if (name.indexOf(".") !== lastDot) {
				return moduleSymbols(indexes, `${APEX_MODULE}${name}`, project);
			}
			return (
				apex?.methodsNamed(
					name.slice(0, lastDot),
					name.slice(lastDot + 1),
					file,
				) ?? []
			).map(apexSymbol);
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
	{ apex, lwc, sobjects, named }: WorkspaceIndexes,
	module: string,
	project: SalesforceProject,
): SemanticSymbol[] {
	if (module.startsWith(APEX_MODULE)) {
		const found = apex
			?.importableMethods(project.root)
			.find((item) => item.module.toLowerCase() === module.toLowerCase());
		return found ? [apexSymbol(found.declared)] : [];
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
