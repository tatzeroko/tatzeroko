import {
	isApexFile,
	type SalesforceProject,
	type WorkspaceModel,
} from "@tatzeroko/core";
import { RUST_SUPPORTED_OPERATIONS } from "./rust-semantic";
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

const rustSemanticStatus = ({
	options,
	state,
}: WorkspaceContext): ServiceStatus["rustSemantic"] => {
	const selected = options.rustSemantic;
	const runtime = state.rustSemantic;
	const backend = selected?.name ?? "typescript";
	const requested = selected?.requested ?? "typescript";
	return {
		backend,
		requested,
		...(selected?.fallbacks ? { fallbacks: selected.fallbacks } : {}),
		...(selected?.failure || runtime?.failure
			? { failure: runtime?.failure ?? selected?.failure }
			: {}),
		supported: [...RUST_SUPPORTED_OPERATIONS],
		unsupportedRequests: runtime?.unsupportedRequests ?? 0,
		bindingCalls: runtime?.bindingCalls ?? 0,
		bindingMilliseconds: runtime?.bindingMilliseconds ?? 0,
		updateMilliseconds: runtime?.updateMilliseconds ?? 0,
		typingMilliseconds: runtime?.typingMilliseconds ?? 0,
		typingCalls: runtime?.typingCalls ?? 0,
		documentStoreMilliseconds: runtime?.documentStoreMilliseconds ?? 0,
		loweringMilliseconds: runtime?.loweringMilliseconds ?? 0,
		dependencyPrepareMilliseconds: runtime?.dependencyPrepareMilliseconds ?? 0,
		dependencyPreparedBodies: runtime?.dependencyPreparedBodies ?? 0,
		dependencyPreparedEdges: runtime?.dependencyPreparedEdges ?? 0,
		dependencyBodyNamesMilliseconds:
			runtime?.dependencyBodyNamesMilliseconds ?? 0,
		dependencyEdgeBuildMilliseconds:
			runtime?.dependencyEdgeBuildMilliseconds ?? 0,
		dependencySortDedupMilliseconds:
			runtime?.dependencySortDedupMilliseconds ?? 0,
		dependencyReverseInsertMilliseconds:
			runtime?.dependencyReverseInsertMilliseconds ?? 0,
		dependencyClearMilliseconds: runtime?.dependencyClearMilliseconds ?? 0,
		dependencyPathStagingMilliseconds:
			runtime?.dependencyPathStagingMilliseconds ?? 0,
		dependencyStateInsertMilliseconds:
			runtime?.dependencyStateInsertMilliseconds ?? 0,
		dependencyCountMilliseconds: runtime?.dependencyCountMilliseconds ?? 0,
		invalidationMilliseconds: runtime?.invalidationMilliseconds ?? 0,
		dependencyRefreshMilliseconds: runtime?.dependencyRefreshMilliseconds ?? 0,
		refreshedBodies: runtime?.refreshedBodies ?? 0,
		deltaUpdates: runtime?.deltaUpdates ?? 0,
		deltaAccepted: runtime?.deltaAccepted ?? 0,
		deltaFallbacks: runtime?.deltaFallbacks ?? 0,
		deltaReusedBodies: runtime?.deltaReusedBodies ?? 0,
		deltaLoweredBodies: runtime?.deltaLoweredBodies ?? 0,
		...(runtime?.workspace
			? {
					retainedCapacityBytes:
						runtime.workspace.estimatedOwnedCapacityBytes(),
					...(process.env.TATZEROKO_RUST_MEMORY_BREAKDOWN === "1"
						? {
								retainedCapacityBreakdown:
									runtime.workspace.estimatedOwnedCapacityBreakdown(),
							}
						: {}),
				}
			: {}),
		duplicateApexIndexing:
			Boolean(runtime?.workspace) &&
			[...state.workspace.apex.paths()].some(isApexFile),
	};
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
		files: countBy(
			new Set([...state.workspace.paths(), ...state.rustApexFiles]),
			fileCategoryOf,
		),
		named: countBy(named.all(), ({ kind }) => kind),
		modules: moduleCount,
		...(state.lastScan ? { lastScan: state.lastScan } : {}),
		apexFacts: apexFactsStatus({ options, state }),
		rustSemantic: rustSemanticStatus({ options, state }),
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
