import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	generateTypings,
	normalizePath,
	parseProject,
	SemanticWorkspace,
	WorkspaceModel,
} from "@tatzeroko/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	NativeApi,
	NativeSnapshot,
} from "../src/native-overlay/native-api";

/**
 * A compiler API that records what the overlay does with it. Its snapshots
 * refuse queries once disposed, and closing disposes those still held, as
 * TypeScript 7's client does.
 */
const fake = vi.hoisted(() => {
	const state = {
		isOn: true,
		events: [] as string[],
		nextId: 1,
		/** Resolves a query of the snapshot with this id; set to hold it. */
		queryGates: new Map<number, Promise<void>>(),
		releaseGates: new Map<number, Promise<void>>(),
		failRelease: false,
		failUpdate: false,
		/** Snapshots the real API handed out, for the TypeScript 7 test. */
		realSnapshots: [] as Array<{ isDisposed(): boolean }>,
	};

	const createSnapshot = () => {
		const id = state.nextId++;
		let isDisposed = false;
		const read = async (what: string) => {
			if (isDisposed) {
				throw new Error(`snapshot ${id} is disposed`);
			}
			state.events.push(`${what} ${id}`);
			await state.queryGates.get(id);
			if (isDisposed) {
				throw new Error(`snapshot ${id} was disposed while read`);
			}
		};
		const project = {
			program: {
				getSemanticDiagnostics: async () => {
					await read("query");
					return [];
				},
			},
			checker: {
				getSymbolAtPosition: async () => {
					await read("hover");
					return undefined;
				},
				getTypeAtPosition: async () => undefined,
				typeToString: async () => "",
			},
		};
		return {
			id,
			isDisposed: () => isDisposed,
			markDisposed: () => {
				isDisposed = true;
			},
			getProject: () => project,
			dispose: async () => {
				state.events.push(`release ${id}`);
				if (isDisposed) {
					throw new Error(`snapshot ${id} released twice`);
				}
				isDisposed = true;
				await state.releaseGates.get(id);
				if (state.failRelease) {
					throw new Error("release refused");
				}
			},
		};
	};

	const createApi = () => {
		const held: Array<ReturnType<typeof createSnapshot>> = [];
		return {
			parseConfigFile: async () => ({ options: {} }),
			updateSnapshot: async (params: object) => {
				if (state.failUpdate) {
					state.events.push("update failed");
					throw new Error("update refused");
				}
				const snapshot = createSnapshot();
				held.push(snapshot);
				state.events.push(`update ${snapshot.id} ${JSON.stringify(params)}`);
				return snapshot;
			},
			close: async () => {
				const open = held.filter((snapshot) => !snapshot.isDisposed());
				for (const snapshot of open) {
					snapshot.markDisposed();
				}
				state.events.push(`close [${open.map(({ id }) => id).join(",")}]`);
			},
		};
	};

	return { state, createApi };
});

vi.mock("../src/native-overlay/native-api", async (importOriginal) => {
	const original =
		await importOriginal<typeof import("../src/native-overlay/native-api")>();
	return {
		...original,
		createNativeApi: async (
			...args: Parameters<typeof original.createNativeApi>
		): Promise<NativeApi | undefined> => {
			if (fake.state.isOn) {
				return fake.createApi() as unknown as NativeApi;
			}
			const api = await original.createNativeApi(...args);
			if (!api) {
				return api;
			}
			const update = api.updateSnapshot.bind(api);
			api.updateSnapshot = async (params) => {
				const snapshot = await update(params);
				fake.state.realSnapshots.push(
					snapshot as NativeSnapshot & { isDisposed(): boolean },
				);
				return snapshot;
			};
			return api;
		},
	};
});

const { createNativeOverlay } = await import("../src/native-overlay");

const typescript = path.dirname(
	require.resolve("typescript-native/package.json"),
);

const APEX = `public class Ctl {
	@AuraEnabled public static String find(String q) { return null; }
}`;
const SCRIPT = `import find from "@salesforce/apex/Ctl.find";
export const f = () => find({ q: "" });
`;

