import { describe, expect, it } from "vitest";
import type {
	ApexCallerSite,
	ApexEngine,
	ApexItem,
	ApexSymbolKey,
} from "../src/apex/engine";
import { incomingCallsOf } from "../src/semantic/calls";
import { createPacer, textsInOrder } from "../src/semantic/references";

const CALLEE_KEY: ApexSymbolKey = {
	file: "/w/Util.cls",
	path: ["util"],
	member: { kind: "method", name: "log", ordinal: 0, parameters: [] },
};

const item = (file: string, name: string): ApexItem => ({
	key: { file, path: [name.toLowerCase()] },
	kind: "class",
	name,
	namespace: "",
	file,
	nameOffset: 13,
	start: 0,
	end: 100,
});

/** Waits about `ms` milliseconds without letting the event loop turn. */
const busy = (ms: number) => {
	const end = performance.now() + ms;
	while (performance.now() < end) {
		// Spins, as an engine question does.
	}
};

/**
 * An engine whose files all mention the callee and call it once, each
 * question taking `cost` ms; `asked` lists the files asked about in order,
 * `pages` the pages of files asked for, and `onAsk` runs at the end of each
 * question about a file. A text `calls:N` holds N confirmed calls, read in
 * windows; `stale after:N` is found stale after its first N occurrences.
 */
function engine(
	files: ReadonlyArray<string>,
	cost: number,
	onAsk: (asked: ReadonlyArray<string>) => void = () => {},
) {
	const asked: string[] = [];
	const pages: { after?: string; limit: number }[] = [];
	const windowed = (
		file: string,
		text: string,
		window?: { from: number; limit: number },
	) => {
		const [, mode, count] = /^(calls|stale after):(\d+)$/.exec(text) ?? [];
		if (mode === undefined || window === undefined) {
			return undefined;
		}
		const total = mode === "calls" ? Number(count) : Number(count) * 2;
		if (mode === "stale after" && window.from >= Number(count)) {
			return { stale: true as const };
		}
		const to = Math.min(total, window.from + window.limit);
		const sites = Array.from({ length: to - window.from }, (_, index) => ({
			offset: 10 * (window.from + index),
			class: "confirmed" as const,
			caller: item(file, file.slice(3, -4)),
		}));
		return { sites, ...(to < total ? { next: to } : {}) };
	};
	const stub = {
		itemOf: (key: ApexSymbolKey) =>
			key === CALLEE_KEY
				? { ...item("/w/Util.cls", "Util"), key, name: "log" }
				: undefined,
		relations: () => ({ related: [], platformTypes: [], isComplete: true }),
		filesMentioningPage: (
			_name: string,
			after: string | undefined,
			limit: number,
		) => {
			pages.push({ after, limit });
			const from = after === undefined ? 0 : files.indexOf(after) + 1;
			const page = files.slice(from, from + limit);
			return from + limit < files.length
				? { files: page, hasMore: true as const }
				: { files: page };
		},
		incomingCallsIn: (
			file: string,
			text: string,
			_key: ApexSymbolKey,
			_relations: unknown,
			window?: { from: number; limit: number },
		) => {
			asked.push(file);
			busy(cost);
			onAsk(asked);
			const inWindows = windowed(file, text, window);
			if (inWindows) {
				return "stale" in inWindows ? undefined : inWindows;
			}
			if (text === "stale") {
				return undefined;
			}
			if (text === "stray") {
				return { sites: [], incomplete: true as const };
			}
			const site: ApexCallerSite = {
				offset: 20,
				class: file.endsWith("2.cls") ? "possible" : "confirmed",
				...(file.endsWith("2.cls") ? { via: "Database.Batchable.log" } : {}),
				caller: item(file, file.slice(3, -4)),
			};
			return { sites: [site, { ...site, offset: 40, class: "ambiguous" }] };
		},
	};
	return { apex: stub as unknown as ApexEngine, asked, pages };
}

const files = (count: number) =>
	Array.from({ length: count }, (_, index) => `/w/C${index}.cls`);

const read = (file: string) => Promise.resolve(`text of ${file}`);

