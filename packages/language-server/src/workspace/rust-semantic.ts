import {
	isApexFile,
	normalizePath,
	type SchemaSnapshot,
	type WorkspaceModel,
} from "@tatzeroko/core";
import type {
	NativeIndexedFacts,
	NativeMetadataObject,
	NativeMetadataSnapshot,
	NativeUpdatedFacts,
	NativeWorkspaceLayout,
	SemanticUpdateReport,
	SemanticWorkspace,
	SyntaxDelta,
} from "@tatzeroko/native";
import type { WorkspaceState } from "./types";

export const RUST_SUPPORTED_OPERATIONS = [
	"definition",
	"references",
	"source-hover",
	"source-member-completion",
	"signature-help",
	"soql-resolution",
] as const;

export const rustLayout = (model: WorkspaceModel): NativeWorkspaceLayout => ({
	projects: model.projects.map((project) => ({
		root: project.root,
		namespace: project.namespace,
		units: project.units.map((unit) => ({
			root: unit.root,
			...(unit.packageName ? { packageName: unit.packageName } : {}),
			dependencies: unit.dependencies.map((dependency) => ({
				name: dependency.name,
				...(dependency.packageId ? { packageId: dependency.packageId } : {}),
				...(dependency.versionId ? { versionId: dependency.versionId } : {}),
			})),
			...(unit.transitive ? { transitiveDependencies: true } : {}),
			...(unit.packageIds.size > 0 ? { packageIds: [...unit.packageIds] } : {}),
			...(unit.versionIds.size > 0
				? { versionIds: [...unit.versionIds.keys()] }
				: {}),
		})),
	})),
});

export const snapshotObjects = (
	snapshot: SchemaSnapshot,
): ReadonlyArray<NativeMetadataObject> => {
	const objectsByName = new Map(
		snapshot.objects.map((object) => [object.name.toLowerCase(), object]),
	);

	return snapshot.objects.map((object) => ({
		name: object.name,
		file: snapshot.origin.file,
		offset: 0,
		...(object.childRelationships
			? {
					childRelationships: object.childRelationships.flatMap((child) => {
						const childObject = objectsByName.get(
							child.childObject.toLowerCase(),
						);
						const field = childObject?.fields.find(
							(candidate) => candidate.name === child.field,
						);
						return field
							? [
									{
										name: child.name,
										childObject: child.childObject,
										field: child.field,
										file: snapshot.origin.file,
										offset: field.offset,
									},
								]
							: [];
					}),
				}
			: {}),
		fields: object.fields.map((field) => ({
			name: field.name,
			metadataType: field.type,
			referenceTo: field.referenceTo ?? [],
			...(field.relationshipName
				? { relationshipName: field.relationshipName }
				: {}),
			file: snapshot.origin.file,
			offset: field.offset,
		})),
	}));
};

const metadataSnapshot = (
	snapshot: SchemaSnapshot,
): NativeMetadataSnapshot => ({
	origin: {
		file: snapshot.origin.file,
		orgId: snapshot.origin.orgId,
		userId: snapshot.origin.userId,
		generation: snapshot.origin.generation,
		capturedAt: snapshot.origin.capturedAt,
	},
	objects: snapshotObjects(snapshot),
});

