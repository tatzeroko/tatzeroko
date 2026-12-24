import { pathToFileURL } from "node:url";
import { TextDocument } from "vscode-languageserver-textdocument";

/** Files read at once while a request converts the offsets of its answer. */
const READ_AHEAD = 8;

/** What converting an engine answer's offsets needs of the server. */
export type IndexedTextSource = {
	readonly apexHoldsText: (file: string, text: string) => boolean;
	readonly readText: (file: string) => Promise<string | undefined>;
	/** Indexes files again, as a watcher event would. */
	readonly filesChanged: (paths: ReadonlyArray<string>) => void;
};

/**
 * An engine answer, and a document for each file it names whose text the
 * engine holds, to convert the answer's offsets in.
 */
export type IndexedAnswer<Answer> = {
	readonly answer: Answer | undefined;
	readonly documents: ReadonlyMap<string, TextDocument>;
};

/**
 * Asks the engine a question whose answer holds offsets into the texts it
 * indexed for other files, and reads those texts. The question is asked
 * once to learn the files, which are read, `READ_AHEAD` at a time, and
 * then asked again: the second answer and the check that the engine holds
 * each text read come from one turn, which no edit can enter. A file whose
 * text the engine does not hold, as when it changed on disk and is not
 * indexed again yet, gets no document and is indexed again; nor does a
 * file that cannot be read, or one only the second answer names. Callers
 * leave out what lies in a file without a document. Undefined when
 * `isCancelled` says so after the reads.
 */
export const askInIndexedTexts = async <Answer>(
	source: IndexedTextSource,
	ask: () => Answer | undefined,
	filesOf: (answer: Answer) => Iterable<string>,
	isCancelled: () => boolean,
): Promise<IndexedAnswer<Answer> | undefined> => {
	const first = ask();
	if (first === undefined) {
		return { answer: undefined, documents: new Map() };
	}
	const texts = await readTexts(
		[...new Set(filesOf(first))],
		source.readText,
		isCancelled,
	);
	if (isCancelled()) {
		return undefined;
	}

	const answer = ask();
	const documents = new Map<string, TextDocument>();
	const stale: string[] = [];
	for (const file of answer === undefined ? [] : new Set(filesOf(answer))) {
		const text = texts.get(file);
		if (text === undefined) {
			continue;
		}
		if (source.apexHoldsText(file, text)) {
			documents.set(
				file,
				TextDocument.create(pathToFileURL(file).href, "apex", 0, text),
			);
		} else {
			stale.push(file);
		}
	}
	if (stale.length > 0) {
		source.filesChanged(stale);
	}
	return { answer, documents };
};

/**
 * Reads each file once, `READ_AHEAD` at a time; unreadable ones are
 * absent. Stops starting reads once `isCancelled` says so.
 */
export const readTexts = async (
	files: ReadonlyArray<string>,
	read: (file: string) => Promise<string | undefined>,
	isCancelled: () => boolean,
): Promise<Map<string, string>> => {
	const texts = new Map<string, string>();
	let next = 0;
	const reader = async () => {
		while (next < files.length && !isCancelled()) {
			const file = files[next++];
			const text = await read(file);
			if (text !== undefined) {
				texts.set(file, text);
			}
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(READ_AHEAD, files.length) }, reader),
	);
	return texts;
};
