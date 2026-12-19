import {
	type ApexTypeResolver,
	generateTypings,
	normalizePath,
	type SalesforceProject,
	type TypingMethod,
} from "@tatzeroko/core";
import type { WorkspaceContext } from "./types";

const rustImportableMethods = (
	state: WorkspaceContext["state"],
	index: WorkspaceContext["state"]["workspace"]["apex"],
):
	| ((project: SalesforceProject) => ReadonlyArray<TypingMethod>)
	| undefined => {
	const rustWorkspace = state.rustSemantic?.workspace;
	if (!rustWorkspace) {
		return undefined;
	}
	return (project) =>
		rustWorkspace.importableMethods(project.root).flatMap((projected) => {
			const indexed = index
				.typesIn(projected.owner.file)
				.find(
					(candidate) =>
						candidate.type.name === projected.owner.name &&
						candidate.type.outer === undefined,
				);
			const method = indexed?.type.members.find(
				(candidate) =>
					candidate.kind === "method" &&
					candidate.name === projected.method.name &&
					candidate.type === projected.method.type &&
					candidate.params.length === projected.method.params.length &&
					candidate.params.every(
						(parameter, position) =>
							parameter.name === projected.method.params[position]?.name &&
							parameter.type === projected.method.params[position]?.type,
					),
			);
			return indexed && method
				? [{ module: projected.module, file: indexed.file, method }]
				: [];
		});
};

const rustTypeResolver = (
	state: WorkspaceContext["state"],
	index: WorkspaceContext["state"]["workspace"]["apex"],
): ApexTypeResolver | undefined => {
	const rustWorkspace = state.rustSemantic?.workspace;
	if (!rustWorkspace) {
		return undefined;
	}
	return (apexType, fromFile) => {
		let resolved: ReturnType<typeof rustWorkspace.resolveDeclarationTypes>;
		try {
			resolved = rustWorkspace.resolveDeclarationTypes(
				normalizePath(fromFile),
				apexType,
			);
		} catch {
			return undefined;
		}

		const result: ReturnType<NonNullable<ApexTypeResolver>> = [];
		for (const declaration of resolved) {
			const qualifiedName = declaration.declaration.qualifiedName.map((part) =>
				part.toLowerCase(),
			);
			const indexed = index
				.typesIn(declaration.declaration.file)
				.find((candidate) => {
					const candidateName = [candidate.type.outer, candidate.type.name]
						.filter((part): part is string => part !== undefined)
						.map((part) => part.toLowerCase());
					return (
						candidateName.length === qualifiedName.length &&
						candidateName.every(
							(part, position) => part === qualifiedName[position],
						)
					);
				});
			if (!indexed) {
				return undefined;
			}
			result.push({ ...indexed, visibility: declaration.visibility });
		}
		return result;
	};
};

/**
 * Generates declarations for every project and publishes them, unless they
 * are identical to the last published declarations.
 */
export const publishTypings = ({ options, state }: WorkspaceContext): void => {
	if (state.isDisposed) {
		return;
	}

	const { model, apex, lwc, sobjects, named } = state.workspace;
	const apexMethods = rustImportableMethods(state, apex);
	const apexTypeResolver = rustTypeResolver(state, apex);
	const projects = model.projects.map((project) =>
		generateTypings(
			{
				model,
				index: apex,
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
	if (projectsJson === state.publishedJson) {
		return;
	}

	state.publishedJson = projectsJson;
	state.typings = projects;
	options.onTypings(projects);
};
