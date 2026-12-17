// Convert the host's project model to the compact JSON contract shared by the
// Node-API and WebAssembly semantic workspace constructors.
export function rustWorkspaceLayout(model) {
	return {
		projects: model.projects.map((project) => ({
			root: project.root,
			namespace: project.namespace,
			units: project.units.map((unit) => ({
				root: unit.root,
				...(unit.packageName !== undefined
					? { packageName: unit.packageName }
					: {}),
				dependencies: unit.dependencies.map((dependency) => ({
					name: dependency.name,
					...(dependency.packageId !== undefined
						? { packageId: dependency.packageId }
						: {}),
					...(dependency.versionId !== undefined
						? { versionId: dependency.versionId }
						: {}),
				})),
				transitiveDependencies: unit.transitive === true,
				packageIds: [...unit.packageIds],
				versionIds: [...unit.versionIds.keys()],
			})),
		})),
	};
}
