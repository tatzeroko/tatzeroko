import {
	type ApexCompletion,
	completeInTemplate,
	isApexFile,
	lwcImports,
	normalizePath,
	type SemanticWorkspace,
	type SignatureHelp,
	type SoqlAnswer,
	type Span,
	type TemplateCompletion,
} from "@tatzeroko/core";
import { readText } from "./indexing";
import { callRust } from "./rust-semantic";
import type {
	ScriptSignature,
	WorkspaceContext,
	WorkspaceState,
} from "./types";

/** Shape references are written `_.Name`; hovers name the shape itself. */
const SHAPE_PREFIX_PATTERN = /\b_\./g;

export const definitions = (
	state: WorkspaceState,
	file: string,
	text: string,
	offset: number,
	soql?: SoqlAnswer,
): Span[] => {
	if (state.rustSemantic?.workspace && isApexFile(file)) {
		const place = soql?.place;
		if (place) {
			const resolution = callRust(state, (workspace) =>
				workspace.resolveSoqlPlaceAt(file, place),
			);
			return resolution?.definition
				? [{ ...resolution.definition, length: 0 }]
				: [];
		}
		const definition = callRust(state, (workspace) =>
			workspace.definitionAt(file, offset),
		);
		return definition
			? [{ ...definition, length: 0 }]
			: state.workspace.definitions(file, text, offset, soql);
	}
	return state.workspace.definitions(file, text, offset, soql);
};

