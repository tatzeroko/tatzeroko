import { isDeepStrictEqual } from "node:util";
import { generateTypings } from "@tatzeroko/core";
import type { WorkspaceContext } from "./types";

/**
 * Generates declarations for every project and publishes them, unless they
 * are identical to the last published declarations.
 */
export const publishTypings = ({ options, state }: WorkspaceContext): void => {
	if (state.isDisposed) {
		return;
	}

	const { model, apex, lwc, sobjects, named } = state.workspace;
	const projects = model.projects.map((project) =>
		generateTypings(
			{ model, apex, lwc, sobjects, named },
			project,
			state.typingsCache,
		),
	);

	// Compared in place: a serialised copy of every declaration would be
	// allocated on each publish and held until the next.
	if (state.hasPublished && isDeepStrictEqual(projects, state.typings)) {
		return;
	}

	state.hasPublished = true;
	state.typings = projects;
	options.onTypings(projects);
};