export const updateRustFile = (
	state: WorkspaceState,
	file: string,
	text: string,
	syntaxDelta?: SyntaxDelta,
): (NativeUpdatedFacts | { report: SemanticUpdateReport }) | undefined => {
	const semantic = state.rustSemantic;
	const workspace = semantic?.workspace;
	if (!workspace || !isApexFile(file)) {
		return undefined;
	}
	const started = performance.now();
	try {
		const result = syntaxDelta
			? {
					report: workspace.updateFileWithSyntaxDelta(
						normalizePath(file),
						text,
						syntaxDelta,
					),
				}
			: workspace.updateFileWithFacts(normalizePath(file), text);
		semantic.loweringMilliseconds += result.report.loweringMicros / 1000;
		semantic.dependencyPrepareMilliseconds +=
			result.report.dependencyPrepareMicros / 1000;
		semantic.dependencyPreparedBodies += result.report.dependencyPreparedBodies;
		semantic.dependencyPreparedEdges += result.report.dependencyPreparedEdges;
		semantic.dependencyBodyNamesMilliseconds +=
			result.report.dependencyBodyNamesMicros / 1000;
		semantic.dependencyEdgeBuildMilliseconds +=
			result.report.dependencyEdgeBuildMicros / 1000;
		semantic.dependencySortDedupMilliseconds +=
			result.report.dependencySortDedupMicros / 1000;
		semantic.dependencyReverseInsertMilliseconds +=
			result.report.dependencyReverseInsertMicros / 1000;
		semantic.dependencyClearMilliseconds +=
			result.report.dependencyClearMicros / 1000;
		semantic.dependencyPathStagingMilliseconds +=
			result.report.dependencyPathStagingMicros / 1000;
		semantic.dependencyStateInsertMilliseconds +=
			result.report.dependencyStateInsertMicros / 1000;
		semantic.dependencyCountMilliseconds +=
			result.report.dependencyCountMicros / 1000;
		semantic.invalidationMilliseconds +=
			result.report.invalidationMicros / 1000;
		semantic.dependencyRefreshMilliseconds +=
			result.report.dependencyRefreshMicros / 1000;
		semantic.refreshedBodies += result.report.refreshedBodies;
		if (syntaxDelta) {
			semantic.deltaUpdates += 1;
			if (result.report.reusedBodies > 0) {
				semantic.deltaAccepted += 1;
				semantic.deltaReusedBodies += result.report.reusedBodies;
				semantic.deltaLoweredBodies += result.report.loweredBodies;
			} else {
				semantic.deltaFallbacks += 1;
			}
		}
		return result;
	} catch (error) {
		recordFailure(state, error);
		return undefined;
	} finally {
		const elapsed = performance.now() - started;
		semantic.updateMilliseconds += elapsed;
		state.indexingMetrics.rustIndexMs += elapsed;
	}
};

/** Updates a batch through one binding call, preserving incremental semantics. */
export const updateRustFiles = (
	state: WorkspaceState,
	files: ReadonlyArray<readonly [string, string]>,
): ReadonlyArray<NativeIndexedFacts> | undefined => {
	const semantic = state.rustSemantic;
	const workspace = semantic?.workspace;
	const apexFiles = files
		.filter(([file]) => isApexFile(file))
		.map(([file, text]) => ({
			path: normalizePath(file),
			text,
		}));
	if (!workspace || apexFiles.length === 0) {
		return undefined;
	}
	const started = performance.now();
	try {
		return workspace.indexFiles(apexFiles);
	} catch (error) {
		recordFailure(state, error);
	} finally {
		const elapsed = performance.now() - started;
		semantic.updateMilliseconds += elapsed;
		state.indexingMetrics.rustIndexMs += elapsed;
	}
	return undefined;
};

export const removeRustFile = (state: WorkspaceState, file: string): void => {
	if (!state.rustSemantic?.workspace || !isApexFile(file)) {
		return;
	}
	const started = performance.now();
	try {
		state.rustSemantic.workspace.removeFile(normalizePath(file));
	} catch (error) {
		recordFailure(state, error);
	} finally {
		const elapsed = performance.now() - started;
		state.rustSemantic.updateMilliseconds += elapsed;
		state.indexingMetrics.rustIndexMs += elapsed;
	}
};

export const updateRustMetadata = (
	state: WorkspaceState,
	projectRoot: string,
	snapshot: SchemaSnapshot,
): void => {
	if (!state.rustSemantic?.workspace) {
		return;
	}
	const started = performance.now();
	try {
		state.rustSemantic.workspace.replaceMetadataSnapshot(
			normalizePath(projectRoot),
			metadataSnapshot(snapshot),
		);
	} catch (error) {
		recordFailure(state, error);
	}
	const elapsed = performance.now() - started;
	state.rustSemantic.updateMilliseconds += elapsed;
	state.indexingMetrics.rustMetadataMs += elapsed;
};

