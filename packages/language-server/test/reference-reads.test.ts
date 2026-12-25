import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApexBackendKind } from "../src/apex-backend";
import {
	createWorkspaceService,
	type WorkspaceService,
} from "../src/workspace";
import { loadApex } from "./apex";

/** Classes that call `Svc.foo`: more than the reads a search keeps going. */
const USERS = 40;
/** Reads a search has going at most: the file searched and those ahead. */
const MOST_READS = 9;

const SVC = "public class Svc {\n\tpublic static void foo() {}\n}\n";
const userName = (index: number) => `U${String(index).padStart(2, "0")}`;
const userText = (index: number) =>
	`public class ${userName(index)} {\n\tvoid go() { Svc.foo(); }\n}\n`;
/** The same call two lines lower, so every offset after it moves. */
const movedText = (index: number) =>
	`public class ${userName(index)} {\n\tvoid before() {}\n\n\tvoid go() { Svc.foo(); }\n}\n`;

/** Classes that read a custom label: the label search's candidates. */
const LABEL_USERS = 30;
const LABELS =
	"<CustomLabels><labels><fullName>Greeting</fullName></labels></CustomLabels>";
const labelUserText = (index: number) =>
	`public class L${String(index).padStart(2, "0")} {\n\tString s = Label.Greeting;\n}\n`;

type Read = (file: string) => Promise<string | undefined>;

/** `read`, one read at a time in the order asked, as a search read before. */
const oneAtATime = (read: Read): Read => {
	let previous: Promise<unknown> = Promise.resolve();
	return (file) => {
		const reading = previous.then(() => read(file));
		previous = reading;
		return reading;
	};
};

/** A promise that reads may wait on until the test opens it. */
const createGate = () => {
	let open: () => void = () => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { opened, open };
};

