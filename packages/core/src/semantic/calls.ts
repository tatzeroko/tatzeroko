import type {
	ApexCallerSite,
	ApexEngine,
	ApexItem,
	ApexSymbolKey,
} from "../apex/engine";
import { textsInOrder } from "./references";
import type { ReadText, Span } from "./types";

/**
 * How long a search runs between turns of the event loop, in milliseconds.
 * With texts in memory every read settles without one, so without these
 * turns a cancellation, or any other request, waits for the whole search.
 * The longest engine question measured between two checks takes 2.1 ms
 * (Node-API) and 4.5 ms (WebAssembly), so a cancellation is seen within
 * about 10 ms. A read from disk does not hold a cancellation up: the search
 * stops without waiting for it. The search also turns once after its start,
 * before the first file, so that a cancellation read during the start is
 * seen before any file is asked.
 */
const YIELD_AFTER_MS = 4;

/** One caller of a method or constructor and its calls, by class. */
export type IncomingCaller = {
	/** The member, or the type for initializer blocks and trigger bodies. */
	readonly caller: ApexItem;
	/** Calls that resolve to the callee. */
	readonly confirmed: ReadonlyArray<Span>;
	/**
	 * Calls that may dispatch to the callee at run time, each through the
	 * declaration it resolves to statically, or a platform member as
	 * written (`Database.Batchable<SObject>.execute`).
	 */
	readonly possible: ReadonlyArray<{
		readonly via: ApexItem | string;
		readonly site: Span;
	}>;
	/** Calls that may mean the callee or another declaration. */
	readonly ambiguous: ReadonlyArray<Span>;
	/**
	 * Calls to the unfinished callee, or in a type with a syntax error,
	 * where the caller may be attributed wrongly; `reason` says which.
	 */
	readonly incomplete: ReadonlyArray<IncompleteCall>;
};

/** A call the files do not settle, and why, as the engine says. */
export type IncompleteCall = Span & {
	readonly reason?: ApexCallerSite["reason"];
};

/** What `HostWorkspace.incomingCalls` answers. */
export type IncomingCallsReport = {
	/** The method or constructor whose calls these are. */
	readonly callee: ApexItem;
	/** In the order their first call was found. */
	readonly callers: ReadonlyArray<IncomingCaller>;
	/**
	 * False when a type outside the workspace may declare the callee too, so
	 * that calls through it are not listed, when a file that may hold calls
	 * could not be read or is `stale`, when a file has code outside every
	 * type, or when the search was cancelled. Calls on a receiver whose type
	 * the files do not decide (`unknownThing.log()`) are left out and leave
	 * it true, as outgoing calls leave them out.
	 */
	readonly complete: boolean;
	/**
	 * Files whose text read for the search was not the text indexed for
	 * them; their calls are left out. Absent when none.
	 */
	readonly stale?: ReadonlyArray<string>;
	/** Set when the search stopped because it was cancelled. */
	readonly cancelled?: true;
};

type MutableCaller = {
	readonly caller: ApexItem;
	readonly confirmed: Span[];
	readonly possible: { readonly via: ApexItem | string; readonly site: Span }[];
	readonly ambiguous: Span[];
	readonly incomplete: IncompleteCall[];
};

/**
 * The calls of the method or constructor a key names, grouped by caller.
 * Undefined when no declaration has the key. Files that mention the
 * callee's name are read with `readText` and asked one at a time; between
 * them the search lets the event loop turn at least every
 * {@link YIELD_AFTER_MS}. Once `signal` is aborted it asks no other file
 * and stops, cancelled, without waiting for reads in flight.
 */
export async function incomingCallsOf(
	apex: ApexEngine,
	key: ApexSymbolKey,
	readText: ReadText,
	signal?: AbortSignal,
): Promise<IncomingCallsReport | undefined> {
	const callee = apex.itemOf(key);
	if (!callee) {
		return undefined;
	}

	const cancelled: IncomingCallsReport = {
		callee,
		callers: [],
		complete: false,
		cancelled: true,
	};
	const isCancelled = () => signal?.aborted === true;
	if (isCancelled()) {
		return cancelled;
	}

	// Asked once: every file is searched against the same family.
	const relations = apex.relations([
		{ file: callee.file, offset: callee.nameOffset },
	]);
	let complete = relations.isComplete;
	const stale: string[] = [];
	const callers = new Map<string, MutableCaller>();
	const length = callee.name.length;
	const candidates = apex.filesMentioning(callee.name);
	// A server reads a $/cancelRequest only once the loop turns; this turn
	// lets one read during the start stop the search before its first file.
	// It cannot shorten the start itself: on synthetic large in WebAssembly
	// `filesMentioning` alone takes about 10 ms.
	await new Promise((resolve) => setImmediate(resolve));
	if (isCancelled()) {
		return cancelled;
	}
	let lastYield = performance.now();
	// No text is known ahead: the callee is asked about by key.
	for await (const [candidate, source] of textsInOrder(
		candidates,
		"",
		"",
		readText,
		signal,
	)) {
		// Reads from disk let the loop turn on their own: a cancellation
		// seen there stops the search before another file is asked.
		if (isCancelled()) {
			return cancelled;
		}
		if (source === undefined) {
			complete = false;
		} else {
			const found = apex.incomingCallsIn(candidate, source, key, relations);
			if (found) {
				if (found.incomplete) {
					complete = false;
				}
				for (const site of found.sites) {
					add(callers, site, { file: candidate, offset: site.offset, length });
				}
			} else {
				stale.push(candidate);
				complete = false;
			}
		}

		// A cancellation seen in this turn stops the search at the next
		// file, or below once it has none.
		if (performance.now() - lastYield > YIELD_AFTER_MS) {
			await new Promise((resolve) => setImmediate(resolve));
			lastYield = performance.now();
		}
	}

	if (isCancelled()) {
		return cancelled;
	}

	return {
		callee,
		callers: [...callers.values()],
		complete,
		...(stale.length > 0 ? { stale } : {}),
	};
}

function add(
	callers: Map<string, MutableCaller>,
	site: ApexCallerSite,
	span: Span,
): void {
	const id = JSON.stringify(site.caller.key);
	let caller = callers.get(id);
	if (!caller) {
		caller = {
			caller: site.caller,
			confirmed: [],
			possible: [],
			ambiguous: [],
			incomplete: [],
		};
		callers.set(id, caller);
	}

	switch (site.class) {
		case "confirmed":
			caller.confirmed.push(span);
			break;
		case "possible":
			// The engine always names what a possible call goes through.
			if (site.via !== undefined) {
				caller.possible.push({ via: site.via, site: span });
			}
			break;
		case "ambiguous":
			caller.ambiguous.push(span);
			break;
		case "incomplete":
			caller.incomplete.push(
				site.reason === undefined ? span : { ...span, reason: site.reason },
			);
			break;
	}
}
