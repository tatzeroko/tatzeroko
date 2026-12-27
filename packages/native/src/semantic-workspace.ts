import type {
	ApexDescribed,
	ApexEngine,
	ApexRelations,
	ApexSchema,
	ApexSymbolKey,
} from "@tatzeroko/core";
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

/** The name and text that questions about an open document come with. */
export type AskedDocument = {
	readonly file: string;
	readonly text: string;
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
	 * `asked` is the name and text that questions about this version of the
	 * document come with. When the store holds that text, those questions are
	 * answered from the document, whose text does not cross again and whose
	 * tree and tokens are read once, until the document changes, closes or is
	 * disposed, or the file is updated again.
	 *
	 * @throws When the document is not open.
	 */
	readonly updateFileFromDocument: (
		file: string,
		documents: ApexDocuments,
		asked?: AskedDocument,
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
	updateFileFromDocument(path: string, documents: RawDocuments): string;
	removeFile(path: string): string;
	ask(question: string, text: string, schema: SchemaCallback): string;
	/** Undefined (`null` from Node-API) unless the document is at `generation` and `length`. */
	askDocument(
		question: string,
		documents: RawDocuments,
		name: string,
		generation: number,
		length: number,
		schema: SchemaCallback,
	): string | null | undefined;
};

/**
 * A build's own document store, which only that build reads: passed back to
 * it as it is.
 */
export type RawDocuments = object;

/** What a workspace needs of the build that made it. */
type WorkspaceHost = {
	readonly schema: ApexSchema;
	readonly extractFacts: ApexEngine["extractFacts"];
	readonly describeObjects: ApexEngine["describeObjects"];
	/** The build's own store behind each wrapped one, until it is disposed. */
	readonly rawDocuments: WeakMap<ApexDocuments, RawDocuments>;
	/** Called once. */
	readonly dispose: () => void;
};

/** Questions by name, as `semantic_db/wire.rs` answers them. */
type Question =
	| { kind: "namesAt"; file: string; offset: number }
	| {
			kind: "occurrences";
			file: string;
			name: string;
			isType: boolean;
			isCall?: boolean;
			from?: number;
			limit?: number;
	  }
	| { kind: "labelUses"; file: string }
	| { kind: "filesMentioning"; name: string; after?: string; limit?: number }
	| { kind: "relations"; members: ReadonlyArray<object> }
	| { kind: "typesNamed"; reference: string; fromFile: string }
	| { kind: "methodsNamed"; owner: string; name: string; fromFile: string }
	| { kind: "importableMethods"; projectRoot: string }
	| { kind: "resolveDeclarationTypes"; reference: string; fromFile: string }
	| { kind: "completionAt"; file: string; offset: number }
	| { kind: "signatureHelpAt"; file: string; offset: number }
	| { kind: "documentSymbols"; file: string }
	| { kind: "workspaceSymbols"; query: string; limit: number }
	| { kind: "workspaceSymbol"; key: ApexSymbolKey }
	| { kind: "holdsText"; file: string }
	| { kind: "itemsAt"; file: string; offset: number }
	| { kind: "itemOf"; key: object }
	| { kind: "callsFrom"; key: object }
	| {
			kind: "incomingCallsIn";
			file: string;
			callee: object;
			family: ApexRelations["related"];
			platformTypes: ApexRelations["platformTypes"];
			from?: number;
			limit?: number;
	  }
	| { kind: "supertypes"; key: object }
	| { kind: "subtypes"; key: object }
	| { kind: "implementationsAt"; file: string; offset: number }
	| { kind: "memory" };

/** A lone surrogate that JSON.stringify would encode as a rejected escape. */
const LONE_SURROGATE = /\p{Cs}/u;
const LONE_SURROGATES = /\p{Cs}/gu;

const toWellFormed = (value: string): string =>
	LONE_SURROGATE.test(value) ? value.replace(LONE_SURROGATES, "\ufffd") : value;

const stringifyQuestion = (question: Question): string => {
	const json = JSON.stringify(question, (_key, value: unknown) =>
		typeof value === "string" ? toWellFormed(value) : value,
	);
	if (json === undefined) {
		throw new TypeError("an Apex question must be serializable");
	}
	return json;
};

/** Either build's `describeObjects` answer, with `null` read as undefined. */
export const parseDescribed = (
	json: string,
): ReturnType<ApexEngine["describeObjects"]> =>
	(JSON.parse(json) as ReadonlyArray<ApexDescribed | null>).map(
		(described) => described ?? undefined,
	);

/** Gives a build's workspace core's questions, with their answers typed. */
export const wrapSemanticWorkspace = (
	raw: RawSemanticWorkspace,
	{
		schema,
		extractFacts,
		describeObjects,
		rawDocuments,
		dispose,
	}: WorkspaceHost,
): SemanticWorkspace => {
	const askSchema = createSchemaCallback(schema);
	let isDisposed = false;
	const live = () => {
		if (isDisposed) {
			throw new Error("the semantic workspace is disposed");
		}
		return raw;
	};
	/**
	 * Per name questions come with, the open document an update last read,
	 * the generation it had then and its text, which was the caller's. A
	 * question with that text is about that generation: the store answers it
	 * while it still holds that generation and is not disposed.
	 */
	const updatedFromDocument = new Map<
		string,
		{ name: string; documents: ApexDocuments; generation: number; text: string }
	>();
	const ask = <Answer>(question: Question, text = ""): Answer => {
		const asked = stringifyQuestion(question);
		const kept =
			"file" in question ? updatedFromDocument.get(question.file) : undefined;
		const store =
			kept?.text === text ? rawDocuments.get(kept.documents) : undefined;
		const answer =
			kept && store
				? live().askDocument(
						asked,
						store,
						kept.name,
						kept.generation,
						text.length,
						askSchema,
					)
				: undefined;
		return JSON.parse(answer ?? live().ask(asked, text, askSchema)) as Answer;
	};

	return {
		setLayout: (layout) => live().setLayout(JSON.stringify(layout)),
		indexFiles(files) {
			for (const [path] of files) {
				updatedFromDocument.delete(path);
			}
			live().indexFiles(
				files.map(([path]) => path),
				files.map(([, text]) => text),
			);
		},
		updateFile(file, text) {
			updatedFromDocument.delete(file);
			return JSON.parse(live().updateFile(file, text)) as UpdateReport;
		},
		updateFileFromDocument(file, documents, asked) {
			const store = rawDocuments.get(documents);
			if (!store) {
				throw new Error("the documents belong to another build");
			}
			const report = JSON.parse(
				live().updateFileFromDocument(file, store),
			) as UpdateReport;
			if (asked) {
				updatedFromDocument.delete(asked.file);
				// Checked once per update rather than once per question: a store
				// that drifted from the caller's text must not answer for it.
				const generation = documents.generation(file);
				if (generation !== undefined && documents.holds(file, asked.text)) {
					updatedFromDocument.set(asked.file, {
						name: file,
						documents,
						generation,
						text: asked.text,
					});
				}
			}
			return report;
		},
		removeFile(file) {
			updatedFromDocument.delete(file);
			return JSON.parse(live().removeFile(file)) as UpdateReport;
		},
		extractFacts,
		describeObjects(texts) {
			live();
			return describeObjects(texts);
		},

		namesAt: (file, text, offset) =>
			ask({ kind: "namesAt", file, offset }, text),
		// Text other than the indexed text is answered with `null`, by both.
		occurrences: (file, text, name, isType) =>
			ask<ReturnType<ApexEngine["occurrences"]> | null>(
				{ kind: "occurrences", file, name, isType },
				text,
			) ?? undefined,
		occurrencesWindow: (file, text, name, isType, window) =>
			ask<ReturnType<ApexEngine["occurrencesWindow"]> | null>(
				{ kind: "occurrences", file, name, isType, ...window },
				text,
			) ?? undefined,
		labelUses: (file, text) =>
			ask<ReturnType<ApexEngine["labelUses"]> | null>(
				{ kind: "labelUses", file },
				text,
			) ?? undefined,
		filesMentioning: (name) => ask({ kind: "filesMentioning", name }),
		filesMentioningPage: (name, after, limit) =>
			ask({ kind: "filesMentioning", name, after, limit }),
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
		documentSymbols: (file, text) =>
			ask({ kind: "documentSymbols", file }, text),
		workspaceSymbols: (query, limit) =>
			ask({ kind: "workspaceSymbols", query, limit }),
		// A key no declaration has any more is answered with `null`.
		workspaceSymbol: (key) =>
			ask<ReturnType<ApexEngine["workspaceSymbol"]> | null>({
				kind: "workspaceSymbol",
				key,
			}) ?? undefined,
		holdsText: (file, text) => ask({ kind: "holdsText", file }, text),
		itemsAt: (file, text, offset) =>
			ask({ kind: "itemsAt", file, offset }, text),
		// A key no declaration has any more is answered with `null`.
		itemOf: (key) =>
			ask<ReturnType<ApexEngine["itemOf"]> | null>({
				kind: "itemOf",
				key,
			}) ?? undefined,
		// A stale text or a key no declaration has is answered with `null`.
		callsFrom: (key, text) =>
			ask<ReturnType<ApexEngine["callsFrom"]> | null>(
				{ kind: "callsFrom", key },
				text,
			) ?? undefined,
		// A stale text or a key no declaration has is answered with `null`.
		incomingCallsIn: (file, text, callee, { related, platformTypes }, window) =>
			ask<ReturnType<ApexEngine["incomingCallsIn"]> | null>(
				{
					kind: "incomingCallsIn",
					file,
					callee,
					family: related,
					platformTypes,
					...window,
				},
				text,
			) ?? undefined,
		// `null` where the key names no type, or the name no single type.
		supertypes: (key) =>
			ask<ReturnType<ApexEngine["supertypes"]> | null>({
				kind: "supertypes",
				key,
			}) ?? undefined,
		subtypes: (key) =>
			ask<ReturnType<ApexEngine["subtypes"]> | null>({
				kind: "subtypes",
				key,
			}) ?? undefined,
		implementationsAt: (file, text, offset) =>
			ask<ReturnType<ApexEngine["implementationsAt"]> | null>(
				{ kind: "implementationsAt", file, offset },
				text,
			) ?? undefined,

		memory: () => ask({ kind: "memory" }),
		dispose() {
			if (!isDisposed) {
				isDisposed = true;
				updatedFromDocument.clear();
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
