import {
	isApexFile,
	type SalesforceProject,
	type WorkspaceModel,
} from "@tatzeroko/core";
import type {
	DependencyStatus,
	ServiceStatus,
	WorkspaceContext,
} from "./types";

const BYTES_PER_MEGABYTE = 1048576;

const LWC_PATH_PATTERN = /\/lwc\//;
const OBJECTS_PATH_PATTERN = /\/objects\/|\/sobjects\//;

/** The coarse category a known file is counted under in the status. */
const fileCategoryOf = (file: string): string => {
	if (isApexFile(file)) {
		return "apex";
	}
	if (LWC_PATH_PATTERN.test(file)) {
		return "lwc";
	}
	if (OBJECTS_PATH_PATTERN.test(file)) {
		return "objects";
	}
	return "metadata";
};

const countBy = <T>(
	values: Iterable<T>,
	keyOf: (value: T) => string,
): Record<string, number> => {
	const counts: Record<string, number> = {};
	for (const value of values) {
		const key = keyOf(value);
		counts[key] = (counts[key] ?? 0) + 1;
	}
	return counts;
};

const toMegabytes = (bytes: number) => Math.round(bytes / BYTES_PER_MEGABYTE);

/** Each project's package dependencies and the workspace source of each. */
const dependenciesOf = (
	model: WorkspaceModel,
	project: SalesforceProject,
): DependencyStatus[] =>
	project.units.flatMap((unit) =>
		model.links(unit).map(({ dependency, sources, compatibility }) => {
			const pinned = dependency.version ?? dependency.versionId;
			return {
				from: unit.packageName ?? unit.root,
				name: dependency.name,
				...(pinned === undefined ? {} : { pinned }),
				sources: sources.map(({ root, versionNumber }) => ({
					root,
					...(versionNumber === undefined ? {} : { versionNumber }),
				})),
				compatibility,
			};
		}),
	);

/** Counts, timings and manifest problems, for people diagnosing a problem. */
/** The facts backend: why TypeScript took over, or the documents it keeps parsed. */
const apexFactsStatus = ({
	options,
	state,
}: WorkspaceContext): ServiceStatus["apexFacts"] => {
	const backend = options.apexFacts?.name ?? "typescript";
	const requested = options.apexFacts?.requested;
	const fallbacks = options.apexFacts?.fallbacks;
	const chosen = {
		backend,
		...(requested ? { requested } : {}),
		...(fallbacks ? { fallbacks } : {}),
	};
	if (state.apexFactsFailure) {
		return { ...chosen, failure: state.apexFactsFailure };
	}

	const documents = options.apexFacts?.documents;
	return documents && !state.isDisposed
		? { ...chosen, openDocuments: documents.size }
		: chosen;
};

export const createStatus = ({
	options,
	state,
}: WorkspaceContext): ServiceStatus => {
	const { model, named } = state.workspace;
	const memory = process.memoryUsage();

	const moduleCount = state.typings.reduce(
		(sum, { modules }) => sum + Object.keys(modules).length,
		0,
	);

	return {
		indexing: state.isIndexing,
		projects: model.projects.length,
		manifests: model.projects.map((project) => ({
			root: project.root,
			namespace: project.namespace,
			packageDirectories: project.units.length,
			problems: project.problems,
			dependencies: dependenciesOf(model, project),
		})),
		files: countBy(state.workspace.paths(), fileCategoryOf),
		named: countBy(named.all(), ({ kind }) => kind),
		modules: moduleCount,
		...(state.lastScan ? { lastScan: state.lastScan } : {}),
		apexFacts: apexFactsStatus({ options, state }),
		memoryMB: {
			heap: toMegabytes(memory.heapUsed),
			rss: toMegabytes(memory.rss),
		},
	};
};

/** Records whether a scan is running and tells the client. */
export const setIndexing = (
	{ options, state }: WorkspaceContext,
	isIndexing: boolean,
): void => {
	state.isIndexing = isIndexing;
	options.onState?.({
		indexing: isIndexing,
		projects: state.workspace.model.projects.length,
	});
};
