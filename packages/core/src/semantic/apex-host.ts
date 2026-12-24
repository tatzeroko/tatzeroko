import type { ApexLayout, ApexSchema, ApexSchemaObject } from "../apex/engine";
import type { SObjectIndex, SObjectView } from "../metadata/sobject-index";
import type { WorkspaceModel } from "../workspace/model";

/**
 * The model's packages, as the Apex engine reads them, and whether a file may
 * see types of projects it neither is in nor declares.
 */
export const apexLayout = (
	model: WorkspaceModel,
	crossProjectApex: boolean,
): ApexLayout => ({
	projects: model.projects.map(({ root, namespace, units }) => ({
		root,
		namespace,
		units: units.map((unit) => ({
			root: unit.root,
			...(unit.packageName !== undefined
				? { packageName: unit.packageName }
				: {}),
			dependencies: unit.dependencies.map(({ name, packageId, versionId }) => ({
				name,
				...(packageId !== undefined ? { packageId } : {}),
				...(versionId !== undefined ? { versionId } : {}),
			})),
			transitiveDependencies: unit.transitive === true,
			packageIds: [...unit.packageIds],
			versionIds: [...unit.versionIds.keys()],
		})),
	})),
	crossProjectApex,
});

/**
 * Answers the Apex engine's questions about Salesforce objects from the
 * object index. An object is described once for as long as the index keeps
 * its view.
 */
export const createApexSchema = (sobjects: SObjectIndex): ApexSchema => {
	const described = new WeakMap<SObjectView, ApexSchemaObject>();
	return {
		object: (name, file) => {
			const view = sobjects.object(name, file);
			if (!view) {
				return undefined;
			}
			const known = described.get(view);
			if (known) {
				return known;
			}
			const object: ApexSchemaObject = {
				name: view.name,
				fields: [...view.fields.values()].map((field) => ({
					name: field.name,
					metadataType: field.type,
					valueType: sobjects.valueType(field),
					...(field.apexType !== undefined ? { apexType: field.apexType } : {}),
					...(field.referenceTo !== undefined
						? { referenceTo: field.referenceTo }
						: {}),
					isFromOrg: field.origin !== undefined,
				})),
			};
			described.set(view, object);
			return object;
		},
		childRelationship: (parent, relationship, file) =>
			sobjects.childRelationship(parent, relationship, file)?.object,
		objectNames: (file) => sobjects.objectNames(file),
		childRelationshipNames: (parent, file) =>
			sobjects.childRelationshipNames(parent, file),
	};
};
