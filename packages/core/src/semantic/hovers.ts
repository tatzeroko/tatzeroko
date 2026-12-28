import { propertyOfAttribute } from "../lwc/facts";
import { attributeOfProperty } from "../lwc/template-completion";
import { apiDeclaration } from "../lwc/template-hover";
import type { SObjectField, SObjectIndex } from "../metadata/sobject-index";
import { fieldKind } from "../typings/generate";
import { isApexFile } from "../workspace/scan";
import { symbolsAt } from "./resolution";
import type { ReadText, WorkspaceIndexes } from "./types";

/** Answers `HostWorkspace.templateHover` for a normalised path. */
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
	if (symbol.kind === "loop") {
		return `\`${symbol.local.name}\` — LWC \`${symbol.local.directive}\` binding`;
	}
	if (symbol.kind === "member") {
		const script = await readText(symbol.file);
		if (!script) {
			return undefined;
		}
		const start = script.lastIndexOf("\n", symbol.offset) + 1;
		const end = script.indexOf("\n", symbol.offset);
		const line = script.slice(start, end < 0 ? script.length : end).trim();
		return `\`\`\`js\n${line}\n\`\`\``;
	}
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

/** Answers `HostWorkspace.apexHover` for a normalised path. */
export function apexHoverAt(
	indexes: WorkspaceIndexes,
	file: string,
	text: string,
	offset: number,
): string | undefined {
	const { sobjects, named } = indexes;
	const found = isApexFile(file)
		? indexes.apex?.namesAt(file, text, offset)
		: undefined;
	if (!found) {
		return undefined;
	}

	if (found.label) {
		const { namespace, name } = found.label;
		const definitions = named.resolve("label", namespace, name, file);
		if (definitions.length !== 1) {
			return undefined;
		}

		const [definition] = definitions;
		const code = `\`\`\`apex\nString Label.${definition.name}\n\`\`\``;
		return definition.value === undefined
			? code
			: `${code}\n${definition.value}`;
	}

	const [name, ...others] = found.names;
	if (others.length > 0) {
		return undefined;
	}
	switch (name?.kind) {
		case "object": {
			const view = sobjects.object(name.name, file);
			return view?.file || view?.declaration
				? `\`${view.name}\`: object`
				: undefined;
		}
		case "relationship":
			return relationshipHover(sobjects, name.parent, name.relationship, file);
		case "field": {
			const field = sobjects.field(name.object, name.field, name.file);
			if (!field) {
				// A child relationship that no field of the object declares.
				return relationshipHover(sobjects, name.object, name.field, name.file);
			}
			// Outside queries, Salesforce's server describes workspace fields; a
			// field only an org snapshot gives is described here, with where it
			// came from.
			return found.isSoql || field.origin
				? fieldHover(name.object, field)
				: undefined;
		}
		default:
			return undefined;
	}
}

/** Which records a child relationship of an object holds. */
function relationshipHover(
	sobjects: SObjectIndex,
	parent: string,
	relationship: string,
	file: string,
): string | undefined {
	const child = sobjects.childRelationship(parent, relationship, file);
	return child
		? `\`${relationship}\`: \`${child.object}\` records whose \`${child.field.name}\` is this \`${parent}\``
		: undefined;
}
