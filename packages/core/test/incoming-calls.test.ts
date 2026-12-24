import { describe, expect, it } from "vitest";
import type {
	ApexCallerSite,
	ApexEngine,
	ApexItem,
	ApexSymbolKey,
} from "../src/apex/engine";
import { incomingCallsOf } from "../src/semantic/calls";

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
 * question taking `cost` ms; `asked` lists the files asked about in order.
 */
function engine(files: ReadonlyArray<string>, cost: number) {
	const asked: string[] = [];
	const stub = {
		itemOf: (key: ApexSymbolKey) =>
			key === CALLEE_KEY
				? { ...item("/w/Util.cls", "Util"), key, name: "log" }
				: undefined,
		relations: () => ({ related: [], platformTypes: [], isComplete: true }),
		filesMentioning: () => files,
		incomingCallsIn: (file: string, text: string) => {
			asked.push(file);
			busy(cost);
			if (text === "stale") {
				return undefined;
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
	return { apex: stub as unknown as ApexEngine, asked };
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

	it("asks no file after a cancellation seen at the next turn of the event loop", async () => {
		// Each question outlasts the time between turns, so the search turns
		// after every file and must stop right after the flag is set.
		const { apex, asked } = engine(files(20), 5);
		let cancelled = false;
		const report = await incomingCallsOf(apex, CALLEE_KEY, read, () => {
			if (asked.length === 3) {
				cancelled = true;
			}
			return cancelled;
		});
		expect(report).toEqual({ callers: [], complete: false, cancelled: true });
		expect(asked).toEqual(["/w/C0.cls", "/w/C1.cls", "/w/C2.cls"]);
	});

	it("lets the event loop turn while texts come from memory", async () => {
		// Reads that settle without a turn of the event loop, and questions of
		// 1 ms: a turn comes within 5 files, and a cancellation sent from
		// another callback is seen there.
		const { apex, asked } = engine(files(50), 1);
		let cancelled = false;
		setImmediate(() => {
			cancelled = true;
		});
		const report = await incomingCallsOf(
			apex,
			CALLEE_KEY,
			read,
			() => cancelled,
		);
		expect(report?.cancelled).toBe(true);
		expect(asked.length).toBeGreaterThan(0);
		expect(asked.length).toBeLessThanOrEqual(5);
	});

	it("stops after the file at which a cancellation is seen, between turns too", async () => {
		// Questions too short to reach a turn of the event loop.
		const { apex, asked } = engine(files(20), 0);
		const report = await incomingCallsOf(
			apex,
			CALLEE_KEY,
			read,
			() => asked.length === 2,
		);
		expect(report?.cancelled).toBe(true);
		expect(asked).toEqual(["/w/C0.cls", "/w/C1.cls"]);
	});

	it("is cancelled before any question when already cancelled", async () => {
		const { apex, asked } = engine(files(5), 0);
		const report = await incomingCallsOf(apex, CALLEE_KEY, read, () => true);
		expect(report?.cancelled).toBe(true);
		expect(asked).toEqual([]);
	});
});