describe("incomingCallsOf", () => {
	it("groups calls by caller, keeps the family's completeness and lists stale files", async () => {
		const { apex } = engine(files(3), 0);
		const report = await incomingCallsOf(apex, CALLEE_KEY, (file) =>
			Promise.resolve(file === "/w/C1.cls" ? "stale" : `text of ${file}`),
		);
		expect(report?.complete).toBe(false);
		expect(report?.stale).toEqual(["/w/C1.cls"]);
		expect(report?.callers.map(({ caller }) => caller.name)).toEqual([
			"C0",
			"C2",
		]);
		const [first, second] = report?.callers ?? [];
		expect(first.confirmed).toEqual([
			{ file: "/w/C0.cls", offset: 20, length: 3 },
		]);
		expect(first.ambiguous).toEqual([
			{ file: "/w/C0.cls", offset: 40, length: 3 },
		]);
		expect(second.possible).toEqual([
			{
				via: "Database.Batchable.log",
				site: { file: "/w/C2.cls", offset: 20, length: 3 },
			},
		]);
	});

	it("answers nothing for a key no declaration has, and an unreadable file makes it incomplete", async () => {
		const { apex } = engine(files(2), 0);
		expect(
			await incomingCallsOf(apex, { ...CALLEE_KEY }, read),
		).toBeUndefined();
		const report = await incomingCallsOf(apex, CALLEE_KEY, (file) =>
			Promise.resolve(file === "/w/C0.cls" ? undefined : `text of ${file}`),
		);
		expect(report?.complete).toBe(false);
		expect(report?.callers).toHaveLength(1);
	});

	it("makes the answer incomplete for a file with code outside every type", async () => {
		const { apex } = engine(files(3), 0);
		const report = await incomingCallsOf(apex, CALLEE_KEY, (file) =>
			Promise.resolve(file === "/w/C1.cls" ? "stray" : `text of ${file}`),
		);
		expect(report?.complete).toBe(false);
		expect(report?.callers).toHaveLength(2);
	});

	it("asks no file after a cancellation during a question", async () => {
		const controller = new AbortController();
		const { apex, asked } = engine(files(20), 0, (asked) => {
			if (asked.length === 3) {
				controller.abort();
			}
		});
		const report = await incomingCallsOf(
			apex,
			CALLEE_KEY,
			read,
			controller.signal,
		);
		expect(report).toMatchObject({
			callers: [],
			complete: false,
			cancelled: true,
		});
		expect(asked).toEqual(["/w/C0.cls", "/w/C1.cls", "/w/C2.cls"]);
	});

	it("asks no file after a cancellation in the turn the search lets the loop take", async () => {
		// Each question outlasts the time between turns, so the search turns
		// after every file; the cancellation comes in the turn after the
		// second, when no question runs and no read is awaited.
		const controller = new AbortController();
		const { apex, asked } = engine(files(20), 5, (asked) => {
			if (asked.length === 2) {
				setImmediate(() => controller.abort());
			}
		});
		const report = await incomingCallsOf(
			apex,
			CALLEE_KEY,
			read,
			controller.signal,
		);
		expect(report?.cancelled).toBe(true);
		expect(asked).toEqual(["/w/C0.cls", "/w/C1.cls"]);
	});

	it("lets work queued in the turn it takes run before it goes on, as a JSON-RPC message's decoding is", async () => {
		// vscode-jsonrpc decodes a message read in a turn in a setImmediate
		// queued then, behind the search's own. The cancellation here is
		// queued the same way: in the turn after the second question.
		const controller = new AbortController();
		const { apex, asked } = engine(files(20), 5, (asked) => {
			if (asked.length === 2) {
				setImmediate(() => setImmediate(() => controller.abort()));
			}
		});
		const report = await incomingCallsOf(
			apex,
			CALLEE_KEY,
			read,
			controller.signal,
		);
		expect(report?.cancelled).toBe(true);
		expect(asked).toEqual(["/w/C0.cls", "/w/C1.cls"]);
	});

	it("lets a cancellation sent with the request stop the search before its first file", async () => {
		// The cancellation comes in the next turn of the event loop, as a
		// $/cancelRequest read with the request does; questions and reads
		// alone would not give the loop a turn before 4 ms.
		const controller = new AbortController();
		const { apex, asked } = engine(files(20), 0);
		setImmediate(() => controller.abort());
		const report = await incomingCallsOf(
			apex,
			CALLEE_KEY,
			read,
			controller.signal,
		);
		expect(report?.cancelled).toBe(true);
		expect(asked).toEqual([]);
	});

	it("lets the event loop turn while texts come from memory", async () => {
		// Reads that settle without a turn of the event loop, and questions of
		// 1 ms: a turn comes within 5 files, and a cancellation sent from
		// another callback is seen there. It is sent during the first
		// question.
		const controller = new AbortController();
		const { apex, asked } = engine(files(50), 1, (asked) => {
			if (asked.length === 1) {
				setImmediate(() => controller.abort());
			}
		});
		const report = await incomingCallsOf(
			apex,
			CALLEE_KEY,
			read,
			controller.signal,
		);
		expect(report?.cancelled).toBe(true);
		expect(asked.length).toBeGreaterThan(0);
		expect(asked.length).toBeLessThanOrEqual(5);
	});

	it("stops without waiting for slow reads in flight, and asks no other file", async () => {
		const { apex, asked } = engine(files(20), 0);
		let inFlight = 0;
		let mostInFlight = 0;
		const slow = (file: string) => {
			inFlight++;
			mostInFlight = Math.max(mostInFlight, inFlight);
			return new Promise<string>((resolve) =>
				setTimeout(
					() => {
						inFlight--;
						resolve(`text of ${file}`);
					},
					file === "/w/C0.cls" ? 0 : 200,
				),
			);
		};
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 20);
		const start = performance.now();
		const report = await incomingCallsOf(
			apex,
			CALLEE_KEY,
			slow,
			controller.signal,
		);
		const settledAfterMs = performance.now() - start;
		expect(report?.cancelled).toBe(true);
		expect(asked).toEqual(["/w/C0.cls"]);
		// The awaited read and the ones ahead of it are still in flight.
		expect(inFlight).toBe(9);
		expect(mostInFlight).toBe(9);
		await new Promise((resolve) => setTimeout(resolve, 250));
		expect(inFlight).toBe(0);
		// Well before the 200 ms reads end.
		expect(settledAfterMs).toBeLessThan(150);
	});

	it("asks for the files in pages, each after the last file of the one before", async () => {
		const { apex, asked, pages } = engine(files(600), 0);
		const report = await incomingCallsOf(apex, CALLEE_KEY, read);
		expect(report?.callers).toHaveLength(600);
		expect(asked).toEqual(files(600));
		expect(pages).toEqual([
			{ after: undefined, limit: 256 },
			{ after: "/w/C255.cls", limit: 256 },
			{ after: "/w/C511.cls", limit: 256 },
		]);
	});

	it("stops between pages of files once cancelled, before asking about any file", async () => {
		const controller = new AbortController();
		const { apex, asked, pages } = engine(files(2000), 0);
		const page = apex.filesMentioningPage;
		Object.assign(apex, {
			filesMentioningPage: (...asked: Parameters<typeof page>) => {
				busy(5);
				if (pages.length === 1) {
					setImmediate(() => controller.abort());
				}
				return page(...asked);
			},
		});
		const report = await incomingCallsOf(
			apex,
			CALLEE_KEY,
			read,
			controller.signal,
		);
		expect(report?.cancelled).toBe(true);
		expect(pages).toHaveLength(2);
		expect(asked).toEqual([]);
	});

	it("reads a file's calls in windows and lists them all, in order", async () => {
		const { apex, asked } = engine(["/w/Big.cls"], 0);
		const report = await incomingCallsOf(apex, CALLEE_KEY, () =>
			Promise.resolve("calls:150"),
		);
		expect(asked).toEqual(["/w/Big.cls", "/w/Big.cls", "/w/Big.cls"]);
		expect(report?.complete).toBe(true);
		expect(report?.callers[0].confirmed.map(({ offset }) => offset)).toEqual(
			Array.from({ length: 150 }, (_, index) => 10 * index),
		);
	});

	it("leaves out every call of a file a later window finds stale", async () => {
		const { apex } = engine(["/w/Big.cls", "/w/C1.cls"], 0);
		const report = await incomingCallsOf(apex, CALLEE_KEY, (file) =>
			Promise.resolve(
				file === "/w/Big.cls" ? "stale after:64" : `text of ${file}`,
			),
		);
		expect(report?.stale).toEqual(["/w/Big.cls"]);
		expect(report?.complete).toBe(false);
		expect(report?.callers.map(({ caller }) => caller.name)).toEqual(["C1"]);
	});

	it("stops between windows of a file once cancelled", async () => {
		const controller = new AbortController();
		const { apex, asked } = engine(["/w/Big.cls"], 5, (asked) => {
			if (asked.length === 1) {
				setImmediate(() => controller.abort());
			}
		});
		const report = await incomingCallsOf(
			apex,
			CALLEE_KEY,
			() => Promise.resolve("calls:640"),
			controller.signal,
		);
		expect(report?.cancelled).toBe(true);
		expect(asked).toEqual(["/w/Big.cls"]);
	});

	it("is cancelled before any question when already cancelled", async () => {
		const { apex, asked } = engine(files(5), 0);
		const report = await incomingCallsOf(
			apex,
			CALLEE_KEY,
			read,
			AbortSignal.abort(),
		);
		expect(report?.cancelled).toBe(true);
		expect(asked).toEqual([]);
	});
});

