import {
	generateTypings,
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
	const projects = model.projects.map((project) =>
		generateTypings(
			{
				model,
				index: apex,
				lwc,
				sobjects,
				named,
				...(apexMethods ? { apexMethods } : {}),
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
