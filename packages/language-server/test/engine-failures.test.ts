import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { normalizePath } from "@tatzeroko/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApexBackendKind } from "../src/apex-backend";
import {
	createWorkspaceService,
	type WorkspaceService,
} from "../src/workspace";
import { loadApex } from "./apex";
import { recordApex } from "./engine-records";

const A = "public class A { public static void foo() {} }\n";
const B = "public class B { void b() { A.foo(); } }\n";

/** Lets deferred disposals, which wait on settled searches, run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * An Apex engine that fails with an ordinary error, not a WebAssembly trap,
 * in a workspace that is not current: one a rescan is loading, or one a
 * rescan replaced while a reference search read it. Only the failing
 * engine is stopped and freed, once; the current engine and the store of
 * open documents are not part of the failure. The current engine's own
 * failure still replaces the store.
 */
describe.each<ApexBackendKind>([
	"native",
	"wasm",
])("WorkspaceService when an engine that is not current fails (%s)", (kind) => {
	let root: string;
	let service: WorkspaceService | undefined;
	let logged: string[];
	const at = (file: string) => normalizePath(`${root}/${file}`);

	beforeEach(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz fail ")));
		const files: Record<string, string> = {
			"sfdx-project.json": '{"packageDirectories":[{"path":"app"}]}',
			"app/classes/A.cls": A,
			"app/classes/B.cls": B,
		};
		for (const [file, text] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(at(file)), { recursive: true });
			fs.writeFileSync(at(file), text);
		}
		logged = [];
	});

	afterEach(async () => {
		await service?.dispose();
		service = undefined;
		fs.rmSync(root, { recursive: true, force: true });
	});

	/**
	 * A started service with `A.cls` open; its first engine is current.
	 * `prepare` sees each engine as it is made.
	 */
	const start = async (prepare?: Parameters<typeof recordApex>[1]) => {
		const recorded = recordApex(loadApex(kind), prepare);
		const started = createWorkspaceService({
			roots: [root],
			onTypings: () => {},
			log: (message) => logged.push(message),
			delayMs: 0,
			apex: recorded.apex,
		});
		service = started;
		await started.initialize();
		started.documentChanged(at("app/classes/A.cls"), A, { version: 1 });
		await started.idle();
		expect(started.status().apexEngine?.openDocuments).toBe(1);
		return { service: started, ...recorded };
	};

	const rescan = async (started: WorkspaceService) => {
		started.filesChanged([at("sfdx-project.json")]);
		await started.idle();
		await settle();
	};

	/** Reports that Apex is not answered. */
	const failures = () =>
		logged.filter((line) => line.includes("Apex is not answered"));

	/** Engine 2, which a rescan makes, fails on its first index call. */
	const failSecond: Parameters<typeof recordApex>[1] = (engine, number) => {
		if (number === 2) {
			engine.nextIndex = () => {
				throw new Error("engine 2 fails");
			};
		}
	};

	it("frees a rescan's engine that fails while its first stage loads, once", async () => {
		const { service, engines } = await start(failSecond);

		await rescan(service);

		expect(service.status().apexEngine?.failure).toBe("engine 2 fails");
		expect(engines.map(({ disposed }) => disposed)).toEqual([1, 1]);

		await service.dispose();
		expect(engines.map(({ disposed }) => disposed)).toEqual([1, 1]);
	});

	it("keeps the open documents' store when a rescan's engine fails", async () => {
		const { service, engines, stores } = await start(failSecond);

		await rescan(service);
		expect(engines).toHaveLength(2);
		expect(service.status().apexEngine?.failure).toBe("engine 2 fails");
		expect(stores.map(({ disposed }) => disposed)).toEqual([0]);
		expect(stores[0]?.size()).toBe(1);

		// The next rescan's engine answers with the open document still kept.
		await rescan(service);
		expect(service.status().apexEngine).not.toHaveProperty("failure");
		expect(service.status().apexEngine?.openDocuments).toBe(1);
	});

	it("leaves the current engine and store alone when a replaced engine fails in a search", async () => {
		const { service, engines, stores } = await start();

		// A search on engine 1 waits on its read of B.cls.
		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let reading = false;
		const searching = service.references(
			at("app/classes/A.cls"),
			A,
			A.indexOf("foo"),
			async (file) => {
				const text = await service.readText(file);
				reading = true;
				await held;
				return text;
			},
		);
		while (!reading) {
			await new Promise((resolve) => setTimeout(resolve, 1));
		}

		// A rescan makes engine 2 current meanwhile; engine 1 then fails.
		await rescan(service);
		expect(engines).toHaveLength(2);
		expect(engines.map(({ disposed }) => disposed)).toEqual([0, 0]);
		(engines[0] as (typeof engines)[number]).occurrencesError = new Error(
			"engine 1 fails",
		);
		release();
		expect(await searching).toEqual([]);
		await settle();

		expect(service.status().apexEngine).not.toHaveProperty("failure");
		expect(service.status().apexEngine?.openDocuments).toBe(1);
		expect(stores.map(({ disposed }) => disposed)).toEqual([0]);
		expect(failures()).toEqual([]);
		expect(logged).toContainEqual(
			expect.stringContaining("replaced Apex engine: engine 1 fails"),
		);
		expect(engines.map(({ disposed }) => disposed)).toEqual([1, 0]);

		await service.dispose();
		expect(engines.map(({ disposed }) => disposed)).toEqual([1, 1]);
	});

	it("replaces the store and frees the engine, once, when the current engine fails in a search", async () => {
		const { service, engines, stores } = await start();
		(engines[0] as (typeof engines)[number]).occurrencesError = new Error(
			"engine 1 fails",
		);

		expect(
			await service.references(at("app/classes/A.cls"), A, A.indexOf("foo")),
		).toEqual([]);

		expect(service.status().apexEngine?.failure).toBe("engine 1 fails");
		expect(failures()).toEqual([expect.stringContaining("engine 1 fails")]);
		expect(stores.map(({ disposed }) => disposed)).toEqual([1, 0]);
		// Open documents enter the new store with their next change.
		expect(stores[1]?.size()).toBe(0);
		expect(engines.map(({ disposed }) => disposed)).toEqual([1]);

		await service.dispose();
		expect(engines.map(({ disposed }) => disposed)).toEqual([1]);
	});
});