describe("textsInOrder", () => {
	const slowReads = (ms: number) => {
		const started: string[] = [];
		let settled = 0;
		const readText = (file: string) => {
			started.push(file);
			return new Promise<string>((resolve) =>
				setTimeout(() => {
					settled++;
					resolve(`text of ${file}`);
				}, ms),
			);
		};
		return { readText, started, settled: () => settled };
	};

	it("waits for every read started when left early without a signal, as references do", async () => {
		const reads = slowReads(30);
		for await (const [file] of textsInOrder(
			files(20),
			"",
			"",
			reads.readText,
		)) {
			expect(file).toBe("/w/C0.cls");
			break;
		}
		// C0 and the 8 read ahead of it, all settled.
		expect(reads.started).toHaveLength(9);
		expect(reads.settled()).toBe(9);
	});

	it("ends at once on an abort, leaving the reads in flight to finish unobserved", async () => {
		const reads = slowReads(200);
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 10);
		const start = performance.now();
		const yielded: string[] = [];
		for await (const [file] of textsInOrder(
			files(20),
			"",
			"",
			reads.readText,
			controller.signal,
		)) {
			yielded.push(file);
		}
		expect(yielded).toEqual([]);
		expect(performance.now() - start).toBeLessThan(150);
		expect(reads.settled()).toBe(0);
		await new Promise((resolve) => setTimeout(resolve, 250));
		expect(reads.settled()).toBe(9);
	});

	it("yields every text in order with a signal never aborted", async () => {
		const controller = new AbortController();
		const yielded: string[] = [];
		for await (const [file, text] of textsInOrder(
			files(12),
			"/w/C3.cls",
			"open",
			read,
			controller.signal,
		)) {
			yielded.push(`${file}:${text}`);
		}
		expect(yielded).toEqual(
			files(12).map((file) =>
				file === "/w/C3.cls" ? `${file}:open` : `${file}:text of ${file}`,
			),
		);
	});
});

describe("createPacer", () => {
	it("lets work queued in the turn it takes run before it answers, as a JSON-RPC message's decoding is", async () => {
		// vscode-jsonrpc decodes a message read in a turn in a setImmediate
		// queued then, behind the search's own; the cancellation here is
		// queued the same way.
		const controller = new AbortController();
		const pace = createPacer(controller.signal);
		const cancelled = pace();
		setImmediate(() => controller.abort());
		expect(await cancelled).toBe(true);
	});
});
