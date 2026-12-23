import { join } from "node:path";
import type { ApexSchema } from "@tatzeroko/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type Backend,
	type BackendKind,
	type ComputeRuntime,
	loadBackend,
	type SemanticWorkspace,
} from "../../src";

/**
 * Panics inside each build, through `build:rust --fault-injection`, whose
 * bindings panic wherever they are given the fault name: the call fails, the
 * objects it held refuse every later call, and new objects answer. Native
 * contains the panic per object; WebAssembly traps, and its whole instance is
 * replaced.
 */
const artifacts =
	process.env.TATZEROKO_FAULT_ARTIFACTS ??
	join(__dirname, "..", "..", "fault-artifacts");

/** The name the fault-injection builds panic on. */
const FAULT = "tatzeroko-fault-injection";

const FILE = "/w/app/classes/Desk.cls";
const TEXT = "public class Desk { public static void run() {} }";

const SCHEMA: ApexSchema = {
	object: () => undefined,
	childRelationship: () => undefined,
	objectNames: () => [],
	childRelationshipNames: () => [],
};

const LAYOUT = {
	projects: [
		{
			root: "/w",
			namespace: "",
			units: [
				{
					root: "/w/app",
					dependencies: [],
					transitiveDependencies: false,
					packageIds: [],
					versionIds: [],
				},
			],
		},
	],
};

/** What each build's refusal after a panic says. */
const FAILED: Record<BackendKind, RegExp> = {
	native: /the Apex engine panicked: injected fault/,
	wasm: /WebAssembly instance failed and was discarded/,
};

/** A workspace holding `FILE`, which it answers for. */
const indexed = (runtime: ComputeRuntime): SemanticWorkspace => {
	const workspace = runtime.createSemanticWorkspace(SCHEMA);
	workspace.setLayout(LAYOUT);
	workspace.indexFiles([[FILE, TEXT]]);
	return workspace;
};

const answers = (workspace: SemanticWorkspace) =>
	expect(workspace.typesNamed("Desk", FILE)).toEqual([
		expect.objectContaining({ name: "Desk" }),
	]);

describe.each<BackendKind>(["native", "wasm"])("the %s build", (kind) => {
	const backend: Backend = loadBackend(kind, artifacts);
	const failed = FAILED[kind];
	// Panic messages go to stderr (native) or the console (WebAssembly).
	const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
	afterEach(() => {
		consoleError.mockClear();
	});

	it("fails a function that panics, and answers the next call", () => {
		expect(() => backend.extractFacts(FAULT)).toThrow(
			kind === "native" ? failed : /discarded/,
		);
		expect(backend.extractFacts(TEXT).types[0]?.name).toBe("Desk");
	});

	it("refuses a workspace after it panics while changing, and starts new ones", () => {
		const runtime = backend.createRuntime(2);
		try {
			const workspace = indexed(runtime);
			answers(workspace);

			expect(() => workspace.updateFile(FAULT, TEXT)).toThrow(failed);
			// Refused, not asked: what the panic interrupted may be half-changed.
			expect(() => workspace.typesNamed("Desk", FILE)).toThrow(failed);
			expect(() => workspace.updateFile(FILE, TEXT)).toThrow(failed);
			workspace.dispose();

			answers(indexed(runtime));
		} finally {
			runtime.dispose();
		}
	});

	it("refuses a workspace after a question panics", () => {
		const runtime = backend.createRuntime(1);
		try {
			const workspace = indexed(runtime);
			expect(() => workspace.namesAt(FILE, FAULT, 0)).toThrow(failed);
			// Not refused as a call made inside another: the call has ended.
			expect(() => workspace.namesAt(FILE, TEXT, 0)).toThrow(failed);
			answers(indexed(runtime));
		} finally {
			runtime.dispose();
		}
	});

	it("contains a panic on a parsing thread, and shuts the runtime down", () => {
		const runtime = backend.createRuntime(2);
		const workspace = runtime.createSemanticWorkspace(SCHEMA);
		workspace.setLayout(LAYOUT);
		expect(() =>
			workspace.indexFiles([
				[FILE, TEXT],
				[FAULT, TEXT],
			]),
		).toThrow(failed);
		answers(indexed(runtime));
		// Returns: the thread that panicked is joined, and no operation is left.
		runtime.dispose();
		expect(() => runtime.createSemanticWorkspace(SCHEMA)).toThrow(/disposed/);
	});

	it("contains a panic while describing objects, and describes the next ones", () => {
		const runtime = backend.createRuntime(2);
		try {
			expect(() => runtime.describeObjects([TEXT, FAULT])).toThrow(
				kind === "native" ? failed : /discarded/,
			);
			expect(runtime.describeObjects([TEXT])).toEqual([
				expect.objectContaining({ name: "Desk" }),
			]);
			answers(indexed(runtime));
		} finally {
			runtime.dispose();
		}
		expect(() => runtime.describeObjects([TEXT])).toThrow(/disposed/);
	});

	it("refuses a document store after it panics, and opens documents in a new one", () => {
		const documents = backend.createDocuments();
		documents.open("A.cls", 1, TEXT);
		expect(() => documents.open(FAULT, 1, TEXT)).toThrow(failed);
		expect(() => documents.text("A.cls")).toThrow(failed);
		documents.dispose();

		const next = backend.createDocuments();
		next.open("A.cls", 1, TEXT);
		expect(next.text("A.cls")).toBe(TEXT);
		next.dispose();
	});

	it(
		kind === "native"
			? "keeps other objects answering: only the one that panicked is refused"
			: "discards every object of the instance that trapped",
		() => {
			const runtime = backend.createRuntime(1);
			const documents = backend.createDocuments();
			try {
				const workspace = indexed(runtime);
				documents.open(FILE, 1, TEXT);
				expect(() => backend.extractFacts(FAULT)).toThrow();
				if (kind === "native") {
					answers(workspace);
					expect(documents.text(FILE)).toBe(TEXT);
				} else {
					expect(() => workspace.typesNamed("Desk", FILE)).toThrow(failed);
					expect(() => documents.text(FILE)).toThrow(failed);
					// Disposing what the instance held does not call into it.
					workspace.dispose();
					documents.dispose();
				}
				answers(indexed(runtime));
			} finally {
				documents.dispose();
				runtime.dispose();
			}
		},
	);

	if (kind === "wasm") {
		it("writes the panic's message to the console, as the trap has none", () => {
			expect(() => backend.extractFacts(FAULT)).toThrow(/unreachable/);
			expect(consoleError).toHaveBeenCalledWith(
				expect.stringMatching(/tatzeroko-wasm: panicked at .*injected fault/s),
			);
		});
	}
});
