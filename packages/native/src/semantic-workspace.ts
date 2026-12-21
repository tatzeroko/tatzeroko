import type { ApexEngine, ApexSchema } from "@tatzeroko/core";
import type { ApexDocuments } from ".";

/** What replacing or removing one file changed. */
export type UpdateReport = {
	readonly kind: "unchanged" | "positionsOnly" | "semanticChange" | "removed";
	/** Types whose declaration was added, removed or changed. */
	readonly changedTypes: ReadonlyArray<{
		readonly file: string;
		/** Lower case, the outermost type first. */
		readonly qualifiedName: ReadonlyArray<string>;
	}>;
};

/** Estimated bytes a workspace keeps, by kind of data. */
export type WorkspaceMemory = {
	readonly nameBytes: number;
	readonly declarationBytes: number;
	readonly positionBytes: number;
	readonly indexBytes: number;
};

/**
 * The Apex declarations of a workspace, and core's questions about them.
 * Every method throws once the workspace or its runtime is disposed.
 */
export type SemanticWorkspace = Omit<
	ApexEngine,
	"updateFile" | "removeFile"
> & {
	readonly updateFile: (file: string, text: string) => UpdateReport;
	/**
	 * Like `updateFile`, with the text and tree of the document open under the
	 * same name, which is not parsed again.
	 *
	 * @throws When the document is not open.
	 */
	readonly updateFileFromDocument: (
		file: string,
		documents: ApexDocuments,
	) => UpdateReport;
	readonly removeFile: (file: string) => UpdateReport;
	readonly memory: () => WorkspaceMemory;
	/** Frees the workspace; a second call does nothing. */
	readonly dispose: () => void;
};

/**
 * Asks the host for objects: a question's name, a name (`parent.relationship`
 * for a child relationship) and the asking file. Answers as JSON.
 */
type SchemaCallback = (
	question: string,
	name: string,
	file: string,
) => string | undefined;

/** The workspace as either build exports it. Structured values cross as JSON. */
export type RawSemanticWorkspace = {
	setLayout(layout: string): void;
	indexFiles(paths: string[], texts: string[]): void;
	updateFile(path: string, text: string): string;
	updateFileFromDocument(path: string, documents: object): string;
	removeFile(path: string): string;
	ask(question: string, text: string, schema: SchemaCallback): string;
};

/** What a workspace needs of the build that made it. */
type WorkspaceHost = {
	readonly schema: ApexSchema;
	readonly extractFacts: ApexEngine["extractFacts"];
	/** The build's own store behind each wrapped one. */
	readonly rawDocuments: WeakMap<ApexDocuments, object>;
	/** Called once. */
	readonly dispose: () => void;
};

/** Questions by name, as `semantic_db/wire.rs` answers them. */
type Question =
	| { kind: "namesAt"; file: string; offset: number }
	| { kind: "occurrences"; file: string; name: string; isType: boolean }
	| { kind: "labelUses"; file: string }
	| { kind: "filesMentioning"; name: string }
	| { kind: "relations"; members: ReadonlyArray<object> }
	| { kind: "typesNamed"; reference: string; fromFile: string }
	| { kind: "methodsNamed"; owner: string; name: string; fromFile: string }
	| { kind: "importableMethods"; projectRoot: string }
	| { kind: "resolveDeclarationTypes"; reference: string; fromFile: string }
	| { kind: "completionAt"; file: string; offset: number }
	| { kind: "signatureHelpAt"; file: string; offset: number }
	| { kind: "memory" };

/** Gives a build's workspace core's questions, with their answers typed. */
export const wrapSemanticWorkspace = (
	raw: RawSemanticWorkspace,
	{ schema, extractFacts, rawDocuments, dispose }: WorkspaceHost,
): SemanticWorkspace => {
	const askSchema = createSchemaCallback(schema);
	let isDisposed = false;
	const live = () => {
		if (isDisposed) {
			throw new Error("the semantic workspace is disposed");
		}
		return raw;
	};
	const ask = <Answer>(question: Question, text = ""): Answer =>
		JSON.parse(live().ask(JSON.stringify(question), text, askSchema)) as Answer;

	return {
		setLayout: (layout) => live().setLayout(JSON.stringify(layout)),
		indexFiles: (files) =>
			live().indexFiles(
				files.map(([path]) => path),
				files.map(([, text]) => text),
			),
		updateFile: (file, text) =>
			JSON.parse(live().updateFile(file, text)) as UpdateReport,
		updateFileFromDocument(file, documents) {
			const store = rawDocuments.get(documents);
			if (!store) {
				throw new Error("the documents belong to another build");
			}
			return JSON.parse(
				live().updateFileFromDocument(file, store),
			) as UpdateReport;
		},
		removeFile: (file) => JSON.parse(live().removeFile(file)) as UpdateReport,
		extractFacts,

		namesAt: (file, text, offset) =>
			ask({ kind: "namesAt", file, offset }, text),
		occurrences: (file, text, name, isType) =>
			ask({ kind: "occurrences", file, name, isType }, text),
		labelUses: (file, text) => ask({ kind: "labelUses", file }, text),
		filesMentioning: (name) => ask({ kind: "filesMentioning", name }),
		relations: (members) => ask({ kind: "relations", members }),
		typesNamed: (reference, fromFile) =>
			ask({ kind: "typesNamed", reference, fromFile }),
		methodsNamed: (owner, name, fromFile) =>
			ask({ kind: "methodsNamed", owner, name, fromFile }),
		importableMethods: (projectRoot) =>
			ask({ kind: "importableMethods", projectRoot }),
		resolveDeclarationTypes: (reference, fromFile) =>
			ask({ kind: "resolveDeclarationTypes", reference, fromFile }),
		// An absent answer is `null` in JSON.
		completionAt: (file, text, offset) =>
			ask<ReturnType<ApexEngine["completionAt"]> | null>(
				{ kind: "completionAt", file, offset },
				text,
			) ?? undefined,
		signatureHelpAt: (file, text, offset) =>
			ask<ReturnType<ApexEngine["signatureHelpAt"]> | null>(
				{ kind: "signatureHelpAt", file, offset },
				text,
			) ?? undefined,

		memory: () => ask({ kind: "memory" }),
		dispose() {
			if (!isDisposed) {
				isDisposed = true;
				dispose();
			}
		},
	};
};

const createSchemaCallback = (schema: ApexSchema): SchemaCallback => {
	/** Objects are asked for again and again; each is written as JSON once. */
	const written = new WeakMap<object, string>();
	const objectJson = (name: string, file: string) => {
		const object = schema.object(name, file);
		if (!object) {
			return undefined;
		}
		const known = written.get(object);
		if (known !== undefined) {
			return known;
		}
		const json = JSON.stringify(object);
		written.set(object, json);
		return json;
	};

	return (question, name, file) => {
		switch (question) {
			case "object":
				return objectJson(name, file);
			case "childRelationship": {
				const dot = name.indexOf(".");
				return JSON.stringify(
					schema.childRelationship(
						name.slice(0, dot),
						name.slice(dot + 1),
						file,
					),
				);
			}
			case "objectNames":
				return JSON.stringify(schema.objectNames(file));
			case "childRelationshipNames":
				return JSON.stringify(schema.childRelationshipNames(name, file));
			default:
				throw new Error(`no such question about objects: ${question}`);
		}
	};
};
