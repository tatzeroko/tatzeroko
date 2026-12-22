import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * The part of TypeScript 7's API used here, in the form 7.0 gave it. 7.1's is
 * adapted to it. It is marked unstable.
 */
export type NativeApi = {
	parseConfigFile(file: string): Promise<{ options: Record<string, unknown> }>;
	updateSnapshot(params: object): Promise<NativeSnapshot>;
	close(): Promise<void>;
};

/**
 * The compiler's state at one update. The server keeps each snapshot it hands
 * out, with everything read through it, until the snapshot is disposed or its
 * session closes.
 */
export type NativeSnapshot = {
	getProject(file: string): NativeProject | undefined;
	dispose(): Promise<void>;
};

export type NativeProject = {
	readonly program: {
		getSemanticDiagnostics(file: string): Promise<
			ReadonlyArray<{
				code: number;
				pos: number;
				end: number;
				text: string;
				category: number;
			}>
		>;
	};
	readonly checker: {
		getSymbolAtPosition(
			file: string,
			position: number,
		): Promise<NativeSymbol | undefined>;
		getTypeAtPosition(
			file: string,
			position: number,
		): Promise<object | undefined>;
		typeToString(type: object): Promise<string>;
	};
};

export type NativeSymbol = {
	readonly name: string;
	readonly declarations: ReadonlyArray<{
		readonly path: string;
		resolve(): Promise<
			{ readonly pos: number; getStart(): number } | undefined
		>;
	}>;
};

/**
 * File system callbacks the compiler asks before its own file system. An
 * undefined answer lets the compiler use the disk.
 */
export type NativeFileSystem = {
	readonly readFile: (file: string) => string | undefined;
	readonly fileExists: (file: string) => boolean | undefined;
	readonly directoryExists: (folder: string) => boolean | undefined;
	readonly getAccessibleEntries: (
		folder: string,
	) => { files: string[]; directories: string[] } | undefined;
	readonly realpath: (file: string) => string | undefined;
};

type NativeApiConstructor = new (options: {
	readonly cwd: string;
	readonly fs: NativeFileSystem;
}) => NativeApi & { createSnapshot?: unknown };

/** What stands for the server's own file system in 7.1, instead of undefined. */
type ServerFileSystem = {
	readonly useOS: symbol;
	readonly fakeStat: symbol;
	readonly noop: symbol;
};

/** 7.1's API, where every update names the snapshot it starts from. */
type NativeApi71 = Pick<NativeApi, "parseConfigFile" | "close"> & {
	createSnapshot(params: object): Promise<NativeSnapshot71>;
	updateSnapshot(
		base: NativeSnapshot71,
		params: object,
	): Promise<NativeSnapshot71>;
};

type NativeSnapshot71 = {
	getConfiguredProject(configFile: string): NativeProject | undefined;
	dispose(): Promise<void>;
};

type NativeApi71Constructor = new (options: {
	readonly cwd: string;
	readonly fs: object;
}) => NativeApi71;

/** Location of the asynchronous API inside a TypeScript 7 package. */
const API_ENTRY = "dist/api/async/api.js";

/** Location of 7.1's file system values. */
const FILE_SYSTEM_ENTRY = "dist/api/fs.js";

/** Releases with 7.1's API; its previews had another. */
const VERSION_71_PATTERN = /^7\.1\.\d+$/;

/**
 * Starts TypeScript 7's API from the package in `typescriptFolder`. Undefined
 * when the package has no such API, or a version whose API differs from those
 * this overlay was written against. A later API can ignore what it no longer
 * knows and answer from old text, so its shape alone is not trusted.
 */
export const createNativeApi = async (
	typescriptFolder: string,
	cwd: string,
	fileSystem: NativeFileSystem,
): Promise<NativeApi | undefined> => {
	const entry = `${typescriptFolder}/${API_ENTRY}`;
	if (!existsSync(entry)) {
		return undefined;
	}

	const version = readVersion(typescriptFolder);
	if (version !== undefined && VERSION_71_PATTERN.test(version)) {
		return createNativeApi71(typescriptFolder, cwd, fileSystem);
	}
	if (!version?.startsWith("7.0.")) {
		return undefined;
	}

	const { API } = (await import(pathToFileURL(entry).href)) as {
		API: NativeApiConstructor;
	};
	const api = new API({ cwd, fs: fileSystem });

	if (typeof api.updateSnapshot !== "function" || api.createSnapshot) {
		await api.close();
		return undefined;
	}

	return api;
};

const readVersion = (typescriptFolder: string): string | undefined => {
	try {
		const { version } = JSON.parse(
			readFileSync(`${typescriptFolder}/package.json`, "utf8"),
		) as { version?: unknown };
		return typeof version === "string" ? version : undefined;
	} catch {
		return undefined;
	}
};

/**
 * Starts 7.1's API behind 7.0's form. 7.1 creates the first snapshot and
 * derives each later one from the one before, calls `fileChanges`
 * `fileNotifications`, and finds a project by its config under another name.
 * It brings programs up to date only when asked to: without `ensurePrograms`
 * a snapshot answers from the text before the change.
 */
const createNativeApi71 = async (
	typescriptFolder: string,
	cwd: string,
	fileSystem: NativeFileSystem,
): Promise<NativeApi> => {
	const load = (entry: string) =>
		import(pathToFileURL(`${typescriptFolder}/${entry}`).href);
	const { API } = (await load(API_ENTRY)) as { API: NativeApi71Constructor };
	const { serverFS } = (await load(FILE_SYSTEM_ENTRY)) as {
		serverFS: ServerFileSystem;
	};
	const api = new API({ cwd, fs: createFileSystem71(fileSystem, serverFS) });

	let latest:
		| { readonly source: NativeSnapshot71; readonly snapshot: NativeSnapshot }
		| undefined;

	return {
		parseConfigFile: (file) => api.parseConfigFile(file),
		updateSnapshot: async (params) => {
			const { fileChanges, ...rest } = params as { fileChanges?: object };
			const changes = {
				...rest,
				fileNotifications: fileChanges,
				ensurePrograms: true,
			};
			const source = latest
				? await api.updateSnapshot(latest.source, changes)
				: await api.createSnapshot(changes);

			// 7.1 answers the same snapshot when nothing changed. The caller must
			// see that, or it would release the one it still reads.
			if (latest?.source !== source) {
				latest = {
					source,
					snapshot: {
						getProject: (configFile) => source.getConfiguredProject(configFile),
						dispose: () => source.dispose(),
					},
				};
			}
			return latest.snapshot;
		},
		close: () => api.close(),
	};
};

/**
 * The callbacks as 7.1 takes them: every operation must be decided, and the
 * server's own file system is asked for by name, as undefined now means that
 * a file is missing. File details follow from which files exist, so virtual
 * files have them too, and nothing is ever written.
 */
const createFileSystem71 = (
	fileSystem: NativeFileSystem,
	{ useOS, fakeStat, noop }: ServerFileSystem,
): object => ({
	readFile: (file: string) => fileSystem.readFile(file) ?? useOS,
	fileExists: (file: string) => fileSystem.fileExists(file) ?? useOS,
	directoryExists: (folder: string) =>
		fileSystem.directoryExists(folder) ?? useOS,
	getAccessibleEntries: (folder: string) =>
		fileSystem.getAccessibleEntries(folder) ?? useOS,
	realpath: (file: string) => fileSystem.realpath(file) ?? useOS,
	stat: fakeStat,
	writeFile: noop,
	removeFile: noop,
});
