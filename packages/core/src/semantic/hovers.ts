import { type SoqlAnswer, soqlAt } from "../index/soql";
import { propertyOfAttribute } from "../lwc/facts";
import { attributeOfProperty } from "../lwc/template-completion";
import { apiDeclaration } from "../lwc/template-hover";
import type { SObjectField } from "../metadata/sobject-index";
import { fieldKind } from "../typings/generate";
import { isApexFile } from "../workspace/scan";
import {
	apexSymbolsOutsideSoql,
	createResolver,
	soqlField,
	symbolsAt,
} from "./resolution";
import type { ReadText, WorkspaceIndexes } from "./types";

/** Answers `SemanticWorkspace.templateHover` for a normalised path. */
export async function templateHoverAt(
	indexes: WorkspaceIndexes,
	file: string,
	text: string,
	offset: number,
	readText: ReadText,
): Promise<string | undefined> {
	if (!file.endsWith(".html")) {
		return undefined;
	}

	const { lwc } = indexes;
	const project = indexes.model.projectOf(file);
	const symbols = symbolsAt(indexes, file, text, offset);
	if (!project || symbols.length !== 1) {
		return undefined;
	}

	const [symbol] = symbols;
	if (symbol.kind === "component") {
		const module = [...lwc.components(project)].find(
			([, script]) => script === symbol.file,
		)?.[0];
		if (!module) {
			return undefined;
		}

		const [namespace, name] = module.split("/");
		const tag = `${namespace}-${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
		const attributes = [
			...new Set(
				(lwc.entry(symbol.file)?.api ?? [])
					.map(({ name }) => attributeOfProperty(name))
					.filter((name) => propertyOfAttribute(name) !== undefined),
			),
		].sort();
		const attributeList =
			attributes.length > 0
				? `\n\nAttributes: ${attributes.map((attribute) => `\`${attribute}\``).join(", ")}`
				: "";
		return `\`\`\`html\n<${tag}>\n\`\`\`\nLightning web component \`${module}\`${attributeList}`;
	}

	if (symbol.kind === "api") {
		const script = await readText(symbol.component);
		const found = script && apiDeclaration(script, symbol.span.offset);
		if (!found) {
			return undefined;
		}

		const code = `\`\`\`js\n${found.declaration}\n\`\`\``;
		return found.documentation ? `${code}\n${found.documentation}` : code;
	}

	return undefined;
}

/** A field's name and kind, and the org snapshot it came from, if any. */
function fieldHover(object: string, field: SObjectField): string {
	const line = `\`${object}.${field.name}\`: ${fieldKind(field)}`;
	const { origin } = field;
	if (!origin) {
		return line;
	}
	const notes = [
		origin.isComplete ? "" : "incomplete",
		origin.lastError ? `last sync failed (${origin.lastError})` : "",
	].filter(Boolean);
	const status = notes.length > 0 ? ` (${notes.join("; ")})` : "";
	return `${line}\n\nFrom the schema org \`${origin.orgId}\` showed user \`${origin.userId}\`, captured ${origin.capturedAt}${status}.`;
}

/** Answers `SemanticWorkspace.apexHover` for a normalised path. */
export function apexHoverAt(
	indexes: WorkspaceIndexes,
	file: string,
	text: string,
	offset: number,
	soql?: SoqlAnswer,
): string | undefined {
	if (!isApexFile(file)) {
		return undefined;
	}

	const { sobjects } = indexes;
	// One resolver, so the file is lexed once, and SOQL is looked for once.
	const resolver = createResolver(indexes, file, text);
	const place = soql
		? soql.place
		: soqlAt(text, offset, resolver.tokens, resolver.pairs);
	if (place) {
		if (place.kind === "other") {
			return undefined;
		}

		if (place.kind === "object") {
			const view = sobjects.object(place.object, file);
			return view?.file || view?.declaration
				? `\`${view.name}\`: object`
				: undefined;
		}

		if (place.kind === "relationship") {
			const child = sobjects.childRelationship(
				place.parent,
				place.relationship,
				file,
			);
			return child
				? `\`${place.relationship}\`: \`${child.object}\` records whose \`${child.field.name}\` is this \`${place.parent}\``
				: undefined;
		}

		const found = soqlField(sobjects, place, file);
		return found ? fieldHover(found.object, found.field) : undefined;
	}

	// Salesforce's server describes workspace fields; a field only an org
	// snapshot gives is described here, with where it came from. A child
	// relationship no field of the object declares is described likewise.
	const [reference, ...others] = resolver.at(offset).references;
	if (reference?.kind === "sobjectField" && others.length === 0) {
		const { object, field: name } = reference;
		const field = sobjects.field(object.type, name, file);
		if (field) {
			return field.origin ? fieldHover(object.type, field) : undefined;
		}
		const child = sobjects.childRelationship(object.type, name, file);
		return child
			? `\`${name}\`: \`${child.object}\` records whose \`${child.field.name}\` is this \`${object.type}\``
			: undefined;
	}

	const symbols = apexSymbolsOutsideSoql(indexes, file, offset, resolver);
	const [symbol] = symbols;
	if (
		symbols.length !== 1 ||
		symbol.kind !== "named" ||
		symbol.definition.kind !== "label"
	) {
		return undefined;
	}

	const code = `\`\`\`apex\nString Label.${symbol.definition.name}\n\`\`\``;
	const { value } = symbol.definition;
	return value === undefined ? code : `${code}\n${value}`;
}