describe("overlay snapshots", () => {
	let root: string;
	let file: string;
	let logs: string[];
	const open = new Map<string, string>();

	const typings = (apex = APEX) => {
		const ws = new SemanticWorkspace();
		ws.setModel(
			new WorkspaceModel([
				parseProject(
					`${root}/sfdx-project.json`,
					'{"packageDirectories":[{"path":"app"}]}',
				),
			]),
		);
		ws.update(`${root}/app/Ctl.cls`, apex);
		return ws.model.projects.map((project) =>
			generateTypings(
				{ model: ws.model, index: ws.apex, sobjects: ws.sobjects, lwc: ws.lwc },
				project,
			),
		);
	};
	const createOverlay = (options: { idleMs?: number; timeoutMs?: number }) => {
		const overlay = createNativeOverlay({
			typescript,
			openText: (path) => open.get(path),
			log: (message) => logs.push(message),
			...options,
		});
		overlay.setTypings(typings());
		return overlay;
	};
	/** Recorded events, with update parameters shortened to what changed. */
	const events = () =>
		fake.state.events.map((event) =>
			event
				.replace(/ \{"openProjects".*$/, " open")
				.replace(/ \{"fileChanges":\{"invalidateAll":true\}\}$/, " all")
				.replace(/ \{"fileChanges":\{"changed":\[\]\}\}$/, "")
				.replace(/ \{"fileChanges":\{"changed":\[.*\]\}\}$/, " changed"),
		);
	const gate = () => {
		let open = () => {};
		const promise = new Promise<void>((resolve) => {
			open = resolve;
		});
		return { promise, open };
	};

	beforeEach(() => {
		root = normalizePath(
			fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz-snapshots-"))),
		);
		fs.mkdirSync(`${root}/app/lwc/main`, { recursive: true });
		fs.writeFileSync(`${root}/app/lwc/jsconfig.json`, "{}");
		file = `${root}/app/lwc/main/main.js`;
		fs.writeFileSync(file, SCRIPT);
		logs = [];
		open.clear();
		Object.assign(fake.state, {
			isOn: true,
			events: [],
			nextId: 1,
			failRelease: false,
			failUpdate: false,
			realSnapshots: [],
		});
		fake.state.queryGates.clear();
		fake.state.releaseGates.clear();
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("releases each snapshot once its successor exists, and the last on close", async () => {
		const overlay = createOverlay({});
		expect(await overlay.diagnostics(file)).toEqual([]);
		expect(await overlay.hover(file, 0)).toBeUndefined();
		open.set(file, `${SCRIPT}// edited\n`);
		overlay.documentChanged(file);
		expect(await overlay.diagnostics(file)).toEqual([]);
		// The same modules, as after an Apex edit: every file is stale.
		overlay.setTypings(typings(APEX.replace("q)", "query)")));
		expect(await overlay.diagnostics(file)).toEqual([]);
		overlay.dispose();
		await vi.waitFor(() => expect(events().at(-1)).toMatch(/^close/));

		expect(events()).toEqual([
			"update 1 open",
			"query 1",
			"update 2",
			"release 1",
			"hover 2",
			"update 3 changed",
			"release 2",
			"query 3",
			"update 4 all",
			"release 3",
			"query 4",
			"close [4]",
		]);
		expect(logs).toEqual([]);
	});

	it("does not release a snapshot while a query reads it", async () => {
		const overlay = createOverlay({});
		const first = gate();
		fake.state.queryGates.set(1, first.promise);

		const reading = overlay.diagnostics(file);
		const next = overlay.diagnostics(file);
		await vi.waitFor(() => expect(events()).toContain("query 1"));
		expect(events()).toEqual(["update 1 open", "query 1"]);

		first.open();
		expect(await reading).toEqual([]);
		expect(await next).toEqual([]);
		expect(events()).toEqual([
			"update 1 open",
			"query 1",
			"update 2",
			"release 1",
			"query 2",
		]);
		overlay.dispose();
	});

	it("closes the session of a query that times out, and starts again", async () => {
		const overlay = createOverlay({ timeoutMs: 50 });
		expect(await overlay.diagnostics(file)).toEqual([]);
		const stuck = gate();
		fake.state.queryGates.set(2, stuck.promise);

		expect(await overlay.diagnostics(file)).toBeUndefined();
		expect(logs).toEqual([
			"[tatzeroko] TypeScript 7: Error: no answer in 50 ms",
		]);
		// The abandoned query ends on a closed session, and releases nothing.
		stuck.open();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(await overlay.diagnostics(file)).toEqual([]);

		expect(events()).toEqual([
			"update 1 open",
			"query 1",
			"update 2",
			"release 1",
			"query 2",
			"close [2]",
			"update 3 open",
			"query 3",
		]);
		overlay.dispose();
	});

	it("answers nothing, and keeps nothing, when the session closes during a release", async () => {
		const overlay = createOverlay({});
		expect(await overlay.diagnostics(file)).toEqual([]);
		const releasing = gate();
		fake.state.releaseGates.set(1, releasing.promise);

		const answer = overlay.diagnostics(file);
		await vi.waitFor(() => expect(events()).toContain("release 1"));
		// New modules close every session.
		overlay.setTypings(
			typings(
				`${APEX}\npublic class Other { @AuraEnabled public static String go() { return null; } }`,
			),
		);
		releasing.open();
		expect(await answer).toBeUndefined();
		expect(await overlay.diagnostics(file)).toEqual([]);

		expect(events()).toEqual([
			"update 1 open",
			"query 1",
			"update 2",
			"release 1",
			"close [2]",
			"update 3 open",
			"query 3",
		]);
		expect(logs).toEqual([]);
		overlay.dispose();
	});

	it("logs a failed release, and keeps answering", async () => {
		const overlay = createOverlay({});
		fake.state.failRelease = true;
		for (let query = 0; query < 5; query++) {
			expect(await overlay.diagnostics(file)).toEqual([]);
		}
		expect(logs).toEqual(
			Array(4).fill(
				"[tatzeroko] TypeScript 7: could not release a snapshot: Error: release refused",
			),
		);
		expect(events().filter((event) => event.startsWith("update"))).toHaveLength(
			5,
		);
		overlay.dispose();
	});

	it("leaves the snapshot to the session close when an update fails", async () => {
		const overlay = createOverlay({});
		expect(await overlay.diagnostics(file)).toEqual([]);
		fake.state.failUpdate = true;
		expect(await overlay.diagnostics(file)).toBeUndefined();
		fake.state.failUpdate = false;
		expect(await overlay.diagnostics(file)).toEqual([]);

		expect(events()).toEqual([
			"update 1 open",
			"query 1",
			"update failed",
			"close [1]",
			"update 2 open",
			"query 2",
		]);
		overlay.dispose();
	});

	it("closes an idle session with its snapshot", async () => {
		const overlay = createOverlay({ idleMs: 20 });
		expect(await overlay.diagnostics(file)).toEqual([]);
		expect(await overlay.diagnostics(file)).toEqual([]);
		await vi.waitFor(() => expect(events().at(-1)).toBe("close [2]"));
		expect(events()).toEqual([
			"update 1 open",
			"query 1",
			"update 2",
			"release 1",
			"query 2",
			"close [2]",
		]);
		overlay.dispose();
	});

	it("keeps only the newest snapshot of TypeScript 7", async () => {
		fake.state.isOn = false;
		fs.writeFileSync(
			`${root}/app/lwc/jsconfig.json`,
			'{"compilerOptions":{"checkJs":true,"module":"esnext","moduleResolution":"bundler","types":[]}}',
		);
		const overlay = createOverlay({});
		for (let query = 0; query < 6; query++) {
			if (query === 3) {
				open.set(file, `${SCRIPT}// edited\n`);
				overlay.documentChanged(file);
			}
			expect(await overlay.diagnostics(file)).toEqual([]);
			expect(await overlay.hover(file, SCRIPT.indexOf("find("))).toMatchObject({
				name: "find",
			});
		}

		const snapshots = fake.state.realSnapshots;
		expect(snapshots).toHaveLength(12);
		expect(snapshots.map((snapshot) => snapshot.isDisposed())).toEqual([
			...Array(11).fill(true),
			false,
		]);
		overlay.dispose();
		await vi.waitFor(() => expect(snapshots.at(-1)?.isDisposed()).toBe(true));
		expect(logs).toEqual([]);
	}, 30000);
});
