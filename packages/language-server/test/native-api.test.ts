import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createNativeApi,
	type NativeFileSystem,
} from "../src/native-overlay/native-api";

const typescript = path.dirname(
	require.resolve("typescript-native/package.json"),
);

/**
 * The parts of TypeScript 7.1's API that differ from 7.0's and fail silently
 * or at once when used the old way, as 7.1.2 behaves: every file system
 * operation must be decided, `undefined` means a missing file, a change is
 * reported under another name, and a snapshot's programs are brought up to
 * date only on request. `native-overlay.test.ts` runs against the real package
 * with TATZEROKO_NATIVE_TYPESCRIPT, and the `native` editor suite with
 * TZ_EXTENSIONS=latest.
 */
const API_71 = `
import { serverFS } from "../fs.js";
import { readFileSync } from "node:fs";
const OPERATIONS = ["readFile", "fileExists", "directoryExists",
	"getAccessibleEntries", "realpath", "stat", "writeFile", "removeFile"];
export class API {
	constructor({ fs }) {
		for (const name of OPERATIONS) {
			if (typeof fs[name] !== "function" && !Object.values(serverFS).includes(fs[name])) {
				throw new TypeError("Invalid filesystem callback '" + name + "'");
			}
		}
		this.fs = fs;
	}
	read(file) {
		const text = this.fs.readFile(file);
		return text === serverFS.useOS ? readFileSync(file, "utf8") : text ?? "missing";
	}
	snapshot(text) {
		return {
			text, isDisposed: false,
			getProject: () => undefined,
			getConfiguredProject: (file) => ({
				program: { getSemanticDiagnostics: async () => [{ text: text ?? this.read(file) }] },
			}),
			async dispose() { this.isDisposed = true; },
		};
	}
	async parseConfigFile() { return { options: {} }; }
	async createSnapshot({ openProjects }) { return this.snapshot(this.read(openProjects[0])); }
	async updateSnapshot(base, { fileNotifications, ensurePrograms }) {
		if (base.isDisposed) throw new Error("Cannot update an inactive snapshot");
		const changed = fileNotifications?.changed ?? [];
		if (changed.length === 0) return base;
		return this.snapshot(ensurePrograms ? this.read(changed[0]) : base.text);
	}
	async close() {}
}
`;

describe("TypeScript 7's API", () => {
	let root: string;
	const useDisk: NativeFileSystem = {
		readFile: () => undefined,
		fileExists: () => undefined,
		directoryExists: () => undefined,
		getAccessibleEntries: () => undefined,
		realpath: () => undefined,
	};
	const write = (file: string, text: string) => {
		fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		fs.writeFileSync(path.join(root, file), text);
	};
	const writeVersion = (version: string) =>
		write("package.json", JSON.stringify({ type: "module", version }));

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "tz-native-api-"));
	});
	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	it("starts only versions it was written against", async () => {
		// The same working API each time: only the version differs.
		fs.symlinkSync(
			path.join(typescript, "dist"),
			path.join(root, "dist"),
			"junction",
		);
		const isStarted = async (version: string) => {
			writeVersion(version);
			const api = await createNativeApi(root, root, useDisk);
			await api?.close();
			return api !== undefined;
		};

		expect(await isStarted("7.0.2")).toBe(true);
		expect(await isStarted("7.2.0")).toBe(false);
		expect(await isStarted("7.1.0-beta")).toBe(false);
	}, 30000);

	it("follows a change in 7.1, from memory and from the disk", async () => {
		writeVersion("7.1.2");
		write("dist/api/async/api.js", API_71);
		write(
			"dist/api/fs.js",
			'export const serverFS = { useOS: Symbol("useOS"), fakeStat: Symbol("fakeStat"), noop: Symbol("noop") };',
		);
		const file = path.join(root, "script.js");
		fs.writeFileSync(file, "on disk");
		let unsaved: string | undefined;
		const api = await createNativeApi(root, root, {
			...useDisk,
			readFile: () => unsaved,
		});
		const update = async (params: object) => {
			const snapshot = await api?.updateSnapshot(params);
			const found = await snapshot
				?.getProject(file)
				?.program.getSemanticDiagnostics(file);
			return { snapshot, text: found?.[0]?.text };
		};

		const first = await update({
			openProjects: [file],
			fileChanges: { invalidateAll: true },
		});
		expect(first.text).toBe("on disk");

		// Nothing changed: the caller must see that it still reads this one.
		const unchanged = await update({ fileChanges: { changed: [] } });
		expect(unchanged.snapshot).toBe(first.snapshot);

		unsaved = "in the editor";
		const edited = await update({ fileChanges: { changed: [file] } });
		expect(edited.text).toBe("in the editor");
		expect(edited.snapshot).not.toBe(first.snapshot);

		await first.snapshot?.dispose();
		unsaved = undefined;
		const reverted = await update({ fileChanges: { changed: [file] } });
		expect(reverted.text).toBe("on disk");
	});
});