/** Feeds source metadata already parsed by the host into Rust's global index. */
export const updateRustSourceMetadata = (
	state: WorkspaceState,
	hostWorkspace = state.workspace,
): void => {
	const rustWorkspace = state.rustSemantic?.workspace;
	if (!rustWorkspace) {
		return;
	}
	const sourceObjects = new Map<
		string,
		{
			fromFile: string;
			object: NonNullable<
				ReturnType<WorkspaceState["workspace"]["sobjects"]["object"]>
			>;
		}
	>();
	for (const file of hostWorkspace.sobjects.paths()) {
		const match = /\/objects\/([^/]+)\//.exec(normalizePath(file));
		if (!match) {
			continue;
		}
		const object = hostWorkspace.sobjects.object(match[1], file);
		if (!object) {
			continue;
		}
		sourceObjects.set(match[1].toLowerCase(), { fromFile: file, object });
	}
	for (const { fromFile, object } of sourceObjects.values()) {
		const childRelationships = hostWorkspace.sobjects
			.childRelationshipNames(object.name, fromFile)
			.flatMap((name) => {
				const child = hostWorkspace.sobjects.childRelationship(
					object.name,
					name,
					fromFile,
				);
				return child
					? [
							{
								name,
								childObject: child.object,
								field: child.field.name,
								file: child.field.file,
								offset: child.field.offset,
							},
						]
					: [];
			});
		rustWorkspace.updateMetadataObject({
			name: object.name,
			...(object.file ? { file: object.file } : {}),
			...(object.declaration ? { offset: object.declaration.offset } : {}),
			fields: [...object.fields.values()].flatMap((field) => {
				const referenceTo = field.referenceTo ? [field.referenceTo] : [];
				const base = {
					name: field.name,
					...(field.type ? { metadataType: field.type } : {}),
					...(field.apexType ? { apexType: field.apexType } : {}),
					referenceTo,
					file: field.file,
					offset: field.offset,
				};
				const parentName =
					field.referenceTo && field.name.endsWith("__c")
						? `${field.name.slice(0, -3)}__r`
						: undefined;
				return parentName ? [base, { ...base, name: parentName }] : [base];
			}),
			...(childRelationships.length > 0 ? { childRelationships } : {}),
		});
	}
};

export const removeRustMetadata = (
	state: WorkspaceState,
	projectRoot: string,
): void => {
	if (!state.rustSemantic?.workspace) {
		return;
	}
	const started = performance.now();
	try {
		state.rustSemantic.workspace.removeMetadataSnapshot(
			normalizePath(projectRoot),
		);
	} catch (error) {
		recordFailure(state, error);
	}
	const elapsed = performance.now() - started;
	state.rustSemantic.updateMilliseconds += elapsed;
	state.indexingMetrics.rustMetadataMs += elapsed;
};

export const callRust = <T>(
	state: WorkspaceState,
	call: (workspace: SemanticWorkspace) => T | undefined,
): T | undefined => {
	const semantic = state.rustSemantic;
	if (!semantic?.workspace) {
		if (semantic) {
			semantic.unsupportedRequests += 1;
		}
		return undefined;
	}

	semantic.bindingCalls += 1;
	const started = performance.now();
	try {
		const result = call(semantic.workspace);
		if (result === undefined) {
			semantic.unsupportedRequests += 1;
		}
		return result;
	} catch (error) {
		recordFailure(state, error);
		semantic.unsupportedRequests += 1;
		return undefined;
	} finally {
		semantic.bindingMilliseconds += performance.now() - started;
	}
};

const recordFailure = (state: WorkspaceState, error: unknown): void => {
	const semantic = state.rustSemantic;
	if (!semantic) {
		return;
	}
	semantic.failure = error instanceof Error ? error.message : String(error);
	semantic.workspace?.dispose();
	semantic.workspace = undefined;
};
