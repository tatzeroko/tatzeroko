import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ProjectTypings } from "@tatzeroko/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApexBackendKind } from "../src/apex-backend";
import {
	createWorkspaceService,
	type WorkspaceService,
} from "../src/workspace";
import { loadApex } from "./apex";

/**
 * Every `readFile` of the service's own module passes through `hook` when one
 * is set, which may delay, reorder or fail it. The scan's directory walk is
 * core's and reads the disk directly.
 */
const reads = vi.hoisted(() => ({
	hook: undefined as
		| ((file: string, read: () => Promise<string>) => Promise<string>)
		| undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const readFile = ((file: unknown, ...rest: unknown[]) => {
		const read = () =>
			(actual.readFile as (...args: unknown[]) => Promise<string>)(
				file,
				...rest,
			);
		return reads.hook && typeof file === "string"
			? reads.hook(file, read)
			: read();
	}) as typeof actual.readFile;
	return { ...actual, readFile, default: { ...actual, readFile } };
});

/** Files read in one batch (`READ_CONCURRENCY` in indexing.ts). */
const BATCH = 32;
/** Enough classes for several batches and a partial last one. */
const CLASSES = 3 * BATCH + 7;

const className = (index: number) => `C${String(index).padStart(3, "0")}`;
const classText = (index: number) =>
	`public class ${className(index)} {\n\t@AuraEnabled public static Integer v${index}() { return ${className((index + 1) % CLASSES)}.v${(index + 1) % CLASSES}(); }\n}\n`;

/** A promise that reads may wait on until the test opens it. */
const createGate = () => {
	let open: () => void = () => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { opened, open };
};

/** Waits for a condition the service reaches on its own, such as a read. */
const until = async (condition: () => boolean): Promise<void> => {
	for (let tries = 0; !condition(); tries++) {
		if (tries > 2000) {
			throw new Error("timed out waiting for the start to get there");
		}
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
};

describe.each<ApexBackendKind>([
	"native",
	"wasm",
])("WorkspaceService start with reads delayed (%s)", (kind) => {
	let base: string;
	let service: WorkspaceService | undefined;
	let published: ReadonlyArray<ProjectTypings>[];
	/** Each read's start, and each batch the engine indexes, in order. */
	let events: string[];
	let disposeCalled: number;

	const classFile = (index: number) =>
		path.join(base, `app/classes/${className(index)}.cls`);
	const write = (file: string, text: string) => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
	};
	/** The class a call in class `from` resolves to, by file. */
	const definitionOf = (from: number, name: string) => {
		const text = fs.existsSync(classFile(from))
			? fs.readFileSync(classFile(from), "utf8")
			: classText(from);
		return service
			?.definitions(classFile(from), text, text.indexOf(name))
			.map(({ file }) => path.basename(file));
	};

	/** A service whose engine records each `indexFiles` call in `events`. */
	const start = () => {
		const apex = loadApex(kind);
		const runtime = apex.runtime;
		const recording = new Proxy(runtime, {
			get(target, key, receiver) {
				if (key !== "createSemanticWorkspace") {
					const value = Reflect.get(target, key, receiver);
					return typeof value === "function" ? value.bind(target) : value;
				}
				return (
					...args: Parameters<typeof runtime.createSemanticWorkspace>
				) => {
					const workspace = target.createSemanticWorkspace(...args);
					return new Proxy(workspace, {
						get(inner, name, innerReceiver) {
							if (name === "indexFiles") {
								return (files: Parameters<typeof inner.indexFiles>[0]) => {
									events.push(
										`index ${files.map(([file]) => path.basename(file)).join(",")}${disposeCalled ? " after dispose" : ""}`,
									);
									return inner.indexFiles(files);
								};
							}
							if (name === "dispose") {
								return () => {
									events.push("dispose engine");
									inner.dispose();
								};
							}
							const value = Reflect.get(inner, name, innerReceiver);
							return typeof value === "function" ? value.bind(inner) : value;
						},
					});
				};
			},
		});
		service = createWorkspaceService({
			apex: { ...apex, runtime: recording },
			roots: [base],
			onTypings: (projects) => published.push(projects),
		});
		return service;
	};

	/** What a start leaves: declarations and each class's call resolved. */
	const answers = () => ({
		typings: JSON.stringify(published.at(-1)),
		calls: Array.from({ length: CLASSES }, (_, index) =>
			definitionOf(index, `${className((index + 1) % CLASSES)}.v`),
		),
		files: service?.status().lastScan?.files,
	});

	beforeEach(() => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz ls ")));
		write(
			path.join(base, "sfdx-project.json"),
			'{"packageDirectories":[{"path":"app"}]}',
		);
		for (let index = 0; index < CLASSES; index++) {
			write(classFile(index), classText(index));
		}
		published = [];
		events = [];
		disposeCalled = 0;
		reads.hook = (file, read) => {
			events.push(`read ${path.basename(file)}`);
			return read();
		};
	});

	afterEach(async () => {
		reads.hook = undefined;
		await service?.dispose();
		service = undefined;
		fs.rmSync(base, { recursive: true, force: true });
	});

	it("reads the next batch while one is indexed, and no further ahead", async () => {
		await start().initialize();

		const indexed = events.filter((event) => event.startsWith("index"));
		expect(indexed).toHaveLength(Math.ceil(CLASSES / BATCH));
		// Each batch but the last: the batch after it is read before it is
		// indexed, and the one after that only once it has been.
		for (let batch = 0; batch + 1 < indexed.length; batch++) {
			const indexedAt = events.indexOf(indexed[batch]);
			const nextFirstRead = events.indexOf(
				`read ${className((batch + 1) * BATCH)}.cls`,
			);
			expect(nextFirstRead).toBeLessThan(indexedAt);
			const laterFirst = (batch + 2) * BATCH;
			if (laterFirst < CLASSES) {
				expect(
					events.indexOf(`read ${className(laterFirst)}.cls`),
				).toBeGreaterThan(indexedAt);
			}
		}

		let outstanding = 0;
		let most = 0;
		reads.hook = async (_file, read) => {
			most = Math.max(most, ++outstanding);
			try {
				return await read();
			} finally {
				outstanding--;
			}
		};
		await service?.initialize();
		expect(most).toBeGreaterThan(1);
		expect(most).toBeLessThanOrEqual(BATCH);
	});

	it("answers the same when reads finish late and out of order", async () => {
		await start().initialize();
		const inOrder = answers();
		expect(inOrder.calls.every((call) => call?.length === 1)).toBe(true);
		const firstEvents = events.filter((event) => event.startsWith("index"));
		await service?.dispose();

		// Later files finish first, within and across batches.
		published = [];
		events = [];
		reads.hook = async (file, read) => {
			const index = Number(path.basename(file).slice(1, 4));
			const text = await read();
			await new Promise((resolve) =>
				setTimeout(resolve, Number.isNaN(index) ? 0 : (CLASSES - index) % 9),
			);
			events.push(`read ${path.basename(file)}`);
			return text;
		};
		await start().initialize();

		expect(answers()).toEqual(inOrder);
		expect(events.filter((event) => event.startsWith("index"))).toEqual(
			firstEvents,
		);
	});

	it("leaves out a file deleted, and adds one created, while a batch is read ahead", async () => {
		const gate = createGate();
		const deleted = 1 * BATCH + 5;
		const created = path.join(base, "app/classes/Late.cls");
		const LATE =
			"public class Late {\n\tpublic static Integer late() { return 1; }\n}\n";
		let gotThere = false;
		reads.hook = async (file, read) => {
			// The second batch waits; the first is indexed meanwhile.
			const index = Number(path.basename(file).slice(1, 4));
			if (index >= BATCH && index < 2 * BATCH) {
				gotThere = true;
				await gate.opened;
			}
			return read();
		};

		const initialized = start().initialize();
		await until(() => gotThere);
		fs.rmSync(classFile(deleted));
		write(created, LATE);
		service?.filesChanged([classFile(deleted), created]);
		gate.open();
		await initialized;
		await service?.idle();

		const caller = `public class Caller {\n\tvoid go() { ${className(deleted)}.v${deleted}(); Late.late(); }\n}\n`;
		const at = (name: string) =>
			service
				?.definitions(
					path.join(base, "app/classes/Caller.cls"),
					caller,
					caller.indexOf(name),
				)
				.map(({ file }) => path.basename(file));
		expect(at(`v${deleted}`)).toEqual([]);
		expect(at("late")).toEqual(["Late.cls"]);
	});

	it("keeps editor text of a metadata file changed while its batch is read ahead", async () => {
		// Metadata references load in the second stage, into the workspace
		// already current, so only the open text at indexing time decides.
		const FOO =
			"public class Foo {\n\t@InvocableMethod public static void run() {}\n}\n";
		const flow = (padding: string) =>
			`<?xml version="1.0" encoding="UTF-8"?>\n<Flow xmlns="http://soap.sforce.com/2006/04/metadata">${padding}\n    <actionCalls>\n        <actionName>Foo</actionName>\n        <actionType>apex</actionType>\n    </actionCalls>\n</Flow>\n`;
		const SAVED = flow("");
		const EDITED = flow("\n    <!-- a comment the user just typed -->");
		write(path.join(base, "app/classes/Foo.cls"), FOO);
		const flows = Array.from({ length: BATCH + 8 }, (_, index) =>
			path.join(
				base,
				`app/flows/F${String(index).padStart(3, "0")}.flow-meta.xml`,
			),
		);
		for (const file of flows) {
			write(file, SAVED);
		}

		// The first flow of the second batch of flows: read while the first
		// batch of flows is indexed.
		const gate = createGate();
		let flowReads = 0;
		let held: string | undefined;
		reads.hook = async (file, read) => {
			if (file.endsWith(".flow-meta.xml") && flowReads++ === BATCH) {
				held = file;
				await gate.opened;
			}
			return read();
		};
		const initialized = start().initialize();
		await until(() => held !== undefined);
		const edited = held as string;
		service?.documentChanged(edited, EDITED);
		gate.open();
		await initialized;
		await service?.idle();

		const uses = await service?.references(
			path.join(base, "app/classes/Foo.cls"),
			FOO,
			FOO.indexOf("Foo"),
		);
		expect(
			(uses ?? [])
				.filter(({ file }) => file === edited)
				.map(({ offset }) => offset),
		).toEqual([EDITED.indexOf("Foo</actionName>")]);
	});

	it("leaves out a file that fails to read in a batch read ahead, and logs it", async () => {
		const logs: string[] = [];
		const failing = classFile(2 * BATCH + 1);
		reads.hook = async (file, read) => {
			if (file === failing) {
				await new Promise((resolve) => setTimeout(resolve, 5));
				throw Object.assign(new Error("denied"), { code: "EACCES" });
			}
			return read();
		};
		const apex = loadApex(kind);
		service = createWorkspaceService({
			apex,
			roots: [base],
			onTypings: (projects) => published.push(projects),
			log: (message) => logs.push(message),
		});
		await service.initialize();

		expect(logs).toEqual([`[tatzeroko] cannot read ${failing}: EACCES`]);
		expect(definitionOf(2 * BATCH, `${className(2 * BATCH + 1)}.v`)).toEqual(
			[],
		);
		expect(
			definitionOf(2 * BATCH + 1, `${className(2 * BATCH + 2)}.v`),
		).toEqual([`${className(2 * BATCH + 2)}.cls`]);
	});

	it("ends a start whose indexing fails twice only once the batch read ahead has been read", async () => {
		// 40 components after the 103 classes: the fourth batch holds 25 of
		// them, the fifth the other 15.
		const components = Array.from({ length: 40 }, (_, index) =>
			path.join(base, `app/lwc/cmp${index}/cmp${index}.js`),
		);
		for (const [index, file] of components.entries()) {
			write(file, `export default class Cmp${index} {}\n`);
		}
		// A text every index fails on, even after Apex is stopped and the batch
		// given again; awaiting it must not fail.
		const poisoned = new Proxy(
			{},
			{
				get(_target, key) {
					if (key === "then") {
						return undefined;
					}
					throw new Error("injected index failure");
				},
			},
		) as unknown as string;
		const gate = createGate();
		let componentReads = 0;
		let held = 0;
		reads.hook = async (file, read) => {
			if (!file.endsWith(".js")) {
				return read();
			}
			const order = componentReads++;
			if (order === 0) {
				return poisoned;
			}
			if (order >= 25) {
				held++;
				await gate.opened;
			}
			return read();
		};
		const logs: string[] = [];
		service = createWorkspaceService({
			apex: loadApex(kind),
			roots: [base],
			onTypings: (projects) => published.push(projects),
			log: (message) => logs.push(message),
		});

		let settled = false;
		const initialized = service.initialize().then(() => {
			settled = true;
		});
		await until(() => held === 15);
		await until(() => logs.some((message) => message.includes("injected")));
		// The failed task waits for the reads it started.
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(settled).toBe(false);

		gate.open();
		await initialized;
		expect(logs).toEqual([
			expect.stringContaining("Apex engine failed"),
			expect.stringContaining("injected index failure"),
		]);
	});

	it("reads no more folders once it was disposed while adding them", async () => {
		await start().initialize();
		const added = ["first", "second"].map((name) =>
			path.join(base, "..", `${path.basename(base)}-${name}`),
		);
		for (const [index, folder] of added.entries()) {
			write(
				path.join(folder, "sfdx-project.json"),
				'{"packageDirectories":[{"path":"src"}]}',
			);
			write(
				path.join(folder, `src/classes/Added${index}.cls`),
				`public class Added${index} {}\n`,
			);
		}
		const gate = createGate();
		let held = false;
		const started: string[] = [];
		reads.hook = async (file, read) => {
			started.push(path.basename(file));
			if (file.endsWith("Added0.cls")) {
				held = true;
				await gate.opened;
			}
			return read();
		};

		try {
			service?.workspaceFoldersChanged(added, []);
			await until(() => held);
			const disposed = service?.dispose();
			gate.open();
			await disposed;

			expect(started).toContain("Added0.cls");
			expect(started).not.toContain("Added1.cls");
		} finally {
			for (const folder of added) {
				fs.rmSync(folder, { recursive: true, force: true });
			}
			service = undefined;
		}
	});

	it("indexes nothing read after it was disposed", async () => {
		const gate = createGate();
		let held = 0;
		reads.hook = async (file, read) => {
			events.push(`read ${path.basename(file)}`);
			const index = Number(path.basename(file).slice(1, 4));
			if (index >= BATCH && index < 2 * BATCH) {
				held++;
				await gate.opened;
			}
			return read();
		};

		start();
		// An open document would be indexed after the first stage.
		service?.documentChanged(classFile(0), classText(0));
		const initialized = service?.initialize();
		await until(() => held === BATCH);
		await until(() => events.some((event) => event.startsWith("index")));
		disposeCalled++;
		const disposed = service?.dispose();
		gate.open();
		await initialized;
		await disposed;

		const indexed = events.filter((event) => event.startsWith("index"));
		expect(indexed).toHaveLength(1);
		expect(indexed.some((event) => event.endsWith("after dispose"))).toBe(
			false,
		);
		expect(
			events.some((event) => event === `read ${className(2 * BATCH)}.cls`),
		).toBe(false);
		// The fresh engine never became current, and was freed once.
		expect(events.filter((event) => event === "dispose engine")).toHaveLength(
			1,
		);
		expect(published).toEqual([]);
		service = undefined;
	});
});
