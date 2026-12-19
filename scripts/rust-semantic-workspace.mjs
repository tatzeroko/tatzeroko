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

/** A field's metadata file; the capture is its object. Mirrors SObjectIndex. */
const FIELD_FILE = /\/objects\/([^/]+)\/fields\/[^/]+\.field-meta\.xml$/;
/** An object's own metadata file; the capture is the object. */
const OBJECT_FILE = /\/objects\/([^/]+)\/[^/]+\.object-meta\.xml$/;

/** The trimmed text of the first `<name>` element, or undefined. */
const tagValue = (xml, name) =>
	new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`).exec(xml)?.[1];

/**
 * Comments replaced by spaces, so offsets stay valid and commented-out
 * details are not read. An unclosed comment runs to the end.
 */
const blankXmlComments = (xml) =>
	xml.replace(/<!--[\s\S]*?(?:-->|$)/g, (comment) =>
		comment.replace(/[^\n]/g, " "),
	);

/**
 * The `NativeMetadataObject`s that `entries` — `{file, text}` pairs of
 * sobject candidate files — declare as source metadata, shaped for
 * `updateMetadataObject`. Mirrors `SObjectIndex.update`'s source parsing:
 * files that are neither a field nor an object metadata file are skipped, a
 * field file without `<fullName>` is left out, and a field's offset is its
 * name after `<fullName>`. Fields are grouped per object here because the
 * Rust store replaces an object whole, and each object keeps its fields in
 * file order, the order both engines resolve a repeated field name in. An
 * object's definition lands at offset 0 of its own metadata file, where the
 * TypeScript index answers it too.
 */
export function rustMetadataObjects(entries) {
	const fieldsByObject = new Map();
	const objectFiles = new Map();
	const objects = [];
	for (const { file, text } of entries) {
		const fieldMatch = FIELD_FILE.exec(file);
		const objectMatch = OBJECT_FILE.exec(file);
		if (!fieldMatch && !objectMatch) {
			continue;
		}
		const object = (fieldMatch ?? objectMatch)[1];
		if (objectMatch && !objectFiles.has(object)) {
			objectFiles.set(object, file);
		}
		if (!fieldMatch) {
			continue;
		}
		const xml = blankXmlComments(text);
		const name = tagValue(xml, "fullName");
		if (!name) {
			continue;
		}
		const type = tagValue(xml, "type") ?? "";
		const referenceTo = tagValue(xml, "referenceTo");
		const relationshipName = tagValue(xml, "relationshipName");
		const offset = Math.max(0, xml.indexOf(name, xml.indexOf("<fullName>")));
		const field = {
			name,
			...(type ? { metadataType: type } : {}),
			referenceTo: referenceTo ? [referenceTo] : [],
			...(relationshipName ? { relationshipName } : {}),
			file,
			offset,
		};
		const fields = fieldsByObject.get(object);
		if (fields) {
			fields.push(field);
		} else {
			fieldsByObject.set(object, [field]);
		}
	}
	for (const [name, fields] of fieldsByObject) {
		objects.push({
			name,
			...(objectFiles.has(name)
				? { file: objectFiles.get(name), offset: 0 }
				: {}),
			fields,
		});
	}
	// Objects whose own metadata file exists but whose fields did not parse
	// still answer a definition of the type name, so they are kept too.
	for (const [name, file] of objectFiles) {
		if (!fieldsByObject.has(name)) {
			objects.push({ name, file, offset: 0, fields: [] });
		}
	}
	return objects;
}
