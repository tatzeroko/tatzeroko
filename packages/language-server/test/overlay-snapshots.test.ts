import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	generateTypings,
	normalizePath,
	parseProject,
	WorkspaceModel,
} from "@tatzeroko/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	NativeApi,
	NativeSnapshot,
} from "../src/native-overlay/native-api";
import { createWorkspace } from "./apex";

/**
 * A compiler API that records what the overlay does with it. Its snapshots
 * refuse queries once disposed, and closing disposes those still held, as
 * TypeScript 7's client does. The client frees a snapshot before it asks the
 * server to release it, so a refused release leaves the server holding it
 * until the session closes, as the real API does.
 */
const fake = vi.hoisted(() => {
	const state = {
		isOn: true,
		events: [] as string[],
		nextId: 1,
		/** Resolves a query of the snapshot with this id; set to hold it. */
		queryGates: new Map<number, Promise<void>>(),
		releaseGates: new Map<number, Promise<void>>(),
		/** Holds every update while set. */
		updateGate: undefined as Promise<void> | undefined,
		/** Holds every close while set, before it disposes its snapshots. */
		closeGate: undefined as Promise<void> | undefined,
		/** Runs once a diagnostics query has read its snapshot. */
		afterQuery: undefined as (() => void) | undefined,
		failRelease: false,
		failUpdate: false,
		/** Sessions started and not yet closed. */
		openSessions: 0,
		/** Snapshots handed out and not yet disposed, released or closed. */
		liveSnapshots: 0,
		/** Snapshots servers still hold: freed by an accepted release or a close. */
		serverSnapshots: 0,
		/** Snapshots the real API handed out, for the TypeScript 7 test. */
		realSnapshots: [] as Array<{ isDisposed(): boolean }>,
	};

	const createSnapshot = () => {
		const id = state.nextId++;
		let isDisposed = false;
		let isFreedOnServer = false;
		state.liveSnapshots++;
		state.serverSnapshots++;
		const end = () => {
			if (!isDisposed) {
				isDisposed = true;
				state.liveSnapshots--;
			}
		};
		const freeOnServer = () => {
			if (!isFreedOnServer) {
				isFreedOnServer = true;
				state.serverSnapshots--;
			}
		};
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
					state.afterQuery?.();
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
			markDisposed: end,
			freeOnServer,
			getProject: () => project,
			dispose: async () => {
				state.events.push(`release ${id}`);
				if (isDisposed) {
					throw new Error(`snapshot ${id} released twice`);
				}
				end();
				await state.releaseGates.get(id);
				if (state.failRelease) {
					throw new Error("release refused");
				}
				freeOnServer();
			},
		};
	};

	const createApi = () => {
		const held: Array<ReturnType<typeof createSnapshot>> = [];
		let isOpen = true;
		state.openSessions++;
		return {
			parseConfigFile: async () => ({ options: {} }),
			updateSnapshot: async (params: object) => {
				if (state.updateGate) {
					state.events.push("update waits");
					await state.updateGate;
				}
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
				if (state.closeGate) {
					state.events.push("close waits");
					await state.closeGate;
				}
				if (isOpen) {
					isOpen = false;
					state.openSessions--;
				}
				const open = held.filter((snapshot) => !snapshot.isDisposed());
				for (const snapshot of open) {
					snapshot.markDisposed();
				}
				// Stopping the server frees every snapshot it still held,
				// including one whose release it refused.
				for (const snapshot of held) {
					snapshot.freeOnServer();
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
		const ws = createWorkspace();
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
				{ model: ws.model, apex: ws.apex, sobjects: ws.sobjects, lwc: ws.lwc },
				project,
			),
		);
	};
	const createOverlay = (options: { idleMs?: number; timeoutMs?: number }) => {
		const overlay = createNativeOverlay({
			typescript,
			openText: (path) => open.get(path),
			openFiles: () => [...open.keys()],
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
			openSessions: 0,
			liveSnapshots: 0,
			serverSnapshots: 0,
			updateGate: undefined,
			closeGate: undefined,
			afterQuery: undefined,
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
			"release 4",
			"close []",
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
			"release 2",
			"close []",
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
			"release 2",
			"close []",
			"update 3 open",
			"query 3",
		]);
		expect(logs).toEqual([]);
		overlay.dispose();
	});

	it("logs a failed release once per session, and keeps answering", async () => {
		const overlay = createOverlay({});
		fake.state.failRelease = true;
		for (let query = 0; query < 5; query++) {
			expect(await overlay.diagnostics(file)).toEqual([]);
		}
		// The session that saw the failure is closed and replaced, so the
		// refusal is logged once per session rather than once per request.
		expect(logs).toEqual(
			Array(2).fill(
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
			"release 1",
			"close []",
			"update 2 open",
			"query 2",
		]);
		overlay.dispose();
	});

	it("closes an idle session with its snapshot", async () => {
		const overlay = createOverlay({ idleMs: 20 });
		expect(await overlay.diagnostics(file)).toEqual([]);
		expect(await overlay.diagnostics(file)).toEqual([]);
		await vi.waitFor(() => expect(events().at(-1)).toBe("close []"));
		expect(events()).toEqual([
			"update 1 open",
			"query 1",
			"update 2",
			"release 1",
			"query 2",
			"release 2",
			"close []",
		]);
		overlay.dispose();
	});

	describe("files changed on disk", () => {
		/** The update's file changes, with paths relative to the project root. */
		const reported = () =>
			fake.state.events
				.filter((event) => event.startsWith("update "))
				.map((event) =>
					event
						.replace(/^update \d+ /, "")
						.replaceAll(`${root}/`, "")
						.replace(/^\{"openProjects".*$/, "open"),
				);

		it("reports a burst of changes in the next update, once each", async () => {
			const overlay = createOverlay({});
			expect(await overlay.diagnostics(file)).toEqual([]);
			const at = (name: string) => `${root}/app/lwc/${name}`;
			open.set(at("open/open.js"), "export const kept = 1;\n");
			open.set(at("gone/open.js"), "export const kept = 2;\n");
			overlay.filesChanged([
				{ file: at("a/a.js"), kind: "created" },
				{ file: at("b/b.js"), kind: "changed" },
				{ file: at("c/c.js"), kind: "deleted" },
				{ file: at("open/open.js"), kind: "deleted" },
				{ file: at("open/open.js"), kind: "changed" },
				{ file: at("a/a.js"), kind: "changed" },
				{ file: at("d/d.js"), kind: "created" },
				{ file: at("d/d.js"), kind: "deleted" },
				{ file: at("c/c.js"), kind: "created" },
				{ file: at("gone"), kind: "deleted" },
				{ file: at("e/e.html"), kind: "changed" },
				{ file: `${root}/app/Ctl.cls`, kind: "created" },
			]);
			expect(await overlay.diagnostics(file)).toEqual([]);
			expect(await overlay.diagnostics(file)).toEqual([]);
			overlay.dispose();

			// Deletions go first, so that none hides a file created after it.
			// Created or changed, a closed file is reported both ways, as
			// watchers mix them up; an open file only changed, as its text is
			// the editor's; the open files of a deleted folder are created
			// again; a file created and deleted is only deleted; files
			// TypeScript does not read are left out.
			expect(reported()).toEqual([
				"open",
				'{"fileChanges":{"deleted":["app/lwc/d/d.js","app/lwc/gone"]}}',
				'{"fileChanges":{"changed":["app/lwc/a/a.js","app/lwc/b/b.js","app/lwc/open/open.js","app/lwc/c/c.js","app/lwc/gone/open.js"],"created":["app/lwc/a/a.js","app/lwc/b/b.js","app/lwc/c/c.js","app/lwc/gone/open.js"]}}',
				'{"fileChanges":{"changed":[]}}',
			]);
		});

		it("reports an opened script as created, once a session runs", async () => {
			const overlay = createOverlay({});
			const opened = `${root}/app/lwc/main/opened.js`;
			overlay.documentOpened(opened);
			overlay.filesChanged([{ file: opened, kind: "changed" }]);
			expect(await overlay.diagnostics(file)).toEqual([]);
			overlay.documentOpened(opened);
			overlay.documentOpened(`${root}/app/lwc/main/main.html`);
			expect(await overlay.diagnostics(file)).toEqual([]);
			overlay.dispose();

			// The first session reads every file; later ones are told.
			expect(reported()).toEqual([
				"open",
				`{"fileChanges":{"changed":["app/lwc/main/opened.js"],"created":["app/lwc/main/opened.js"]}}`,
			]);
		});

		it("reports files created meanwhile before rereading every file", async () => {
			const overlay = createOverlay({});
			expect(await overlay.diagnostics(file)).toEqual([]);
			overlay.filesChanged([
				{ file: `${root}/app/lwc/new/new.js`, kind: "created" },
				{ file: `${root}/app/lwc/old/old.js`, kind: "deleted" },
			]);
			// The same modules, as after an Apex edit: every file is stale.
			overlay.setTypings(typings(APEX.replace("q)", "query)")));
			expect(await overlay.diagnostics(file)).toEqual([]);
			overlay.dispose();
			await vi.waitFor(() => expect(events().at(-1)).toMatch(/^close/));

			expect(events()).toEqual([
				"update 1 open",
				"query 1",
				`update 2 {"fileChanges":{"created":["${root}/app/lwc/new/new.js"]}}`,
				"release 1",
				"update 3 all",
				"release 2",
				"query 3",
				"release 3",
				"close []",
			]);
		});

		it("starts a new session only when its own config changes", async () => {
			const overlay = createOverlay({});
			expect(await overlay.diagnostics(file)).toEqual([]);
			overlay.filesChanged([
				{ file: `${root}/app/other/jsconfig.json`, kind: "changed" },
			]);
			expect(await overlay.diagnostics(file)).toEqual([]);
			expect(fake.state.openSessions).toBe(1);

			overlay.filesChanged([
				{ file: `${root}/app/lwc/jsconfig.json`, kind: "changed" },
			]);
			expect(await overlay.diagnostics(file)).toEqual([]);
			overlay.dispose();
			await vi.waitFor(() => expect(fake.state.openSessions).toBe(0));

			expect(reported()).toEqual([
				"open",
				`{"fileChanges":{"changed":["app/other/jsconfig.json"],"created":["app/other/jsconfig.json"]}}`,
				"open",
			]);
			expect(logs).toEqual([]);
		});

		it("starts a new session when a folder holding its config is deleted", async () => {
			const overlay = createOverlay({});
			expect(await overlay.diagnostics(file)).toEqual([]);
			// Only a prefix of the config's folder name.
			overlay.filesChanged([{ file: `${root}/app/lw`, kind: "deleted" }]);
			expect(await overlay.diagnostics(file)).toEqual([]);
			expect(fake.state.openSessions).toBe(1);

			overlay.filesChanged([{ file: `${root}/app`, kind: "deleted" }]);
			await overlay.diagnostics(file);
			overlay.dispose();

			expect(reported().filter((update) => update === "open")).toHaveLength(2);
		});

		it("reports the scripts of a folder created on disk, once a session runs", async () => {
			const overlay = createOverlay({});
			expect(await overlay.diagnostics(file)).toEqual([]);
			const folder = `${root}/app/lwc/moved`;
			for (const name of [
				"a/a.js",
				"a/a.html",
				"b/types.d.ts",
				"node_modules/x/x.js",
				".hidden/h.js",
			]) {
				fs.mkdirSync(path.dirname(`${folder}/${name}`), { recursive: true });
				fs.writeFileSync(`${folder}/${name}`, "");
			}
			fs.writeFileSync(`${root}/app/Ctl.cls`, "");
			// As after an install: only a project's own folders are walked.
			const dependency = `${root}/node_modules/pkg`;
			fs.mkdirSync(`${dependency}/lib`, { recursive: true });
			fs.writeFileSync(`${dependency}/lib/index.js`, "");
			const typings = `${root}/.sfdx/typings/lwc/apex.d.ts`;
			fs.mkdirSync(path.dirname(typings), { recursive: true });
			fs.writeFileSync(typings, "");
			overlay.filesChanged([
				{ file: folder, kind: "created" },
				{ file: `${root}/app/Ctl.cls`, kind: "created" },
				{ file: `${root}/app/lwc/gone`, kind: "created" },
				{ file: dependency, kind: "created" },
				{ file: `${dependency}/lib/index.js`, kind: "created" },
				{ file: `${root}/.git/hook.js`, kind: "created" },
				{ file: typings, kind: "created" },
			]);
			expect(await overlay.diagnostics(file)).toEqual([]);
			overlay.dispose();

			// Sorted: the folder walk's order is the file system's.
			const update = JSON.parse(reported()[1]);
			expect(update.fileChanges.created.sort()).toEqual([
				".sfdx/typings/lwc/apex.d.ts",
				"app/lwc/moved/a/a.js",
				"app/lwc/moved/b/types.d.ts",
			]);
			expect(update.fileChanges.changed.sort()).toEqual(
				update.fileChanges.created,
			);
		});
	});

	describe("sessions closed on purpose", () => {
		/** Typings with one more Apex module than any before: a session close. */
		let addedModules = 0;
		const withNewModule = () => {
			addedModules++;
			return typings(
				`${APEX}\npublic class Added${addedModules} { @AuraEnabled public static String go() { return null; } }`,
			);
		};

		/**
		 * Starts a diagnostics request, runs `close` while its query reads the
		 * snapshot, then lets the query go on. Each request makes one snapshot.
		 */
		const closeDuringQuery = async (
			overlay: ReturnType<typeof createOverlay>,
			close: () => void,
		) => {
			const id = fake.state.nextId;
			const reading = gate();
			fake.state.queryGates.set(id, reading.promise);
			const answer = overlay.diagnostics(file);
			await vi.waitFor(() => expect(events()).toContain(`query ${id}`));
			close();
			reading.open();
			return answer;
		};

		it("does not count closes for new modules as failures, however many", async () => {
			const overlay = createOverlay({});
			for (let close = 0; close < 5; close++) {
				expect(
					await closeDuringQuery(overlay, () =>
						overlay.setTypings(withNewModule()),
					),
				).toBeUndefined();
			}
			// Each close left the next request a new session, which answers.
			expect(await overlay.diagnostics(file)).toEqual([]);
			expect(logs).toEqual([]);
			expect(events().slice(-4)).toEqual([
				"release 5",
				"close []",
				"update 6 open",
				"query 6",
			]);
			overlay.dispose();
		});

		it("answers nothing, and logs nothing, when disposed during a query", async () => {
			const overlay = createOverlay({});
			expect(await overlay.diagnostics(file)).toEqual([]);
			expect(
				await closeDuringQuery(overlay, () => overlay.dispose()),
			).toBeUndefined();
			expect(await overlay.diagnostics(file)).toBeUndefined();
			expect(logs).toEqual([]);
			expect(events().slice(-2)).toEqual(["release 2", "close []"]);
		});

		it("does not close a session for idleness while a query runs", async () => {
			const overlay = createOverlay({ idleMs: 20 });
			// The first request starts the idle timer.
			expect(await overlay.diagnostics(file)).toEqual([]);
			const reading = gate();
			fake.state.queryGates.set(2, reading.promise);
			const answer = overlay.diagnostics(file);
			await vi.waitFor(() => expect(events()).toContain("query 2"));
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(events().at(-1)).toBe("query 2");

			reading.open();
			expect(await answer).toEqual([]);
			// Idle again once the query ends.
			await vi.waitFor(() => expect(events().at(-1)).toBe("close []"));
			expect(events().at(-2)).toBe("release 2");
			expect(logs).toEqual([]);
			overlay.dispose();
		});

		it("still counts real failures, which a close neither adds to nor clears", async () => {
			const overlay = createOverlay({});
			expect(await overlay.diagnostics(file)).toEqual([]);
			fake.state.failUpdate = true;
			expect(await overlay.diagnostics(file)).toBeUndefined();
			expect(await overlay.diagnostics(file)).toBeUndefined();
			fake.state.failUpdate = false;
			// A close between two failures: the query it interrupts fails, too.
			expect(
				await closeDuringQuery(overlay, () =>
					overlay.setTypings(withNewModule()),
				),
			).toBeUndefined();
			fake.state.failUpdate = true;
			expect(await overlay.diagnostics(file)).toBeUndefined();
			fake.state.failUpdate = false;

			// Three real failures in a row: the overlay stops asking.
			const asked = events().length;
			expect(await overlay.diagnostics(file)).toBeUndefined();
			expect(events()).toHaveLength(asked);
			expect(logs).toEqual(
				Array(3).fill("[tatzeroko] TypeScript 7: Error: update refused"),
			);
			overlay.dispose();
		});

		it("does not clear the count of real failures when a close ends an update", async () => {
			const overlay = createOverlay({});
			fake.state.failUpdate = true;
			expect(await overlay.diagnostics(file)).toBeUndefined();
			expect(await overlay.diagnostics(file)).toBeUndefined();
			fake.state.failUpdate = false;

			// Closed while it starts a session: no query runs, and nothing fails.
			const updating = gate();
			fake.state.updateGate = updating.promise;
			const answer = overlay.diagnostics(file);
			await vi.waitFor(() => expect(events()).toContain("update waits"));
			overlay.setTypings(withNewModule());
			fake.state.updateGate = undefined;
			updating.open();
			expect(await answer).toBeUndefined();

			fake.state.failUpdate = true;
			expect(await overlay.diagnostics(file)).toBeUndefined();
			fake.state.failUpdate = false;
			const asked = events().length;
			expect(await overlay.diagnostics(file)).toBeUndefined();
			expect(events()).toHaveLength(asked);
			overlay.dispose();
		});

		it("gives no answer from a session closed after its query read it", async () => {
			const overlay = createOverlay({});
			expect(await overlay.diagnostics(file)).toEqual([]);
			fake.state.afterQuery = () => {
				fake.state.afterQuery = undefined;
				overlay.setTypings(withNewModule());
			};
			expect(await overlay.diagnostics(file)).toBeUndefined();
			expect(await overlay.diagnostics(file)).toEqual([]);
			expect(logs).toEqual([]);
			overlay.dispose();
		});

		it("keeps answering with one session and one snapshot through many closes", async () => {
			const overlay = createOverlay({ idleMs: 5 });
			let answered = 0;
			for (let request = 1; request <= 120; request++) {
				if (request % 10 === 0) {
					expect(
						await closeDuringQuery(overlay, () =>
							overlay.setTypings(withNewModule()),
						),
					).toBeUndefined();
				} else {
					if (request % 7 === 0) {
						// Long enough for the idle timer to close the session.
						await new Promise((resolve) => setTimeout(resolve, 20));
					}
					expect(await overlay.diagnostics(file)).toEqual([]);
					answered++;
				}
				expect(fake.state.openSessions).toBeLessThanOrEqual(1);
				expect(fake.state.liveSnapshots).toBeLessThanOrEqual(1);
			}
			expect(answered).toBe(108);
			expect(logs).toEqual([]);

			overlay.dispose();
			await vi.waitFor(() => expect(fake.state.openSessions).toBe(0));
			expect(fake.state.liveSnapshots).toBe(0);
		});
	});

	/**
	 * A session the overlay replaces is abandoned at once: its snapshot is
	 * released then, not left to `api.close()`, which runs unawaited and is
	 * never checked. A close that is slow, or one that never settles, must not
	 * keep a replaced session's project, symbol and type registries alive.
	 */
	describe("replaced sessions", () => {
		/** Typings with one more module than any before: a replacement. */
		let addedModules = 0;
		const withNewModule = () => {
			addedModules++;
			return typings(
				`${APEX}\npublic class Kept${addedModules} { @AuraEnabled public static String go() { return null; } }`,
			);
		};
		const atRest = (options: { idleMs?: number; timeoutMs?: number } = {}) => {
			const overlay = createOverlay(options);
			return overlay;
		};

		it("releases a replaced session's snapshot before its close completes", async () => {
			const overlay = atRest();
			expect(await overlay.diagnostics(file)).toEqual([]);
			expect(fake.state.liveSnapshots).toBe(1);

			const closing = gate();
			fake.state.closeGate = closing.promise;
			overlay.setTypings(withNewModule());
			await vi.waitFor(() => expect(events()).toContain("close waits"));

			// The close has not finished, and the snapshot is already gone.
			expect(fake.state.liveSnapshots).toBe(0);
			expect(events()).toContain("release 1");

			fake.state.closeGate = undefined;
			closing.open();
			expect(await overlay.diagnostics(file)).toEqual([]);
			overlay.dispose();
		});

		it("keeps no replaced session's snapshot when closes never settle", async () => {
			const overlay = atRest();
			const closing = gate();
			fake.state.closeGate = closing.promise;

			let mostSnapshots = 0;
			for (let replacement = 0; replacement < 20; replacement++) {
				overlay.setTypings(withNewModule());
				expect(await overlay.diagnostics(file)).toEqual([]);
				mostSnapshots = Math.max(mostSnapshots, fake.state.liveSnapshots);
			}
			// One session's snapshot at most: the one the last request reads.
			expect(mostSnapshots).toBe(1);
			expect(fake.state.liveSnapshots).toBe(1);

			fake.state.closeGate = undefined;
			closing.open();
			overlay.dispose();
			await vi.waitFor(() => expect(fake.state.openSessions).toBe(0));
			expect(fake.state.liveSnapshots).toBe(0);
			expect(logs).toEqual([]);
		});

		it("keeps one session and one snapshot at rest, and answers from it", async () => {
			const overlay = atRest();
			expect(await overlay.diagnostics(file)).toEqual([]);
			expect(await overlay.hover(file, 0)).toBeUndefined();
			expect(fake.state.openSessions).toBe(1);
			expect(fake.state.liveSnapshots).toBe(1);
			expect(events()).toEqual([
				"update 1 open",
				"query 1",
				"update 2",
				"release 1",
				"hover 2",
			]);
			overlay.dispose();
		});
	});

	/**
	 * A refused release leaves the snapshot on the server: the client has
	 * already disposed it, and nothing else frees it but stopping the session.
	 * A session whose release was refused is closed once the request that saw
	 * it has answered, so repeated refusals cannot accumulate.
	 */
	describe("failed releases", () => {
		it("stops a session whose release was refused, leaving nothing on its server", async () => {
			const overlay = createOverlay({});
			expect(await overlay.diagnostics(file)).toEqual([]);
			expect(fake.state.serverSnapshots).toBe(1);
			fake.state.failRelease = true;

			for (let request = 0; request < 20; request++) {
				open.set(file, `${SCRIPT}// edited ${request}\n`);
				overlay.documentChanged(file);
				// Every request answers: a refused release is not a failure.
				expect(await overlay.diagnostics(file)).toEqual([]);
				// The session is stopped after the request, which frees what
				// its server still held; a new one may start for the next.
				await vi.waitFor(() =>
					expect(fake.state.serverSnapshots).toBeLessThanOrEqual(1),
				);
				expect(fake.state.liveSnapshots).toBeLessThanOrEqual(1);
			}

			expect(fake.state.serverSnapshots).toBe(1);
			expect(fake.state.openSessions).toBe(1);
			// One line per refused release: the session that saw it is closed.
			expect(logs).toHaveLength(10);
			overlay.dispose();
			await vi.waitFor(() => expect(fake.state.serverSnapshots).toBe(0));
			expect(fake.state.liveSnapshots).toBe(0);
		});

		it("keeps one session and one snapshot once releases succeed again", async () => {
			const overlay = createOverlay({});
			expect(await overlay.diagnostics(file)).toEqual([]);
			fake.state.failRelease = true;
			for (let request = 0; request < 10; request++) {
				open.set(file, `${SCRIPT}// edited ${request}\n`);
				overlay.documentChanged(file);
				expect(await overlay.diagnostics(file)).toEqual([]);
				await vi.waitFor(() =>
					expect(fake.state.serverSnapshots).toBeLessThanOrEqual(1),
				);
			}
			fake.state.failRelease = false;

			open.set(file, `${SCRIPT}// edited once more\n`);
			overlay.documentChanged(file);
			expect(await overlay.diagnostics(file)).toEqual([]);
			expect(fake.state.openSessions).toBe(1);
			expect(fake.state.liveSnapshots).toBe(1);
			expect(fake.state.serverSnapshots).toBe(1);
			overlay.dispose();
			await vi.waitFor(() => expect(fake.state.serverSnapshots).toBe(0));
		});

		it("keeps no replaced snapshot when its release succeeds", async () => {
			const overlay = createOverlay({});
			expect(await overlay.diagnostics(file)).toEqual([]);
			open.set(file, `${SCRIPT}// edited\n`);
			overlay.documentChanged(file);
			expect(await overlay.diagnostics(file)).toEqual([]);
			// The server freed the replaced snapshot and holds this one only.
			expect(fake.state.serverSnapshots).toBe(1);
			expect(fake.state.liveSnapshots).toBe(1);
			overlay.dispose();
			await vi.waitFor(() => expect(fake.state.serverSnapshots).toBe(0));
			expect(fake.state.liveSnapshots).toBe(0);
		});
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
