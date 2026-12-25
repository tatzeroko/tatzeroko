/** The texts one request has read, so that all of it sees one revision. */
export type TextSnapshot = {
	/**
	 * A file's text: the first read's for the whole snapshot. Use it for every
	 * read of the request, offsets and their conversion alike.
	 */
	readonly read: (file: string) => Promise<string | undefined>;
	/**
	 * Files whose editor text is no longer the text read: edited, opened with
	 * other text, or closed since. A file closed throughout is not checked.
	 */
	readonly changedFiles: () => string[];
};

type Read = { readonly text: string | undefined; readonly wasOpen: boolean };

/**
 * A snapshot over the workspace's reads. Nothing is copied: strings are
 * immutable, and an open document's text is the editor's own string.
 * `asked` seeds the text the request was made against; whether that has
 * changed is the editor's document store's to say, as the workspace leaves
 * out files outside its folders. A request made against no document, such
 * as one for a call hierarchy item, gives none.
 */
export const createTextSnapshot = (
	readText: (file: string) => Promise<string | undefined>,
	openText: (file: string) => string | undefined,
	asked?: { readonly file: string; readonly text: string },
): TextSnapshot => {
	const reads = new Map<string, Read>();
	const askedText = Promise.resolve(asked?.text);
	// Concurrent reads of one file share the first.
	const pending = new Map<string, Promise<string | undefined>>();

	const read = (file: string): Promise<string | undefined> => {
		if (asked !== undefined && file === asked.file) {
			return askedText;
		}

		const known = reads.get(file);
		if (known) {
			return Promise.resolve(known.text);
		}

		let reading = pending.get(file);
		if (!reading) {
			const wasOpen = openText(file) !== undefined;
			reading = readText(file).then((text) => {
				reads.set(file, { text, wasOpen });
				pending.delete(file);
				return text;
			});
			pending.set(file, reading);
		}
		return reading;
	};

	const changedFiles = (): string[] => {
		const changed: string[] = [];
		for (const [file, { text, wasOpen }] of reads) {
			const current = openText(file);
			if ((wasOpen || current !== undefined) && current !== text) {
				changed.push(file);
			}
		}
		return changed;
	};

	return { read, changedFiles };
};