/** Waits for a condition the search reaches on its own, such as a read. */
const until = async (condition: () => boolean): Promise<void> => {
	for (let tries = 0; !condition(); tries++) {
		if (tries > 2000) {
			throw new Error("timed out waiting for the search to get there");
		}
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
};

const settledYet = async (promise: Promise<unknown>) => {
	let settled = false;
	void promise.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	await new Promise((resolve) => setTimeout(resolve, 20));
	return settled;
};

describe.each<ApexBackendKind>([
	"native",
	"wasm",
])("references with candidate reads delayed (%s)", (kind) => {
	let base: string;
	let service: WorkspaceService;
	let logs: string[];

	const svc = () => path.join(base, "app/classes/Svc.cls");
	const user = (index: number) =>
		path.join(base, `app/classes/${userName(index)}.cls`);
	const labelUser = (index: number) =>
		path.join(base, `app/classes/L${String(index).padStart(2, "0")}.cls`);
	const write = (file: string, text: string) => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
	};

	/** Uses of `Svc.foo` found, as `file name:offset`, asked at its declaration. */
	const search = async (read?: Read) => {
		const found = await service.references(
			svc(),
			SVC,
			SVC.indexOf("foo"),
			read,
		);
		return found
			.map(({ file, offset }) => `${path.basename(file, ".cls")}:${offset}`)
			.sort();
	};
	const callIn = (text: string) => text.indexOf("foo();");
	const everyUse = () =>
		Array.from(
			{ length: USERS },
			(_, index) => `${userName(index)}:${callIn(userText(index))}`,
		).sort();

	beforeEach(async () => {
		base = fs.mkdtempSync(path.join(os.tmpdir(), "tz refs "));
		write(
			path.join(base, "sfdx-project.json"),
			'{"packageDirectories":[{"path":"app"}]}',
		);
		write(svc(), SVC);
		for (let index = 0; index < USERS; index++) {
			write(user(index), userText(index));
		}
		write(path.join(base, "app/labels/CustomLabels.labels-meta.xml"), LABELS);
		for (let index = 0; index < LABEL_USERS; index++) {
			write(labelUser(index), labelUserText(index));
		}
		logs = [];
		service = createWorkspaceService({
			apex: loadApex(kind),
			roots: [base],
			onTypings: () => {},
			log: (message) => logs.push(message),
		});
		await service.initialize();
		await service.idle();
		expect(await search()).toEqual(everyUse());
	});

	afterEach(async () => {
		await service.dispose();
		fs.rmSync(base, { recursive: true, force: true });
	});

	it("reads candidates together, a bounded number at once, and answers as when read in order", async () => {
		let outstanding = 0;
		let mostOutstanding = 0;
		let order = 0;
		// Each read finishes later the earlier it started: the last read
		// first, as on a disk that answers out of order.
		const found = await search(async (file) => {
			outstanding++;
			mostOutstanding = Math.max(mostOutstanding, outstanding);
			const delay = MOST_READS - (order++ % MOST_READS);
			await new Promise((resolve) => setTimeout(resolve, delay));
			outstanding--;
			return service.readText(file);
		});
		expect(found).toEqual(everyUse());
		expect(mostOutstanding).toBeGreaterThan(1);
		expect(mostOutstanding).toBeLessThanOrEqual(MOST_READS);
	});

	it("answers in the same order as reads made one at a time, for methods and labels alike", async () => {
		// Each read finishes later the earlier it started.
		let order = 0;
		const scrambled: Read = async (file) => {
			const delay = MOST_READS - (order++ % MOST_READS);
			await new Promise((resolve) => setTimeout(resolve, delay));
			return service.readText(file);
		};
		const questions: [string, string, number][] = [
			[svc(), SVC, SVC.indexOf("foo")],
			[labelUser(0), labelUserText(0), labelUserText(0).indexOf("Greeting")],
		];
		for (const [file, text, offset] of questions) {
			const inOrder = await service.references(
				file,
				text,
				offset,
				oneAtATime((read) => service.readText(read)),
			);
			expect(inOrder.length).toBeGreaterThanOrEqual(LABEL_USERS);
			expect(await service.references(file, text, offset, scrambled)).toEqual(
				inOrder,
			);
		}
	});

	it("leaves out a file that cannot be read, and answers for the others", async () => {
		const found = await search((file) =>
			file === user(7) ? Promise.resolve(undefined) : service.readText(file),
		);
		expect(found).toEqual(
			everyUse().filter((use) => !use.startsWith(`${userName(7)}:`)),
		);
	});

	it("reads an open candidate's editor text, not the disk's", async () => {
		service.documentChanged(user(5), movedText(5));
		await service.idle();
		expect(await search()).toEqual(
			[
				...everyUse().filter((use) => !use.startsWith(`${userName(5)}:`)),
				`${userName(5)}:${callIn(movedText(5))}`,
			].sort(),
		);
	});

	it("leaves out a file edited while its read was pending, and answers for it on the next search", async () => {
		const gate = createGate();
		let isHeld = false;
		// The read gets the text before the edit, then waits for it.
		const searching = search(async (file) => {
			const text = await service.readText(file);
			if (file === user(20)) {
				isHeld = true;
				await gate.opened;
			}
			return text;
		});
		await until(() => isHeld);
		service.documentChanged(user(20), movedText(20));
		await service.idle();
		gate.open();

		// Neither the old offset against the new declarations nor the new one.
		expect(await searching).toEqual(
			everyUse().filter((use) => !use.startsWith(`${userName(20)}:`)),
		);
		await service.idle();
		expect(await search()).toEqual(
			[
				...everyUse().filter((use) => !use.startsWith(`${userName(20)}:`)),
				`${userName(20)}:${callIn(movedText(20))}`,
			].sort(),
		);
	});

	describe("a closed candidate read but not yet searched", () => {
		/**
		 * A search whose first read waits for `gate`, and the third file it
		 * reads, once that read has finished: searched in candidate order,
		 * that file is searched only after the gate opens.
		 */
		const startHeld = async () => {
			const gate = createGate();
			const requested: string[] = [];
			const finished = new Set<string>();
			const searching = search(async (file) => {
				requested.push(file);
				const text = await service.readText(file);
				finished.add(file);
				if (file === requested[0]) {
					await gate.opened;
				}
				return text;
			});
			await until(() => requested.length >= 3 && finished.has(requested[2]));
			const file = requested[2];
			const index = Number(path.basename(file, ".cls").slice(1));
			const name = userName(index);
			const others = everyUse().filter((use) => !use.startsWith(`${name}:`));
			return { gate, searching, file, index, name, others };
		};

		it("leaves it out when its change on disk was indexed in between, and finds it next", async () => {
			const { gate, searching, file, index, name, others } = await startHeld();
			write(file, movedText(index));
			service.filesChanged([file]);
			await service.idle();
			gate.open();

			// Its text no longer matches the indexed revision.
			expect(await searching).toEqual(others);
			await service.idle();
			expect(await search()).toEqual(
				[...others, `${name}:${callIn(movedText(index))}`].sort(),
			);
		});

		it("answers from the text read while the index still holds it, though the disk changed since", async () => {
			const { gate, searching, file, index, name, others } = await startHeld();
			// No watcher event yet: the index and the read agree.
			write(file, movedText(index));
			gate.open();

			expect(await searching).toEqual(everyUse());
			service.filesChanged([file]);
			await service.idle();
			expect(await search()).toEqual(
				[...others, `${name}:${callIn(movedText(index))}`].sort(),
			);
		});

		it("leaves it out when it was opened with other text in between, and finds it next", async () => {
			const { gate, searching, file, index, name, others } = await startHeld();
			service.documentChanged(file, movedText(index));
			await service.idle();
			gate.open();

			expect(await searching).toEqual(others);
			await service.idle();
			expect(await search()).toEqual(
				[...others, `${name}:${callIn(movedText(index))}`].sort(),
			);
		});
	});

	it("ends a search the engine fails during only once the reads it started have settled", async () => {
		const gate = createGate();
		let held = 0;
		// Text that fails any engine that reads it.
		const poisoned = new Proxy(
			{},
			{
				get(_, key) {
					if (key === "then") {
						return undefined;
					}
					throw new Error("injected search failure");
				},
			},
		) as unknown as string;
		const searching = search(async (file) => {
			if (file === user(2)) {
				return poisoned;
			}
			const text = await service.readText(file);
			if (file >= user(10)) {
				held++;
				await gate.opened;
			}
			return text;
		});
		await until(() => held > 0);
		expect(await settledYet(searching)).toBe(false);
		gate.open();

		expect(await searching).toEqual([]);
		expect(logs.some((log) => log.includes("injected search failure"))).toBe(
			true,
		);
	});

	it("is disposed only once a search's reads have settled, and the search still answers", async () => {
		const gate = createGate();
		let held = 0;
		const searching = search(async (file) => {
			const text = await service.readText(file);
			held++;
			await gate.opened;
			return text;
		});
		await until(() => held > 0);
		const disposing = service.dispose();
		expect(await settledYet(disposing)).toBe(false);
		gate.open();

		await disposing;
		// Answered from the engine as it was when the search began.
		expect(await searching).toEqual(everyUse());
	});

	it("asks no candidate once its signal is aborted, for methods and labels alike, without waiting for reads in flight", async () => {
		const questions: [string, string, number][] = [
			[svc(), SVC, SVC.indexOf("foo")],
			[labelUser(0), labelUserText(0), labelUserText(0).indexOf("Greeting")],
		];
		for (const [file, text, offset] of questions) {
			const controller = new AbortController();
			const hanging = createGate();
			let reads = 0;
			// The fourth read never settles while the search runs.
			const searching = service.references(
				file,
				text,
				offset,
				(read) => {
					reads++;
					return reads === 4
						? hanging.opened.then(() => service.readText(read))
						: service.readText(read);
				},
				controller.signal,
			);
			await until(() => reads >= 4);
			controller.abort();
			const readsAtAbort = reads;
			expect(await settledYet(searching)).toBe(true);
			expect(await searching).toEqual([]);
			expect(reads).toBe(readsAtAbort);
			hanging.open();
		}
	});

	it("reads nothing for a signal aborted before it starts", async () => {
		let reads = 0;
		const found = await service.references(
			svc(),
			SVC,
			SVC.indexOf("foo"),
			(read) => {
				reads++;
				return service.readText(read);
			},
			AbortSignal.abort(),
		);
		expect(found).toEqual([]);
		expect(reads).toBe(0);
	});
});