export const references = async (
	context: WorkspaceContext,
	file: string,
	text: string,
	offset: number,
	soql?: SoqlAnswer,
	read: (file: string) => Promise<string | undefined> = (path) =>
		readText(context, path),
): Promise<ReadonlyArray<Span>> => {
	if (context.state.rustSemantic?.workspace && isApexFile(file)) {
		const declarationPosition = /^\w+\s*\{/.test(text.slice(offset));
		if (declarationPosition) {
			const report = await context.state.workspace.references(
				file,
				text,
				offset,
				read,
				soql,
			);
			return report.references;
		}
		const references = callRust(context.state, (workspace) =>
			workspace.referencesAt(file, offset, true),
		);
		const sourceReferences =
			references?.map(({ length, ...location }) => ({
				...location,
				length,
			})) ?? [];
		const report = await context.state.workspace.references(
			file,
			text,
			offset,
			read,
			soql,
		);
		const all = [
			...sourceReferences,
			...report.references,
			...rustApexLwcUses(context.state, file, offset),
		];
		const seen = new Set<string>();
		return all.filter((reference) => {
			const key = `${reference.file}:${reference.offset}:${reference.length}`;
			return !seen.has(key) && seen.add(key);
		});
	}
	const report = await context.state.workspace.references(
		file,
		text,
		offset,
		read,
		soql,
	);
	return report.references;
};

/**
 * Keeps LWC cross-language references in the TypeScript host while taking the
 * Apex method identity and importable modules from Rust. This avoids invoking
 * the legacy Apex reference resolver just to discover module imports.
 */
const rustApexLwcUses = (
	state: WorkspaceState,
	file: string,
	offset: number,
): ReadonlyArray<Span> => {
	const rustWorkspace = state.rustSemantic?.workspace;
	if (!rustWorkspace) {
		return [];
	}
	const definition = callRust(state, (workspace) =>
		workspace.definitionAt(file, offset),
	);
	const targetFile = definition?.file ?? normalizePath(file);
	const targetOffset = definition?.offset;
	const isTargetMethod = (
		owner: { readonly file: string },
		method: { readonly name: string; readonly offset: number },
	): boolean =>
		owner.file === targetFile &&
		(targetOffset === undefined
			? method.offset <= offset && offset <= method.offset + method.name.length
			: method.offset === targetOffset);

	const modulesByProject = new Map<string, Set<string>>();
	for (const project of state.workspace.model.projects) {
		const modules = new Set(
			(
				callRust(state, (workspace) =>
					workspace.importableMethods(project.root),
				) ?? []
			)
				.filter(({ owner, method }) => isTargetMethod(owner, method))
				.map(({ module }) => module.toLowerCase()),
		);
		if (modules.size > 0) {
			modulesByProject.set(project.root, modules);
		}
	}
	return state.workspace.lwc.uses(
		(module, project) =>
			modulesByProject.get(project.root)?.has(module.toLowerCase()) === true,
	);
};

export const signatureHelp = (
	state: WorkspaceState,
	file: string,
	text: string,
	offset: number,
	syntax?: Parameters<SemanticWorkspace["signatureHelp"]>[3],
): SignatureHelp | undefined => {
	if (!state.rustSemantic?.workspace || !isApexFile(file)) {
		return state.workspace.signatureHelp(file, text, offset, syntax);
	}
	const help = callRust(state, (workspace) =>
		workspace.signatureHelp(file, text, offset),
	);
	return help
		? {
				signatures: help.signatures.map((signature) => ({
					label: signature.label,
					parameters: signature.parameters,
					file: signature.declaration.file,
					offset: signature.declaration.offset,
				})),
				activeSignature: help.activeSignature,
				activeParameter: help.activeParameter,
			}
		: undefined;
};

export const apexCompletion = (
	state: WorkspaceState,
	file: string,
	text: string,
	offset: number,
	syntax?: Parameters<SemanticWorkspace["apexCompletion"]>[3],
): ApexCompletion | undefined => {
	if (!state.rustSemantic?.workspace || !isApexFile(file)) {
		return state.workspace.apexCompletion(file, text, offset, syntax);
	}
	const completion = callRust(state, (workspace) =>
		workspace.completionAt(file, text, offset),
	);
	if (!completion) {
		if (/\bnew\s+[A-Za-z_][\w.]*\s*\([^)]*$/.test(text.slice(0, offset))) {
			return {
				context: "apex-member",
				replace: { offset, length: 0 },
				items: [],
			};
		}
		return state.workspace.apexCompletion(file, text, offset, syntax);
	}
	if (
		completion.context !== "constructor-field" &&
		/\bnew\s+[A-Za-z_][\w.]*\s*\([^)]*$/.test(text.slice(0, offset))
	) {
		return {
			context: "constructor-field",
			replace: { offset, length: 0 },
			items: [],
		};
	}
	const context: ApexCompletion["context"] =
		completion.context === "source-member" ? "apex-member" : completion.context;
	const result: ApexCompletion = {
		context,
		replace: {
			offset: completion.replace[0],
			length: completion.replace[1] - completion.replace[0],
		},
		items: completion.items.map((item) => ({
			label: item.label,
			kind:
				item.kind === "property"
					? "field"
					: item.kind === "constructor"
						? "method"
						: item.kind === "enum"
							? "enumValue"
							: item.kind,
		})),
		...(completion.unresolved ? { unresolved: completion.unresolved } : {}),
	};
	if (context !== "apex-member") {
		return result;
	}
	const suffix = /^[A-Za-z_]\w*/.exec(text.slice(offset))?.[0] ?? "";
	const hostText =
		suffix.length > 0
			? text.slice(0, offset) + text.slice(offset + suffix.length)
			: text;
	const host = state.workspace.apexCompletion(file, hostText, offset, syntax);
	if (!host) {
		return result;
	}
	const items = new Map(result.items.map((item) => [item.label, item]));
	for (const item of host.items) {
		items.set(item.label, item);
	}
	return { ...result, items: [...items.values()] };
};

export const apexHover = (
	state: WorkspaceState,
	file: string,
	text: string,
	offset: number,
	soql?: SoqlAnswer,
): string | undefined => {
	if (!state.rustSemantic?.workspace || !isApexFile(file)) {
		return state.workspace.apexHover(file, text, offset, soql);
	}
	const place = soql?.place;
	if (place) {
		return callRust(
			state,
			(workspace) => workspace.resolveSoqlPlaceAt(file, place)?.hover,
		);
	}
	return callRust(
		state,
		(workspace) => workspace.sourceHoverAt(file, offset)?.contents,
	);
};

export const templateCompletion = (
	state: WorkspaceState,
	file: string,
	text: string,
	offset: number,
): TemplateCompletion | undefined => {
	const { lwc, model } = state.workspace;
	return completeInTemplate(lwc, model, file, text, offset);
};

export const templateHover = (
	context: WorkspaceContext,
	file: string,
	text: string,
	offset: number,
): Promise<string | undefined> =>
	context.state.workspace.templateHover(file, text, offset, (path) =>
		readText(context, path),
	);

/**
 * What a script's import refers to, for hovers TypeScript cannot give: the
 * declaration of an Apex method, or a label's or field's type and text.
 *
 * Read from what core records while it generates the declarations, so it
 * agrees with what TypeScript is told and does not parse their text.
 */
export const describeScriptImport = (
	state: WorkspaceState,
	file: string,
	text: string,
	offset: number,
): ScriptSignature | undefined => {
	const { workspace } = state;

	const module = workspace.moduleAt(file, text, offset);
	const projectRoot = workspace.model.projectOf(file)?.root;
	const typings = state.typings.find(({ root }) => root === projectRoot);
	if (!module || !typings) {
		return undefined;
	}

	const declaration = typings.declarations[module];
	if (!declaration) {
		return undefined;
	}

	if (declaration.kind === "method") {
		return {
			signature: declaration.signature.replace(SHAPE_PREFIX_PATTERN, ""),
		};
	}

	const localName =
		lwcImports(text).find((entry) => entry.module === module)?.local ??
		"default";

	return {
		signature: `const ${localName}: ${declaration.type}`,
		...(declaration.documentation
			? { documentation: declaration.documentation }
			: {}),
	};
};

/** True when both files belong to the same Salesforce project. */
export const sameProject = (
	state: WorkspaceState,
	sourceFile: string,
	targetFile: string,
): boolean => {
	const { model } = state.workspace;
	return model.projectOf(sourceFile) === model.projectOf(targetFile);
};

/**
 * True when the package of `sourceFile` declares a dependency on the package
 * of `targetFile`, so the org compiles one against the other.
 */
export const declaresDependency = (
	state: WorkspaceState,
	sourceFile: string,
	targetFile: string,
): boolean => {
	const { model } = state.workspace;
	const sourceUnit = model.unitOf(normalizePath(sourceFile));
	const targetUnit = model.unitOf(normalizePath(targetFile));

	if (sourceUnit === undefined || targetUnit === undefined) {
		return false;
	}

	return model.visibility(sourceUnit, targetUnit) === "declared";
};
