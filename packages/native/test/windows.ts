import type {
	ApexOccurrence,
	ApexRelations,
	ApexSymbolKey,
} from "../../core/src/apex/engine";
import type { SemanticWorkspace } from "../src";

/**
 * The calls in a file asked in windows of `limit` occurrences, each from the
 * `next` the one before answered, concatenated: the same shape as one
 * question without a window, `incomplete` when a window says so. Undefined
 * when a window has no answer; throws when the windows do not advance.
 */
export const incomingCallsInWindows = (
	workspace: SemanticWorkspace,
	file: string,
	text: string,
	key: ApexSymbolKey,
	relations: Pick<ApexRelations, "related" | "platformTypes">,
	limit: number,
): ReturnType<SemanticWorkspace["incomingCallsIn"]> => {
	const sites = [];
	let incomplete = false;
	let from: number | undefined = 0;
	while (from !== undefined) {
		const found = workspace.incomingCallsIn(file, text, key, relations, {
			from,
			limit,
		});
		if (!found) {
			return undefined;
		}
		if (found.sites.length > limit) {
			throw new Error(
				`${file}: ${found.sites.length} calls in a window of ${limit}`,
			);
		}
		if (found.next !== undefined && found.next !== from + limit) {
			throw new Error(
				`${file}: the window after ${from} starts at ${found.next}`,
			);
		}
		sites.push(...found.sites);
		incomplete ||= found.incomplete === true;
		from = found.next;
	}
	return { sites, ...(incomplete ? { incomplete: true as const } : {}) };
};

/** The files that mention a name, asked in pages of `limit`, concatenated. */
export const filesMentioningInPages = (
	workspace: SemanticWorkspace,
	name: string,
	limit: number,
): string[] => {
	const files: string[] = [];
	for (;;) {
		const page = workspace.filesMentioningPage(name, files.at(-1), limit);
		if (page.files.length > limit) {
			throw new Error(
				`${name}: ${page.files.length} files in a page of ${limit}`,
			);
		}
		files.push(...page.files);
		if (!page.hasMore) {
			return files;
		}
	}
};

/**
 * The places a file spells a name at, asked in windows of `limit`, each from
 * the `next` the one before answered, concatenated. Undefined when a window
 * has no answer; throws when the windows do not advance.
 */
export const occurrencesInWindows = (
	workspace: SemanticWorkspace,
	file: string,
	text: string,
	name: string,
	isType: boolean,
	limit: number,
): ApexOccurrence[] | undefined => {
	const occurrences: ApexOccurrence[] = [];
	let from: number | undefined = 0;
	while (from !== undefined) {
		const found = workspace.occurrencesWindow(file, text, name, isType, {
			from,
			limit,
		});
		if (!found) {
			return undefined;
		}
		if (found.occurrences.length > limit) {
			throw new Error(
				`${file}: ${found.occurrences.length} places in a window of ${limit}`,
			);
		}
		if (found.next !== undefined && found.next !== from + limit) {
			throw new Error(
				`${file}: the window after ${from} starts at ${found.next}`,
			);
		}
		occurrences.push(...found.occurrences);
		from = found.next;
	}
	return occurrences;
};
