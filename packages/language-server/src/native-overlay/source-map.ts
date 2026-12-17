import { realpathSync } from "node:fs";
import * as path from "node:path";
import {
	normalizePath,
	originalPosition,
	VIRTUAL_FOLDER,
} from "@tatzeroko/core";
import type { NativeSymbol } from "./native-api";
import type { OriginalDefinition } from "./types";

/**
 * The place in an original Salesforce file, such as an Apex class, that a
 * symbol's virtual declaration was generated from. Undefined when no
 * declaration is virtual or none maps back.
 */
export const resolveOriginalDefinition = async (
	virtualFiles: ReadonlyMap<string, string>,
	symbol: NativeSymbol,
): Promise<OriginalDefinition | undefined> => {
	for (const declaration of symbol.declarations) {
		if (!declaration.path.includes(VIRTUAL_FOLDER)) {
			continue;
		}

		const declarationFile = findVirtualFile(virtualFiles, declaration.path);
		const declarationText =
			declarationFile && virtualFiles.get(declarationFile);
		const sourceMap =
			declarationFile && virtualFiles.get(`${declarationFile}.map`);
		const node = await declaration.resolve();
		if (!declarationFile || !declarationText || !sourceMap || !node) {
			continue;
		}

		const textBefore = declarationText.slice(0, node.getStart());
		const line = textBefore.split("\n").length - 1;
		const column = textBefore.length - textBefore.lastIndexOf("\n") - 1;
		const original = originalPosition(sourceMap, line, column);
		if (!original) {
			continue;
		}

		// The end segment holds the name's length in its source, which is not
		// the generated spelling's length when the map renames it.
		const end = originalPosition(sourceMap, line, column + symbol.name.length);
		const length =
			end && end.source === original.source && end.line === original.line
				? Math.max(0, end.column - original.column)
				: symbol.name.length;

		return {
			file: path.posix.normalize(
				`${path.posix.dirname(declarationFile)}/${original.source}`,
			),
			line: original.line,
			column: original.column,
			length,
		};
	}

	return undefined;
};

/**
 * The virtual file a compiler path names. Paths come back in lower case where
 * the file system ignores case, and with links resolved.
 *
 * A path as written is looked for first, which needs no file system call.
 * Only when none matches are links resolved, once per project folder: every
 * virtual file of a project shares its folder.
 */
const findVirtualFile = (
	virtualFiles: ReadonlyMap<string, string>,
	compilerPath: string,
): string | undefined => {
	const wanted = compilerPath.toLowerCase();

	for (const file of virtualFiles.keys()) {
		if (file.toLowerCase() === wanted) {
			return file;
		}
	}

	const realFolders = new Map<string, string>();
	for (const file of virtualFiles.keys()) {
		const virtualStart = file.indexOf(VIRTUAL_FOLDER);
		const folder = file.slice(0, virtualStart);
		let realFolder = realFolders.get(folder);
		if (realFolder === undefined) {
			realFolder = resolveRealFolder(folder);
			realFolders.set(folder, realFolder);
		}

		if ((realFolder + file.slice(virtualStart)).toLowerCase() === wanted) {
			return file;
		}
	}
	return undefined;
};

/**
 * Resolves links in the folder of a virtual path, the part that exists on
 * disk. The folder is returned unchanged when it cannot be resolved.
 */
const resolveRealFolder = (folder: string): string => {
	try {
		return normalizePath(realpathSync(folder));
	} catch {
		return folder;
	}
};
