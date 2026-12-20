import {
	type ApexMember,
	type ApexType,
	type ApexTypeResolution,
	type ApexTypeResolver,
	generateTypings,
	normalizePath,
	type SalesforceProject,
	type TypingMethod,
} from "@tatzeroko/core";
import type { DeclarationMember, DeclarationType } from "@tatzeroko/native";
import type { WorkspaceContext } from "./types";

const rustImportableMethods = (
	state: WorkspaceContext["state"],
	ownersByFile: Map<string, string>,
):
	| ((project: SalesforceProject) => ReadonlyArray<TypingMethod>)
	| undefined => {
	const rustWorkspace = state.rustSemantic?.workspace;
	if (!rustWorkspace) {
		return undefined;
	}
	return (project) =>
		rustWorkspace.importableMethods(project.root).map((projected) => {
			ownersByFile.set(
				normalizePath(projected.owner.file),
				projected.owner.name,
			);
			return {
				module: projected.module,
				file: projected.owner.file,
				method: apexMember(projected.method),
			};
		});
};

const rustTypeResolver = (
	state: WorkspaceContext["state"],
	ownersByFile: ReadonlyMap<string, string>,
): ApexTypeResolver | undefined => {
	const rustWorkspace = state.rustSemantic?.workspace;
	if (!rustWorkspace) {
		return undefined;
	}
	const types = new Map<string, ApexType>();
	return (apexType, fromFile) => {
		let resolved: ReturnType<typeof rustWorkspace.resolveDeclarationTypes>;
		try {
			const file = normalizePath(fromFile);
			resolved = rustWorkspace.resolveDeclarationTypes(file, apexType);
			if (resolved.length === 0 && !apexType.includes(".")) {
				const owner =
					ownersByFile.get(file) ??
					file.slice(file.lastIndexOf("/") + 1).replace(/\.cls$/i, "");
				if (owner) {
					resolved = rustWorkspace.resolveDeclarationTypes(
						file,
						`${owner}.${apexType}`,
					);
				}
			}
		} catch {
			return undefined;
		}

		return resolved.map((declaration): ApexTypeResolution => {
			const key = `${declaration.declaration.file}:${declaration.declaration.qualifiedName.join(".")}`;
			let type = types.get(key);
			if (!type) {
				type = toApexType(
					declaration.declaration,
					ownersByFile.get(normalizePath(declaration.declaration.file)),
				);
				types.set(key, type);
			}
			return {
				file: declaration.declaration.file,
				type,
				visibility: declaration.visibility,
			};
		});
	};
};

const apexMember = (member: DeclarationMember): ApexMember => ({
	kind: member.kind,
	name: member.name,
	type: member.type ?? "",
	params: member.params,
	modifiers: member.modifiers,
	annotations: member.annotations.map(({ name, args }) => ({ name, args })),
	offset: member.offset,
	...(member.exposed
		? {
				exposed: {
					line: member.exposed.line,
					column: member.exposed.column,
					...(member.exposed.docText
						? { docText: member.exposed.docText }
						: {}),
				},
			}
		: {}),
});

const toApexType = (
	declaration: DeclarationType,
	ownerName?: string,
): ApexType => ({
	kind: declaration.kind,
	name: declaration.name,
	outer:
		declaration.qualifiedName.length > 1
			? (ownerName ?? declaration.qualifiedName.at(-2))
			: undefined,
	modifiers: declaration.modifiers,
	annotations: [],
	superTypes: declaration.superTypes,
	members: declaration.members.map(apexMember),
	offset: 0,
	end: 0,
});

/**
 * Generates declarations for every project and publishes them, unless they
 * are identical to the last published declarations.
 */
export const publishTypings = ({ options, state }: WorkspaceContext): void => {
	if (state.isDisposed) {
		return;
	}

	const { model, apex, lwc, sobjects, named } = state.workspace;
	const started = performance.now();
	if (state.rustSemantic) {
		state.rustSemantic.typingCalls += 1;
	}
	const ownersByFile = new Map<string, string>();
	const apexMethods = rustImportableMethods(state, ownersByFile);
	const apexTypeResolver = rustTypeResolver(state, ownersByFile);
	const projects = model.projects.map((project) =>
		generateTypings(
			{
				model,
				...(state.rustSemantic?.workspace ? {} : { index: apex }),
				lwc,
				sobjects,
				named,
				...(apexMethods ? { apexMethods } : {}),
				...(apexTypeResolver ? { apexTypeResolver } : {}),
			},
			project,
		),
	);

	const projectsJson = JSON.stringify(projects);
	if (state.rustSemantic) {
		state.rustSemantic.typingMilliseconds += performance.now() - started;
	}
	if (projectsJson === state.publishedJson) {
		return;
	}

	state.publishedJson = projectsJson;
	state.typings = projects;
	options.onTypings(projects);
};
