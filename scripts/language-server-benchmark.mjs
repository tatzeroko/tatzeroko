// Speed and memory of the language server's workspace service on pinned
// public projects, and whether they meet the budgets in docs/benchmarking.md.
//
//   node scripts/language-server-benchmark.mjs [options] [corpus...]
//
//   --reference <checkout>   also measure the TypeScript engine of a built
//                            checkout, up to the tag rust-dual-engine-c15a5e9.
//                            The budgets are relative to it.
//   --checkout <checkout>    measure the native and WebAssembly builds of this
//                            checkout instead of this repository's
//   --engine <label>=<typescript|native|wasm>@<checkout>
//                            measure this engine too; repeatable. With one or
//                            more and no --checkout, only the named ones and
//                            --reference are measured.
//   --runs 10                full sessions per engine
//   --starts 30              more fresh processes that stop at the first edit
//   --mode session|soak|heavy   what to run; session is what the budgets need,
//                            soak repeats a loop and samples memory, heavy
//                            asks many questions in the largest file
//   --cycles 60              soak: cycles of 20 iterations before the rescans
//   --node-flags=<flags>     run every sample's Node with these flags too, to
//                            measure a server as a host starts it; none by
//                            default (docs/benchmarking.md, memory growth)
//   --corpora .corpora       folder of the corpora
//   --out <file>             default artifacts/language-server-benchmark.json
//   --accept                 judge the run by the budgets, exit 1 on a failure
//
//   node scripts/language-server-benchmark.mjs --check <file>... [--baseline <label>]
//
// `--check` judges recorded results without measuring. Several files are read
// as one: a session or heavy recording replaces an earlier one of the same
// corpus and engine, and soaks add up, so that a rerun can confirm growth.
//
// Every sample is a fresh process, and they run one at a time, the engines in
// turn, so that peak memory is one engine's and a busy moment spreads over
// all. A plan made once per corpus names every edit and question, so all
// engines are asked the same. Needs an idle machine, the checkouts built, and
// the corpora that `pnpm baseline:compare` or accuracy.mjs cloned.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const CORPORA = ["NPSP", "NebulaLogger", "fflib-apex-common", "apex-recipes"];
const BASELINE = "typescript";
const BYTES_PER_MEBIBYTE = 1048576;

const SUSTAINED_EDITS = 40;
const STRUCTURAL_EDITS = 30;
const TYPED_STATEMENTS = 4;
const QUESTION_FILES = 40;
/** Per file and kind: places the planning engine answered, and did not. */
const ANSWERED_PER_FILE = 6;
const UNANSWERED_PER_FILE = 2;
const QUESTIONS_IN_LARGEST = 60;
const REFERENCE_QUESTIONS = 48;
/** Fewer answered places than this give no p95: all places are judged then. */
const LEAST_ANSWERED = 20;
/** Places tried for each one asked: hovers only answer on object fields. */
const CANDIDATES = {
	definition: 4,
	hover: 40,
	completion: 4,
	"signature help": 4,
};
const COMMON_NAMES = 12;
const BURST_PLACES = 1500;
const SOAK_FILES = 20;

/** How often the open largest file's outline is asked, warm. */
const OUTLINES_IN_LARGEST = 60;
/** Typed a character at a time into the open file, each followed by its outline. */
const OUTLINE_TYPED = "Integer typedByBenchmark = 1;";

/**
 * The document symbol budgets frozen on 2026-12-23 (docs/benchmarking.md):
 * absolute, p95 per build, as the TypeScript reference has no outline to
 * compare with. A file over `smallBytes` other than `largeFile` has none.
 */
const OUTLINE_BUDGETS = {
	smallBytes: 150 * 1024,
	small: { native: 2, wasm: 3 },
	/** NebulaLogger's 666 KiB file. */
	largeFile: "nebula-logger/core/tests/logger-engine/classes/Logger_Tests.cls",
	large: { native: 9, wasm: 13 },
	editMilliseconds: 100,
};

/**
 * The workspace symbol budgets frozen for Batch 005 (docs/benchmarking.md):
 * absolute, p95 per build over the fixed queries, binding on NPSP. Every
 * answer holds at most `limit` symbols, the server's cap.
 */
const WORKSPACE_SYMBOL_BUDGETS = {
	corpus: "NPSP",
	milliseconds: { native: 10, wasm: 20 },
	limit: 256,
};
/** Sampled type and member names, each asked as a 3-letter prefix and whole. */
const WORKSPACE_SYMBOL_NAMES = 10;
/** Each query is asked this often, warm, after its first asking. */
const WORKSPACE_SYMBOL_ROUNDS = 5;

/**
 * The type hierarchy and implementation budgets frozen for Batch 005
 * (docs/benchmarking.md): absolute, p95 per build, binding on NPSP.
 */
const TYPE_HIERARCHY_BUDGETS = {
	corpus: "NPSP",
	milliseconds: {
		prepare: { native: 2, wasm: 3 },
		supertypes: { native: 2, wasm: 3 },
		subtypes: { native: 5, wasm: 10 },
		implementation: { native: 5, wasm: 10 },
		memberImplementation: { native: 3, wasm: 4 },
	},
};
/** Type names sampled where declared, extended or implemented. */
const TYPE_HIERARCHY_PLACES = 100;
/** Method and property names sampled for member implementations. */
const MEMBER_IMPLEMENTATION_PLACES = 100;
/**
 * Of these, the places that answer more than one item, where the corpus has
 * them: the override families of virtual, abstract and interface methods.
 */
const MEMBER_IMPLEMENTATION_FAMILIES = 50;
/** Each place is asked this often, warm, after its first asking. */
const TYPE_HIERARCHY_ROUNDS = 5;
/** The kinds an item prepares at, as the server's type hierarchy does. */
const HIERARCHY_KINDS = new Set(["class", "interface", "enum"]);
const MEMBER_KINDS = new Set(["method", "property"]);

/**
 * The outgoing call budget frozen for Batch 005 (docs/benchmarking.md):
 * absolute, p95 per build, binding on NPSP.
 */
const CALL_HIERARCHY_BUDGETS = {
	corpus: "NPSP",
	milliseconds: { outgoing: { native: 5, wasm: 10 } },
};
/**
 * The incoming call caps frozen before 005H (checkpoints 2026-12-29,
 * docs/benchmarking.md), in milliseconds per build: the p95 of sampled
 * methods and the longest of the heaviest names, binding on each corpus
 * that has them.
 */
const INCOMING_CALL_CAPS = {
	NPSP: { sampled: [7, 10], heaviest: [75, 122] },
	NebulaLogger: { sampled: [26, 54], heaviest: [16, 24] },
	"fflib-apex-common": { sampled: [3, 5], heaviest: [5, 7] },
	"apex-recipes": { sampled: [2, 3], heaviest: [2, 3] },
};
/** 005B's condition: incoming calls p95 within this of references p95. */
const INCOMING_REFERENCES_RATIO = 1.25;
/** The names the most files mention, and the declarations of each, asked. */
const HEAVIEST_NAMES = 5;
const HEAVIEST_DECLARATIONS = 8;
/** Methods sampled where declared. */
const CALL_HIERARCHY_PLACES = 100;
/** Each place is asked this often, warm, after its first asking. */
const CALL_HIERARCHY_ROUNDS = 5;
/** The kinds of item a call hierarchy starts at, as the server's does. */
const CALLER_KINDS = new Set(["method", "constructor", "trigger"]);

/** The accepted requirements of 2026-12-21, docs/benchmarking.md. */
const LIMITS = {
	coldRatio: 1.2,
	warmRatio: 1.2,
	warmMilliseconds: 0.5,
	editMilliseconds: 100,
	editRatio: 2,
	peakRatio: 1.25,
};

/** Each question's method on the service, and where it is asked. */
const QUESTIONS = {
	definition: ["definitions", /\b[A-Za-z_]\w*/g, 0],
	hover: ["apexHover", /\b[A-Za-z_]\w*/g, 0],
	completion: ["apexCompletion", /\w\.(?=[A-Za-z_])/g, 2],
	"signature help": ["signatureHelp", /\w\(/g, 2],
	references: ["references"],
};
const EDITS = ["first", "sustained", "structural", "typed completion"];

/** The value below which a share of the samples lie. */
const quantile = (samples, share) => {
	const sorted = Float64Array.from(samples).sort();
	return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))];
};
const median = (samples) => quantile(samples, 0.5);
const p95 = (samples) => quantile(samples, 0.95);
const sum = (values) => values.reduce((total, value) => total + value, 0);

/** Milliseconds an action took, to the microsecond, and its result. */
const timed = async (action) => {
	const started = performance.now();
	const pending = action();
	// Awaiting a synchronous answer would add a turn of the event loop.
	const result = pending instanceof Promise ? await pending : pending;
	return [Number((performance.now() - started).toFixed(3)), result];
};

/** At most `count` items at even distances. */
const spread = (items, count) =>
	items.length <= count
		? items
		: Array.from(
				{ length: count },
				(_, index) => items[Math.floor((index * items.length) / count)],
			);

/** Offset in a method's body where a space can be typed, or -1. */
const bodyOffset = (text) => {
	const method = /\)\s*\{\s*\n/.exec(text);
	return method ? method.index + method[0].length : -1;
};

const digest = (value) =>
	createHash("sha1").update(JSON.stringify(value)).digest("hex").slice(0, 8);

/** What an answer says, without the form an engine gives it in. */
const contentOf = (answer) =>
	(answer?.items ?? answer?.signatures)?.map(({ label }) => label) ??
	answer ??
	null;

/** How many items an answer holds; 0 for none. */
const sizeOf = (answer) => {
	if (answer === undefined || answer === null) {
		return 0;
	}
	if (Array.isArray(answer) || typeof answer === "string") {
		return answer.length;
	}
	return answer.items?.length ?? answer.signatures?.length ?? 1;
};

// ---------------------------------------------------------------------------
// One engine in this process

/** The options that run a checkout's service on one engine, and its parts. */
function loadEngine(checkout, build) {
	const require = createRequire(import.meta.url);
	const server = require(
		path.join(checkout, "packages/language-server/dist/index.js"),
	);
	if (build === "typescript") {
		// Without a backend option every checkout that has a TypeScript engine
		// runs it; one that has none would answer nothing.
		if (server.loadApexBackend) {
			throw new Error(`${checkout} has no TypeScript engine`);
		}
		return { server, options: {}, loadMs: 0 };
	}

	const { ARTIFACTS } = require(
		path.join(checkout, "packages/native/dist/index.js"),
	);
	const engine = { server };
	// wasm-bindgen keeps its instance private, and with it the linear memory.
	const { Instance } = WebAssembly;
	WebAssembly.Instance = class extends Instance {
		constructor(...parameters) {
			super(...parameters);
			engine.linearMemory = this.exports.memory;
		}
	};
	const started = performance.now();
	let runtime;
	let backends;
	if (server.loadApexBackend) {
		const apex = server.loadApexBackend(build, ARTIFACTS);
		runtime = apex.runtime;
		backends = [apex];
		engine.options = { apex };
	} else {
		// Before the consolidation, as its lifecycle.ts started the service.
		const rustSemantic = server.loadRustSemanticBackend(build, ARTIFACTS);
		runtime = rustSemantic.createRuntime();
		const apexFacts = server.loadApexFactsBackend(
			build,
			ARTIFACTS,
			undefined,
			runtime,
		);
		backends = [rustSemantic, apexFacts];
		engine.options = { rustSemantic, rustSemanticRuntime: runtime, apexFacts };
	}
	engine.loadMs = performance.now() - started;
	WebAssembly.Instance = Instance;
	if (
		backends.some(({ failure, fallbacks }) => failure || fallbacks?.length > 0)
	) {
		throw new Error(`build:rust has not built the ${build} engine`);
	}
	engine.threads = runtime.threads;

	const create = runtime.createSemanticWorkspace;
	runtime.createSemanticWorkspace = (...parameters) => {
		engine.workspace = create(...parameters);
		return engine.workspace;
	};
	return engine;
}

/** A service over a corpus, indexed, with the time that took. */
async function startService({ checkout, build, corpus }) {
	const engine = loadEngine(checkout, build);
	const service = engine.server.createWorkspaceService({
		roots: [corpus],
		onTypings: () => {},
		...engine.options,
	});
	const started = performance.now();
	await service.initialize();
	await service.idle();
	const initializeMs = performance.now() - started;
	return {
		engine,
		service,
		result: {
			engineLoadMs: engine.loadMs,
			initializeMs,
			threads: engine.threads ?? 0,
			startPeakMiB: peakMiB(),
		},
	};
}

const peakMiB = () =>
	(process.resourceUsage().maxRSS * 1024) / BYTES_PER_MEBIBYTE;

/** Fails when an engine stopped, as its questions then have no answer. */
function assertRunning(service, build) {
	const status = service.status();
	const failure =
		status.apexEngine?.failure ??
		status.rustSemantic?.failure ??
		status.apexFacts?.failure;
	if (failure) {
		throw new Error(failure);
	}
	process.report.excludeNetwork = true;
	const isRustLoaded = process.report
		.getReport()
		.sharedObjects.some((file) => /tatzeroko\.[\w-]+\.node$/.test(file));
	if (isRustLoaded !== (build === "native")) {
		throw new Error(`the ${build} engine ran, addon loaded: ${isRustLoaded}`);
	}
}

/** The open document of a session, edited as an editor would. */
function openDocument(service, file, original) {
	let text = original;
	let version = 1;
	service.documentChanged(file, text, { version });
	return {
		get text() {
			return text;
		},
		/** Replaces `[start, end)`. */
		edit(start, end, added) {
			text = text.slice(0, start) + added + text.slice(end);
			version++;
			service.documentChanged(file, text, {
				version,
				changes: [{ range: [start, end], text: added }],
			});
		},
		reset() {
			text = original;
			version++;
			service.documentChanged(file, text, { version });
		},
	};
}

// ---------------------------------------------------------------------------
// The plan: every edit and question, chosen once per corpus

/**
 * Chooses the files, edits and questions for a corpus with one engine, which
 * also says which places have an answer. Files are relative to the corpus.
 */
async function makePlan(job) {
	const { corpus } = job;
	const { service } = await startService(job);
	const files = execFileSync("git", ["ls-files", "*.cls"], {
		cwd: corpus,
		encoding: "utf8",
		maxBuffer: 1 << 26,
	})
		.split("\n")
		.filter(
			(file) => file !== "" && service.projectRootOf(path.join(corpus, file)),
		);
	const texts = new Map(
		files.map((file) => [file, readFileSync(path.join(corpus, file), "utf8")]),
	);
	const ask = (kind, file, offset, text = texts.get(file)) =>
		service[QUESTIONS[kind][0]](path.join(corpus, file), text, offset);

	/** Places of a kind in a file: `[kind, file, offset, is answered]`. */
	const placesIn = (kind, file, answeredCount, unansweredCount) => {
		const [, pattern, after] = QUESTIONS[kind];
		const all = spread(
			[...texts.get(file).matchAll(pattern)],
			(answeredCount + unansweredCount) * CANDIDATES[kind],
		).map(({ index }) => {
			const offset = index + after;
			return [kind, file, offset, sizeOf(ask(kind, file, offset)) > 0];
		});
		const answered = spread(
			all.filter(([, , , isAnswered]) => isAnswered),
			answeredCount,
		);
		const unanswered = all.filter(([, , , isAnswered]) => !isAnswered);
		return [
			...answered,
			...spread(
				unanswered,
				answered.length > 0 ? unansweredCount : answeredCount,
			),
		];
	};
	const KINDS = ["definition", "hover", "completion", "signature help"];

	// The largest file with a method: the slowest to edit.
	const [edited] = files
		.filter((file) => bodyOffset(texts.get(file)) >= 0)
		.sort((left, right) => texts.get(right).length - texts.get(left).length);
	const text = texts.get(edited);
	const at = bodyOffset(text);
	const afterEdit = [...text.slice(at).matchAll(/\b\w+(?=\()/g)]
		.map(({ index }) => at + index)
		.find((offset) => sizeOf(ask("definition", edited, offset)) > 0);
	if (afterEdit === undefined) {
		throw new Error(`no definition to ask for in ${edited}`);
	}

	// Statements of the file, typed again at the start of its first method.
	const statements = spread(
		[
			...new Set(
				text
					.match(/^\s+[\w.]+\.\w+\([^\n]*;$/gm)
					?.map((line) => line.trim())
					.filter((line) => line.length <= 80),
			),
		],
		60,
	)
		.map((statement) => {
			const typed = text.slice(0, at) + statement + text.slice(at);
			const dot = at + statement.indexOf(".") + 1;
			return [sizeOf(ask("completion", edited, dot, typed)) > 0, statement];
		})
		.sort(([left], [right]) => Number(right) - Number(left))
		.slice(0, TYPED_STATEMENTS)
		.map(([, statement]) => statement);

	const others = spread(files, QUESTION_FILES).filter(
		(file) => file !== edited,
	);
	const methods = [];
	for (const [file, offset] of spread(
		files.flatMap((file) =>
			[...texts.get(file).matchAll(/\b\w+(?=\s*\([^()]*\)\s*\{)/g)].map(
				({ index }) => [file, index],
			),
		),
		REFERENCE_QUESTIONS * 6,
	)) {
		const found = await ask("references", file, offset);
		methods.push(["references", file, offset, found.length > 0]);
	}

	// The names written most often that are declared in the corpus.
	const counts = new Map();
	for (const [file, content] of texts) {
		for (const { 0: word, index } of content.matchAll(/\b[A-Za-z_]\w*/g)) {
			const name = word.toLowerCase();
			const entry = counts.get(name) ?? { name, count: 0, places: [] };
			entry.count++;
			if (entry.places.length < 20) {
				entry.places.push([file, index]);
			}
			counts.set(name, entry);
		}
	}
	const common = [];
	for (const { name, count, places } of [...counts.values()]
		.sort((left, right) => right.count - left.count)
		.slice(0, 1000)) {
		const place = places.find(
			([file, offset]) => sizeOf(ask("definition", file, offset)) > 0,
		);
		if (place && common.length < COMMON_NAMES) {
			common.push({ name, count, file: place[0], offset: place[1] });
		}
	}

	// Names a review found expensive to search: in the file that spells them
	// most, and in the edited one.
	const named = [];
	for (const name of ["id", "name"]) {
		const pattern = new RegExp(`\\b${name}\\b`, "gi");
		const [busiest] = files
			.map((file) => [file, texts.get(file).match(pattern)?.length ?? 0])
			.sort((left, right) => right[1] - left[1]);
		for (const [file, count] of [
			busiest,
			[edited, text.match(pattern)?.length ?? 0],
		]) {
			const offset = texts.get(file).search(pattern);
			if (offset >= 0) {
				named.push({ name, file, count, offset });
			}
		}
	}
	// A method many classes override, where NPSP has one.
	const runnable = files.find((file) => file.endsWith("/TDTM_Runnable.cls"));
	const runAt = runnable ? texts.get(runnable).search(/\brun\s*\(/) : -1;
	if (runAt >= 0) {
		named.push({ name: "TDTM_Runnable.run", file: runnable, offset: runAt });
	}
	// The largest other file with a query, which questions parse again.
	const [queried] = files
		.filter((file) => file !== edited && /\bselect\b/i.test(texts.get(file)))
		.sort((left, right) => texts.get(right).length - texts.get(left).length);

	const plan = {
		files: files.length,
		named,
		queried,
		queriedBurst: queried
			? spread(
					[...texts.get(queried).matchAll(/\b[A-Za-z_]\w*/g)].map(
						({ index }) => index,
					),
					BURST_PLACES,
				)
			: [],
		edited,
		editedLength: text.length,
		editedBytes: Buffer.byteLength(text),
		// Files whose outline is asked, with their size, which picks the budget.
		outlined: others.map((file) => [file, Buffer.byteLength(texts.get(file))]),
		at,
		afterEdit,
		statements,
		questions: others.flatMap((file) =>
			KINDS.flatMap((kind) =>
				placesIn(kind, file, ANSWERED_PER_FILE, UNANSWERED_PER_FILE),
			),
		),
		inLargest: KINDS.flatMap((kind) =>
			placesIn(kind, edited, QUESTIONS_IN_LARGEST, 0),
		),
		references: spread(
			methods.filter(([, , , isAnswered]) => isAnswered),
			REFERENCE_QUESTIONS,
		),
		common,
		burst: spread(
			[...text.matchAll(/\b[A-Za-z_]\w*/g)].map(({ index }) => index),
			BURST_PLACES,
		),
		soakFiles: spread(
			others.filter((file) => bodyOffset(texts.get(file)) >= 0),
			SOAK_FILES,
		),
		workspaceQueries: workspaceSymbolQueries(files, texts),
		hierarchyPlaces: spread(
			files.flatMap((file) =>
				[
					...texts
						.get(file)
						.matchAll(
							/\b(?:class|interface|extends|implements)\s+([A-Za-z_]\w*)/gi,
						),
				].map((match) => [
					file,
					match.index + match[0].length - match[1].length,
				]),
			),
			TYPE_HIERARCHY_PLACES,
		),
		callPlaces: spread(
			files.flatMap((file) =>
				[
					...texts
						.get(file)
						.matchAll(
							/\b(?:public|private|protected|global)\s+(?:(?:static|override|virtual|abstract)\s+)*[\w.<>,[\]]+\s+([A-Za-z_]\w*)\s*\(/gi,
						),
				].map((match) => [file, match.index + match[0].lastIndexOf(match[1])]),
			),
			CALL_HIERARCHY_PLACES,
		),
		// An engine without Apex items (the TypeScript reference) plans none.
		heavyCallPlaces: service.apexItemsAt
			? await heaviestDeclarations(service, corpus, files, texts)
			: [],
		memberPlaces: service.apexItemsAt
			? memberImplementationPlaces(service, corpus, files, texts)
			: [],
	};
	await service.dispose();
	return plan;
}

/**
 * The fixed workspace symbol queries: empty, one letter, and the 3-letter
 * prefix and whole name of sampled type names (from file names) and member
 * names (declared methods), as typing them asks.
 */
const workspaceSymbolQueries = (files, texts) => {
	const types = spread(
		files.map((file) => path.basename(file, ".cls")),
		WORKSPACE_SYMBOL_NAMES,
	);
	const members = spread(
		[
			...new Set(
				files.flatMap((file) =>
					[...texts.get(file).matchAll(/\b(\w+)(?=\s*\([^()]*\)\s*\{)/g)]
						.map(([name]) => name)
						.filter((name) => !/^(if|for|while|catch|switch)$/i.test(name)),
				),
			),
		],
		WORKSPACE_SYMBOL_NAMES,
	);
	return [
		"",
		"a",
		...[...types, ...members].flatMap((name) => [name.slice(0, 3), name]),
	];
};

// ---------------------------------------------------------------------------
// What a sample does

/** Times each question of a list; `answers` counts and digests them. */
async function askAll({ service, corpus, texts }, questions, answers) {
	const samples = {};
	for (const [kind, file, offset] of questions) {
		const [method] = QUESTIONS[kind];
		if (!service[method]) {
			continue;
		}
		const [elapsed, answer] = await timed(() =>
			service[method](path.join(corpus, file), texts(file), offset),
		);
		samples[kind] ??= [];
		samples[kind].push(elapsed);
		if (answers) {
			answers.asked[kind] = (answers.asked[kind] ?? 0) + 1;
			answers.answered[kind] =
				(answers.answered[kind] ?? 0) + (sizeOf(answer) > 0 ? 1 : 0);
			answers.digests[kind] ??= [];
			answers.digests[kind].push(digest(contentOf(answer)));
		}
	}
	return samples;
}

/** Reads the corpus's files once each. */
const textReader = (corpus) => {
	const texts = new Map();
	return (file) => {
		if (!texts.has(file)) {
			texts.set(file, readFileSync(path.join(corpus, file), "utf8"));
		}
		return texts.get(file);
	};
};

/**
 * A fresh start up to the first edit; with `isWhole`, a session: sustained,
 * structural and typed edits, each followed by a question, then warm
 * questions about files nobody is editing and about the largest one.
 */
async function measureSession(job, plan, isWhole) {
	const { corpus, build } = job;
	const texts = textReader(corpus);
	const text = texts(plan.edited);
	const file = path.join(corpus, plan.edited);
	const { engine, service, result } = await startService(job);

	const document = openDocument(service, file, text);
	await service.idle();
	let answered = 0;
	/** The time from an edit until a question about the new text is answered. */
	const editThenAsk = async (start, end, added, kind, offset) => {
		const [elapsed, answer] = await timed(() => {
			document.edit(start, end, added);
			return service[QUESTIONS[kind][0]](file, document.text, offset);
		});
		answered += sizeOf(answer) > 0 ? 1 : 0;
		return elapsed;
	};
	const edits = {
		first: [
			await editThenAsk(
				plan.at,
				plan.at,
				" ",
				"definition",
				plan.afterEdit + 1,
			),
		],
	};
	result.edits = edits;
	if (!isWhole) {
		result.editsAnswered = { first: answered };
		assertRunning(service, build);
		await service.dispose();
		return result;
	}
	result.editsAnswered = { first: answered };

	const collect = async (name, action) => {
		answered = 0;
		edits[name] = [];
		await action(edits[name]);
		result.editsAnswered[name] = answered;
	};
	await collect("sustained", async (samples) => {
		for (let count = 2; count <= SUSTAINED_EDITS + 1; count++) {
			samples.push(
				await editThenAsk(
					plan.at,
					plan.at,
					" ",
					"definition",
					plan.afterEdit + count,
				),
			);
		}
	});
	await service.idle();
	const shifted = plan.afterEdit + SUSTAINED_EDITS + 1;
	await collect("structural", async (samples) => {
		for (let count = 0; count < STRUCTURAL_EDITS; count += 2) {
			const added = `\n\tpublic void addedByBenchmark${count}(Account changed) {}\n`;
			const end = document.text.lastIndexOf("}");
			samples.push(await editThenAsk(end, end, added, "definition", shifted));
			await service.idle();
			samples.push(
				await editThenAsk(end, end + added.length, "", "definition", shifted),
			);
			await service.idle();
		}
	});
	if (service.apexCompletion) {
		await collect("typed completion", async (samples) => {
			for (const statement of plan.statements) {
				for (let index = 0; index < statement.length; index++) {
					const offset = plan.at + index;
					samples.push(
						await editThenAsk(
							offset,
							offset,
							statement[index],
							"completion",
							offset + 1,
						),
					);
				}
				document.edit(plan.at, plan.at + statement.length, "");
			}
		});
	}
	document.reset();
	await service.idle();

	const asking = { service, corpus, texts };
	const mixed = [...plan.questions, ...plan.references];
	result.answers = { asked: {}, answered: {}, digests: {} };
	result.answersInLargest = { asked: {}, answered: {}, digests: {} };
	result.firstAsked = await askAll(asking, mixed, result.answers);
	result.warm = await askAll(asking, mixed);
	await askAll(asking, plan.inLargest, result.answersInLargest);
	result.warmInLargest = await askAll(asking, plan.inLargest);

	assertRunning(service, build);
	result.peakMiB = peakMiB();
	Object.assign(result, await memoryNow(engine));
	// After the memory readings, which the existing budgets compare.
	result.documentSymbol = service.apexDocumentSymbols
		? await measureOutline({ engine, service, corpus, texts }, plan, document)
		: null;
	result.workspaceSymbol = service.apexWorkspaceSymbols
		? await measureWorkspaceSymbols(engine, service, plan)
		: null;
	result.typeHierarchy = service.apexItemsAt
		? await measureTypeHierarchy({ engine, service, corpus, texts }, plan)
		: null;
	result.callHierarchy = service.apexCallsFrom
		? await measureCallHierarchy({ engine, service, corpus, texts }, plan)
		: null;
	assertRunning(service, build);
	await service.dispose();
	return result;
}

/** How many symbols an outline holds, nested ones included. */
const countSymbols = (symbols = []) =>
	symbols.reduce(
		(total, { children }) => total + 1 + countSymbols(children),
		0,
	);

/**
 * Document symbols through the service: each question file's outline from
 * its text, the first time and warm; the open largest file's, from the
 * store, many times; then the open file's after each character typed. The
 * engine's own memory is read before and after the warm requests, which
 * must leave it as it was.
 */
async function measureOutline(
	{ engine, service, corpus, texts },
	plan,
	document,
) {
	const file = path.join(corpus, plan.edited);
	const engineBytes = () =>
		sum(
			Object.values(engine.workspace?.memory?.() ?? {}).filter(
				(value) => typeof value === "number",
			),
		);
	const result = {
		firstAsked: [],
		warm: [],
		largest: [],
		afterEdit: [],
		symbols: [],
		digests: [],
		engineBytesBefore: engineBytes(),
	};
	for (const section of ["firstAsked", "warm"]) {
		for (const [relative] of plan.outlined ?? []) {
			const [elapsed, answer] = await timed(() =>
				service.apexDocumentSymbols(
					path.join(corpus, relative),
					texts(relative),
				),
			);
			result[section].push(elapsed);
			if (section === "firstAsked") {
				result.symbols.push(countSymbols(answer?.items));
				result.digests.push(digest(answer ?? null));
			}
		}
	}
	for (let count = 0; count < OUTLINES_IN_LARGEST; count++) {
		const [elapsed, answer] = await timed(() =>
			service.apexDocumentSymbols(file, document.text),
		);
		result.largest.push(elapsed);
		result.largestSymbols = countSymbols(answer?.items);
	}
	result.engineBytesAfter = engineBytes();

	for (let index = 0; index < OUTLINE_TYPED.length; index++) {
		const offset = plan.at + index;
		const [elapsed] = await timed(() => {
			document.edit(offset, offset, OUTLINE_TYPED[index]);
			return service.apexDocumentSymbols(file, document.text);
		});
		result.afterEdit.push(elapsed);
	}
	document.edit(plan.at, plan.at + OUTLINE_TYPED.length, "");
	await service.idle();
	return result;
}

/**
 * Workspace symbols through the service, as the server asks them: each
 * fixed query, capped, the first time and then warm. The engine's own
 * memory is read before and after, which must leave it as it was.
 */
async function measureWorkspaceSymbols(engine, service, plan) {
	const engineBytes = () =>
		sum(
			Object.values(engine.workspace?.memory?.() ?? {}).filter(
				(value) => typeof value === "number",
			),
		);
	const result = {
		firstAsked: [],
		warm: [],
		counts: [],
		digests: [],
		engineBytesBefore: engineBytes(),
	};
	const ask = (query) =>
		timed(() =>
			service.apexWorkspaceSymbols(query, WORKSPACE_SYMBOL_BUDGETS.limit),
		);
	for (const query of plan.workspaceQueries ?? []) {
		const [elapsed, answer] = await ask(query);
		result.firstAsked.push(elapsed);
		result.counts.push(answer?.items.length ?? 0);
		result.digests.push(digest(answer ?? null));
	}
	for (let round = 0; round < WORKSPACE_SYMBOL_ROUNDS; round++) {
		for (const query of plan.workspaceQueries ?? []) {
			result.warm.push((await ask(query))[0]);
		}
	}
	result.engineBytesAfter = engineBytes();
	return result;
}

/** The one type an `itemsAt` answer names, as the server prepares it. */
const soleType = (at) => {
	const [found, ...rest] = at?.items ?? [];
	return found &&
		rest.length === 0 &&
		found.class === "confirmed" &&
		HIERARCHY_KINDS.has(found.item.kind)
		? found.item
		: undefined;
};

/** The one method or property a place's name stands for, as `soleType`. */
const soleMember = (at) => {
	const [found, ...rest] = at?.items ?? [];
	return found &&
		rest.length === 0 &&
		found.class === "confirmed" &&
		MEMBER_KINDS.has(found.item.kind)
		? found.item
		: undefined;
};

/**
 * The places where member implementations are asked: names of methods and
 * properties declared with a body or, for abstract and interface methods,
 * without. Half the sample is taken from the places that answer more than
 * one item, so that override families are timed; the rest is spread over
 * every candidate, which includes constructors and places that resolve to
 * no member.
 */
const memberImplementationPlaces = (service, corpus, files, texts) => {
	const candidates = files.flatMap((file) =>
		[
			...texts
				.get(file)
				.matchAll(
					/\b(\w+)(?=\s*\([^()]*\)\s*\{)|\b(?!return\b|new\b)[\w.<>[\]]+\s+(\w+)(?=\s*\([^()]*\)\s*;)|\b(\w+)(?=\s*\{\s*(?:get|set)\b)/gi,
				),
		]
			.filter(([name]) => !/^(if|for|while|catch|switch)$/i.test(name))
			.map((match) => [
				file,
				match.index +
					match[0].length -
					(match[1] ?? match[2] ?? match[3]).length,
			]),
	);
	const families = candidates.filter(([file, offset]) => {
		const full = path.join(corpus, file);
		const text = texts.get(file);
		return (
			soleMember(service.apexItemsAt(full, text, offset)) &&
			(service.apexImplementationsAt(full, text, offset)?.items.length ?? 0) > 1
		);
	});
	return [
		...spread(families, MEMBER_IMPLEMENTATION_FAMILIES),
		...spread(
			candidates,
			MEMBER_IMPLEMENTATION_PLACES - MEMBER_IMPLEMENTATION_FAMILIES,
		),
	];
};

/**
 * Type hierarchy and implementations through the service, asking the
 * engine as the server's handlers do, without reading files or converting
 * offsets: `prepare` is `apexItemsAt` and, for one type, its supertypes and
 * subtypes, which its `detail` reads; `supertypes` and `subtypes` are asked
 * by the keys prepared; `implementation` is `apexItemsAt` and, for one
 * type, `apexImplementationsAt`; `memberImplementation` is the same at the
 * names of methods and properties. Each the first time, then warm. The
 * engine's own memory is read before and after, which must leave it as it
 * was.
 */
async function measureTypeHierarchy({ engine, service, corpus, texts }, plan) {
	const engineBytes = () =>
		sum(
			Object.values(engine.workspace?.memory?.() ?? {}).filter(
				(value) => typeof value === "number",
			),
		);
	const kinds = Object.keys(TYPE_HIERARCHY_BUDGETS.milliseconds);
	const result = {
		firstAsked: Object.fromEntries(kinds.map((kind) => [kind, []])),
		warm: Object.fromEntries(kinds.map((kind) => [kind, []])),
		prepared: 0,
		edges: 0,
		implementations: 0,
		memberImplementations: 0,
		memberFamilies: 0,
		digests: [],
		engineBytesBefore: engineBytes(),
	};
	const places = (plan.hierarchyPlaces ?? []).map(([relative, offset]) => [
		path.join(corpus, relative),
		texts(relative),
		offset,
	]);
	const memberPlaces = (plan.memberPlaces ?? []).map(([relative, offset]) => [
		path.join(corpus, relative),
		texts(relative),
		offset,
	]);
	const implementMember = (file, text, offset) =>
		soleMember(service.apexItemsAt(file, text, offset))
			? service.apexImplementationsAt(file, text, offset)
			: undefined;
	const prepare = (file, text, offset) => {
		const prepared = soleType(service.apexItemsAt(file, text, offset));
		if (prepared) {
			service.apexSupertypes(prepared.key);
			service.apexSubtypes(prepared.key);
		}
		return prepared;
	};
	const implement = (file, text, offset) =>
		soleType(service.apexItemsAt(file, text, offset))
			? service.apexImplementationsAt(file, text, offset)
			: undefined;
	// Collected while the first round asks, so that round's prepare samples
	// are the first askings.
	const keys = [];
	for (const section of ["firstAsked", "warm"]) {
		const rounds = section === "warm" ? TYPE_HIERARCHY_ROUNDS : 1;
		const samples = result[section];
		for (let round = 0; round < rounds; round++) {
			for (const place of places) {
				const [preparing, prepared] = await timed(() => prepare(...place));
				samples.prepare.push(preparing);
				if (section === "firstAsked" && prepared) {
					keys.push(prepared.key);
				}
				const [implementing, found] = await timed(() => implement(...place));
				samples.implementation.push(implementing);
				if (section === "firstAsked") {
					result.implementations += found?.items.length ?? 0;
					result.digests.push(digest(found ?? null));
				}
			}
			for (const place of memberPlaces) {
				const [implementing, found] = await timed(() =>
					implementMember(...place),
				);
				samples.memberImplementation.push(implementing);
				if (section === "firstAsked") {
					result.memberImplementations += found?.items.length ?? 0;
					result.memberFamilies += (found?.items.length ?? 0) > 1 ? 1 : 0;
					result.digests.push(digest(found ?? null));
				}
			}
			for (const key of keys) {
				const [above, supertypes] = await timed(() =>
					service.apexSupertypes(key),
				);
				samples.supertypes.push(above);
				const [below, subtypes] = await timed(() => service.apexSubtypes(key));
				samples.subtypes.push(below);
				if (section === "firstAsked") {
					result.edges +=
						(supertypes?.items.length ?? 0) + (subtypes?.items.length ?? 0);
					result.digests.push(digest([supertypes, subtypes]));
				}
			}
		}
	}
	result.prepared = keys.length;
	result.engineBytesAfter = engineBytes();
	return result;
}

/**
 * The heaviest declarations as 005B chose them
 * (`navigation-measure.mjs`, `measureReferences`): for each of the
 * `HEAVIEST_NAMES` method names the most files mention, up to
 * `HEAVIEST_DECLARATIONS` of its declarations, those whose type name the
 * most files mention first, and of them the one whose references search
 * lists the most uses, as `[file, offset]`.
 */
async function heaviestDeclarations(service, corpus, files, texts) {
	const declaration =
		/\b(?:public|private|protected|global)\s+(?:(?:static|override|virtual|abstract)\s+)*[\w.<>,[\]]+\s+([A-Za-z_]\w*)\s*\(/gi;
	const places = new Map();
	for (const file of files) {
		for (const match of texts.get(file).matchAll(declaration)) {
			const name = match[1].toLowerCase();
			const found = places.get(name) ?? [];
			found.push([file, match.index + match[0].lastIndexOf(match[1])]);
			places.set(name, found);
		}
	}
	const words = files.map(
		(file) =>
			new Set(
				texts
					.get(file)
					.toLowerCase()
					.match(/[a-z_]\w*/g) ?? [],
			),
	);
	const filesMentioning = (name) =>
		words.filter((inFile) => inFile.has(name.toLowerCase())).length;
	const typeOf = ([file, offset]) => {
		const [only] =
			service.apexItemsAt(path.join(corpus, file), texts.get(file), offset)
				?.items ?? [];
		return only?.item.container?.split(".").pop() ?? "";
	};
	const heaviest = [];
	const names = [...places.keys()]
		.map((name) => [name, filesMentioning(name)])
		.sort(([a, left], [b, right]) => right - left || a.localeCompare(b))
		.slice(0, HEAVIEST_NAMES);
	for (const [name] of names) {
		const ranked = places
			.get(name)
			.map((place) => [place, filesMentioning(typeOf(place))])
			.sort(([, left], [, right]) => right - left)
			.slice(0, HEAVIEST_DECLARATIONS);
		let best;
		for (const [place] of ranked) {
			const [file, offset] = place;
			const uses = (
				await service.references(
					path.join(corpus, file),
					texts.get(file),
					offset,
				)
			).length;
			if (best === undefined || uses > best.uses) {
				best = { place, uses };
			}
		}
		heaviest.push(best.place);
	}
	return heaviest;
}

/**
 * Outgoing calls through the service, asking the engine as the server's
 * handler does, without reading files or converting offsets: the callable
 * at each sampled method's name by `apexItemsAt`, then `apexCallsFrom` for
 * its key and the file's text, each the first time, then warm. The
 * engine's own memory is read before and after, which must leave it as it
 * was.
 */
async function measureCallHierarchy({ engine, service, corpus, texts }, plan) {
	const engineBytes = () =>
		sum(
			Object.values(engine.workspace?.memory?.() ?? {}).filter(
				(value) => typeof value === "number",
			),
		);
	const result = {
		firstAsked: { outgoing: [], incoming: [] },
		warm: { outgoing: [], incoming: [] },
		heaviest: { incoming: [], references: [] },
		prepared: 0,
		callees: 0,
		callers: 0,
		notComplete: 0,
		digests: [],
		engineBytesBefore: engineBytes(),
	};
	const keysAt = (places) =>
		places.flatMap(([relative, offset]) => {
			const found = service.apexItemsAt(
				path.join(corpus, relative),
				texts(relative),
				offset,
			);
			const [only, ...rest] = found?.items ?? [];
			return only &&
				rest.length === 0 &&
				only.class === "confirmed" &&
				only.item.kind !== "trigger" &&
				CALLER_KINDS.has(only.item.kind)
				? [only.item.key]
				: [];
		});
	const callers = [];
	for (const [relative, offset] of plan.callPlaces ?? []) {
		const file = path.join(corpus, relative);
		const text = texts(relative);
		const found = service.apexItemsAt(file, text, offset);
		const [only, ...rest] = found?.items ?? [];
		if (
			only &&
			rest.length === 0 &&
			only.class === "confirmed" &&
			CALLER_KINDS.has(only.item.kind)
		) {
			callers.push([only.item.key, text]);
		}
	}
	result.prepared = callers.length;
	for (const section of ["firstAsked", "warm"]) {
		const rounds = section === "warm" ? CALL_HIERARCHY_ROUNDS : 1;
		for (let round = 0; round < rounds; round++) {
			for (const [key, text] of callers) {
				const [elapsed, calls] = await timed(() =>
					service.apexCallsFrom(key, text),
				);
				result[section].outgoing.push(elapsed);
				if (section === "firstAsked") {
					result.callees += calls?.items.length ?? 0;
					result.digests.push(digest(calls ?? null));
				}
			}
		}
	}
	// Incoming calls as the server's handler searches them, files read
	// through the service, without converting offsets.
	if (service.apexIncomingCalls) {
		const incoming = async (key) => {
			const [elapsed, report] = await timed(() =>
				service.apexIncomingCalls(key, service.readText),
			);
			return [elapsed, report];
		};
		const sampled = keysAt(plan.callPlaces ?? []);
		for (const section of ["firstAsked", "warm"]) {
			const rounds = section === "warm" ? CALL_HIERARCHY_ROUNDS : 1;
			for (let round = 0; round < rounds; round++) {
				for (const key of sampled) {
					const [elapsed, report] = await incoming(key);
					result[section].incoming.push(elapsed);
					if (section === "firstAsked") {
						result.callers += report?.callers.length ?? 0;
						result.notComplete += report?.complete === false ? 1 : 0;
						result.digests.push(digest(report ?? null));
					}
				}
			}
		}
		// The same declarations' references, in the same rounds, so that the
		// two compare in one run, as 005B's condition reads them.
		const heavy = (plan.heavyCallPlaces ?? []).flatMap((place) =>
			keysAt([place]).map((key) => [place, key]),
		);
		for (let round = 0; round <= CALL_HIERARCHY_ROUNDS; round++) {
			for (const [[relative, offset], key] of heavy) {
				const [references] = await timed(() =>
					service.references(
						path.join(corpus, relative),
						texts(relative),
						offset,
						service.readText,
					),
				);
				const [elapsed] = await incoming(key);
				result.heaviest.references.push(references);
				result.heaviest.incoming.push(elapsed);
			}
		}
	}
	result.engineBytesAfter = engineBytes();
	return result;
}

/** Memory after forced collections. */
async function memoryNow(engine) {
	const { getHeapSpaceStatistics } = await import("node:v8");
	// V8 sizes the young generation by the allocation rate, and resident memory
	// steps with it. Read before the forced collections.
	const youngBytes = sum(
		getHeapSpaceStatistics()
			.filter(({ space_name }) => space_name.startsWith("new"))
			.map(({ space_size }) => space_size),
	);
	for (let turn = 0; turn < 3; turn++) {
		global.gc();
		// Finalizers, which free the addon's objects, run between turns.
		await new Promise((resolve) => setImmediate(resolve));
	}
	const { rss, heapUsed, external } = process.memoryUsage();
	const inMiB = (bytes) => Number((bytes / BYTES_PER_MEBIBYTE).toFixed(3));
	const memory = {
		rssMiB: inMiB(rss),
		heapMiB: inMiB(heapUsed),
		externalMiB: inMiB(external),
		youngMiB: inMiB(youngBytes),
	};
	// Only the consolidated engine reports its own memory.
	if (typeof engine.workspace?.memory === "function") {
		const bytes = Object.values(engine.workspace.memory()).filter(
			(value) => typeof value === "number",
		);
		memory.engineMiB = inMiB(sum(bytes));
	}
	if (engine.linearMemory) {
		memory.linearMiB = inMiB(engine.linearMemory.buffer.byteLength);
	}
	return memory;
}

/**
 * Repeats what a working day does, on a copy of the corpus: opens a file,
 * edits it with names never seen before, asks, closes it, and changes,
 * removes and restores it on disk. A cycle visits every file once and ends in
 * the state it began in; its memory is sampled then. First `cycles` without a
 * rescan, which starts a new engine, then half as many with one each.
 */
async function measureSoak(job, plan) {
	const copy = realpathSync(
		mkdtempSync(path.join(os.tmpdir(), "tatzeroko-soak-")),
	);
	try {
		cpSync(job.corpus, copy, {
			recursive: true,
			filter: (source) => path.basename(source) !== ".git",
		});
		const { engine, service } = await startService({ ...job, corpus: copy });
		const texts = textReader(copy);
		const manifest = path.join(copy, "sfdx-project.json");
		const manifestText = readFileSync(manifest, "utf8");
		const phases = { steady: [], rescans: [] };
		let iteration = 0;

		const iterate = async (relative) => {
			iteration++;
			const file = path.join(copy, relative);
			const text = texts(relative);
			const at = bodyOffset(text);
			const document = openDocument(service, file, text);
			const typed = `Integer typed${iteration} = 1;`;
			for (let index = 0; index < typed.length; index++) {
				document.edit(at + index, at + index, typed[index]);
				service.apexCompletion?.(file, document.text, at + index + 1);
			}
			const end = document.text.lastIndexOf("}");
			document.edit(
				end,
				end,
				`\n\tpublic void added${iteration}(Account changed) {}\n`,
			);
			service.definitions(file, document.text, at);
			await service.idle();
			document.reset();
			await askAll(
				{ service, corpus: copy, texts },
				plan.questions.filter(([, questioned]) => questioned === relative),
			);
			await askAll({ service, corpus: copy, texts }, [
				plan.references[iteration % plan.references.length],
			]);
			service.documentClosed(file);
			await service.idle();

			writeFileSync(file, text.replace(/\}\s*$/, `// saved ${iteration}\n}\n`));
			service.filesChanged([file]);
			await service.idle();
			rmSync(file);
			service.filesChanged([file]);
			await service.idle();
			writeFileSync(file, text);
			service.filesChanged([file]);
			await service.idle();
		};
		for (const [phase, cycles] of [
			["steady", job.cycles],
			["rescans", Math.ceil(job.cycles / 2)],
		]) {
			for (let cycle = 0; cycle < cycles; cycle++) {
				for (const file of plan.soakFiles) {
					await iterate(file);
				}
				if (phase === "rescans") {
					writeFileSync(manifest, `${manifestText}${" ".repeat(cycle % 2)}`);
					service.filesChanged([manifest]);
					await service.idle();
				}
				phases[phase].push(await memoryNow(engine));
			}
		}
		assertRunning(service, job.build);
		await service.dispose();
		return { iterations: iteration, phases };
	} finally {
		rmSync(copy, { recursive: true, force: true });
	}
}

/**
 * Many questions at once, in the largest file and about the most common
 * names. Samples keep the plan's order, so that a slow place can be named.
 */
async function measureHeavy(job, plan) {
	const { corpus } = job;
	const texts = textReader(corpus);
	const text = texts(plan.edited);
	const file = path.join(corpus, plan.edited);
	const { service, result } = await startService(job);
	const document = openDocument(service, file, text);
	await service.idle();

	const common = { samples: [], found: [] };
	for (const isRepeat of [false, true]) {
		for (const { file: place, offset } of plan.common) {
			const [elapsed, answer] = await timed(() =>
				service.references(path.join(corpus, place), texts(place), offset),
			);
			if (isRepeat) {
				common.samples.push(elapsed);
				common.found.push(answer.length);
			}
		}
	}

	const named = [];
	for (const { file: place, offset } of plan.named ?? []) {
		const [elapsed, answer] = await timed(() =>
			service.references(path.join(corpus, place), texts(place), offset),
		);
		named.push([elapsed, answer.length]);
	}
	const queriedHovers = [];
	if (plan.queried) {
		const queried = path.join(corpus, plan.queried);
		for (const offset of plan.queriedBurst) {
			const [elapsed] = await timed(() =>
				service.apexHover(queried, texts(plan.queried), offset),
			);
			queriedHovers.push(elapsed);
		}
	}

	const burst = {};
	for (const kind of ["hover", "definition"]) {
		burst[kind] = [];
		for (const offset of plan.burst) {
			const [elapsed] = await timed(() =>
				service[QUESTIONS[kind][0]](file, text, offset),
			);
			burst[kind].push(elapsed);
		}
	}

	const typed = { completion: [], references: [], referencesToId: [] };
	const id = plan.named?.find(
		({ name, file: place }) => name === "id" && place === plan.edited,
	);
	for (const statement of plan.statements) {
		for (let index = 0; index < statement.length; index++) {
			const offset = plan.at + index;
			const [completing] = await timed(() => {
				document.edit(offset, offset, statement[index]);
				return service.apexCompletion?.(file, document.text, offset + 1);
			});
			typed.completion.push(completing);
			if (index % 5 === 0) {
				// The method the edit question asks about, moved by the typing.
				const [elapsed] = await timed(() =>
					service.references(file, document.text, plan.afterEdit + index + 1),
				);
				typed.references.push(elapsed);
			}
			if (id && index % 5 === 2) {
				// Typed text lies before it, so it moved with the typing.
				const offset = id.offset + (id.offset >= plan.at ? index + 1 : 0);
				const [elapsed] = await timed(() =>
					service.references(file, document.text, offset),
				);
				typed.referencesToId.push(elapsed);
			}
		}
		document.edit(plan.at, plan.at + statement.length, "");
	}
	assertRunning(service, job.build);
	await service.dispose();
	return { ...result, common, named, queriedHovers, burst, typed };
}

// ---------------------------------------------------------------------------
// Running

/** Runs one job in a fresh process and reads what it prints. */
const runJob = (job) => {
	const output = execFileSync(
		process.execPath,
		[
			"--expose-gc",
			...job.nodeFlags,
			fileURLToPath(import.meta.url),
			"--sample",
			JSON.stringify(job),
		],
		{
			encoding: "utf8",
			stdio: ["ignore", "pipe", "inherit"],
			maxBuffer: 1 << 28,
		},
	);
	return JSON.parse(output.trim().split("\n").at(-1));
};

const revisionOf = (checkout) => {
	const git = (...parameters) =>
		execFileSync("git", ["-C", checkout, ...parameters], {
			encoding: "utf8",
		}).trim();
	const isDirty = git("status", "--porcelain", "--untracked-files=no") !== "";
	return `${git("rev-parse", "--short", "HEAD")}${isDirty ? " with changes" : ""}`;
};

/** Every engine on every corpus, each sample in its own process. */
function runAll({
	engines,
	mode,
	runs,
	starts,
	cycles,
	nodeFlags,
	corporaFolder,
	corpora,
}) {
	const report = {
		recorded: new Date().toISOString(),
		platform: `${process.platform}-${process.arch}`,
		cpu: `${os.cpus()[0]?.model}, ${os.cpus().length} cores`,
		node: process.version,
		nodeFlags,
		mode,
		engines: Object.fromEntries(
			engines.map(({ label, build, checkout }) => [
				label,
				{ build, revision: revisionOf(checkout) },
			]),
		),
		corpora: {},
	};
	for (const name of corpora) {
		const corpus = path.resolve(corporaFolder, name);
		const temporary = mkdtempSync(path.join(os.tmpdir(), "tatzeroko-plan-"));
		const planFile = path.join(temporary, "plan.json");
		try {
			// The first engine plans: the TypeScript one when there is a reference.
			const plan = runJob({
				...engines[0],
				corpus,
				kind: "plan",
				nodeFlags,
			});
			// The TypeScript reference has no Apex items, so the places for
			// call hierarchy and member implementations come from a Rust engine;
			// a run without one plans none.
			const rust = engines.find(({ build }) => build !== "typescript");
			if (engines[0].build === "typescript" && rust) {
				const rustPlan = runJob({
					...rust,
					corpus,
					kind: "plan",
					nodeFlags,
				});
				plan.heavyCallPlaces = rustPlan.heavyCallPlaces;
				plan.memberPlaces = rustPlan.memberPlaces;
			}
			writeFileSync(planFile, JSON.stringify(plan));
			const results = { plan, load: [os.loadavg()[0]] };
			const collect = (section, kind, count) => {
				results[section] = Object.fromEntries(
					engines.map(({ label }) => [label, []]),
				);
				for (let run = 0; run < count; run++) {
					// Another engine goes first each time.
					for (let turn = 0; turn < engines.length; turn++) {
						const engine = engines[(run + turn) % engines.length];
						results[section][engine.label].push(
							runJob({
								...engine,
								corpus,
								kind,
								planFile,
								cycles,
								nodeFlags,
							}),
						);
					}
				}
			};
			if (mode === "session") {
				collect("sessions", "session", runs);
				collect("starts", "start", starts);
				keepFirstDigests(results.sessions);
			} else {
				collect(mode, mode, runs);
			}
			results.load.push(os.loadavg()[0]);
			report.corpora[name] = results;
		} finally {
			rmSync(temporary, { recursive: true, force: true });
		}
	}
	return report;
}

/** Digests of every answer are only worth keeping once per engine. */
const keepFirstDigests = (sessions) => {
	for (const results of Object.values(sessions)) {
		for (const {
			answers,
			answersInLargest,
			documentSymbol,
			workspaceSymbol,
			typeHierarchy,
			callHierarchy,
		} of results.slice(1)) {
			delete answers.digests;
			delete answersInLargest.digests;
			delete documentSymbol?.digests;
			delete workspaceSymbol?.digests;
			delete typeHierarchy?.digests;
			delete callHierarchy?.digests;
		}
	}
};

// ---------------------------------------------------------------------------
// Judging recorded results

/** Reads several recordings as one; see the top of the file. */
function mergeReports(reports) {
	const merged = { ...reports[0], corpora: {}, engines: {} };
	for (const { corpora, engines, nodeFlags = [] } of reports) {
		if (nodeFlags.join(" ") !== (merged.nodeFlags ?? []).join(" ")) {
			throw new Error("recordings made with different --node-flags");
		}
		Object.assign(merged.engines, engines);
		for (const [name, results] of Object.entries(corpora)) {
			merged.corpora[name] ??= {};
			const target = merged.corpora[name];
			for (const [section, value] of Object.entries(results)) {
				if (section === "soak") {
					target.soak ??= {};
					for (const [label, soaks] of Object.entries(value)) {
						target.soak[label] = [...(target.soak[label] ?? []), ...soaks];
					}
				} else if (["sessions", "starts", "heavy"].includes(section)) {
					target[section] = { ...target[section], ...value };
				} else {
					target[section] = value;
				}
			}
		}
	}
	return merged;
}

/** A small seeded generator, so that a check gives the same intervals twice. */
const createRandom = (seed) => {
	let state = seed;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 4294967296;
	};
};

/**
 * A 95% interval of a ratio of two statistics, by resampling whole processes:
 * samples of one process are not independent of each other.
 */
function ratioInterval(statistic, measured, baseline) {
	const random = createRandom(1);
	const resample = (processes) =>
		statistic(
			processes.flatMap(
				() => processes[Math.floor(random() * processes.length)],
			),
		);
	const ratios = Array.from(
		{ length: 400 },
		() => resample(measured) / resample(baseline),
	);
	return [quantile(ratios, 0.025), quantile(ratios, 0.975)];
}

/**
 * Whether a memory series still climbs. The first quarter is warm-up. The
 * rest is cut in thirds; it climbs when the last third's median is above the
 * first's by more than 2% and 0.5 MiB (RSS: 1 MiB), and at least a quarter of
 * that rise came after the middle third, so a series that levels off does not.
 */
function isClimbing(series, metric) {
	const settled = series.slice(Math.ceil(series.length / 4));
	const third = Math.floor(settled.length / 3);
	const [first, middle, last] = [
		settled.slice(0, third),
		settled.slice(third, 2 * third),
		settled.slice(2 * third),
	].map(median);
	const rise = last - first;
	const floor = Math.max(metric === "rssMiB" ? 1 : 0.5, first * 0.02);
	return {
		first,
		last,
		perCycle: rise / (2 * third),
		isClimbing: rise > floor && last - middle > rise / 4,
	};
}

/** Every memory metric of every phase of one engine's soaks. */
const judgeSoaks = (soaks) =>
	["steady", "rescans"].flatMap((phase) =>
		["rssMiB", "heapMiB", "externalMiB", "engineMiB", "linearMiB"].flatMap(
			(metric) => {
				const runs = soaks
					.map(({ phases }) => phases[phase].map((sample) => sample[metric]))
					.filter((series) => series[0] !== undefined)
					.map((series) => isClimbing(series, metric));
				return runs.length > 0 ? [{ phase, metric, runs }] : [];
			},
		),
	);

/**
 * Compares every engine of a report with the baseline. Pure: reads only the
 * report. A row with `isBinding` decides; the others show another reading of
 * the same requirement. What was not measured does not pass.
 */
function judge(report, baselineLabel) {
	const rows = [];
	for (const [corpus, results] of Object.entries(report.corpora)) {
		const labels = Object.keys(results.sessions ?? results.soak ?? {}).filter(
			(label) => label !== baselineLabel,
		);
		for (const label of labels) {
			const add = (requirement, measure, row) =>
				rows.push({ corpus, label, requirement, measure, ...row });
			/** One statistic of samples grouped by process, against the baseline. */
			const compare = (
				requirement,
				measure,
				statistic,
				read,
				limitOf,
				isBinding = true,
			) => {
				const [measured, baseline] = [label, baselineLabel].map((engine) =>
					read(engine).filter((samples) => samples?.length > 0),
				);
				if (measured.length === 0 || baseline.length === 0) {
					add(requirement, measure, { isBinding, isMissing: true });
					return;
				}
				const value = statistic(measured.flat());
				const reference = statistic(baseline.flat());
				const limit = limitOf(reference);
				add(requirement, measure, {
					isBinding,
					value,
					reference,
					ratio: value / reference,
					interval: ratioInterval(statistic, measured, baseline),
					limit,
					samples: measured.flat().length,
					isPassing: value <= limit,
				});
			};
			const sessions = (engine) => results.sessions?.[engine] ?? [];
			const processes = (engine) => [
				...sessions(engine),
				...(results.starts?.[engine] ?? []),
			];
			const times = (ratio) => (reference) => reference * ratio;

			const cold = times(LIMITS.coldRatio);
			compare(
				"Cold initialization",
				"engine load and index, median",
				median,
				(engine) =>
					processes(engine).map(({ engineLoadMs, initializeMs }) => [
						engineLoadMs + initializeMs,
					]),
				cold,
			);
			for (const [measure, statistic] of [
				["index only, median", median],
				["index only, p95", p95],
			]) {
				compare(
					"Cold initialization",
					measure,
					statistic,
					(engine) =>
						processes(engine).map(({ initializeMs }) => [initializeMs]),
					cold,
					false,
				);
			}

			const warm = (reference) =>
				Math.max(
					reference * LIMITS.warmRatio,
					reference + LIMITS.warmMilliseconds,
				);
			const kinds = Object.keys(QUESTIONS);
			const planned = [
				...(results.plan?.questions ?? []),
				...(results.plan?.references ?? []),
			];
			for (const kind of kinds) {
				const places = planned.filter(([asked]) => asked === kind);
				const isAnswered = ([, , , answered]) => answered;
				const isJudgedAnswered =
					places.filter(isAnswered).length >= LEAST_ANSWERED;
				compare(
					"Warm query p95",
					isJudgedAnswered ? `${kind}, answered` : `${kind}, few answered`,
					p95,
					(engine) =>
						sessions(engine).map(({ warm }) =>
							warm[kind]?.filter(
								(_, index) => !isJudgedAnswered || isAnswered(places[index]),
							),
						),
					warm,
				);
				if (kind !== "references") {
					compare(
						"Warm query p95",
						`${kind}, largest file`,
						p95,
						(engine) =>
							sessions(engine).map(({ warmInLargest }) => warmInLargest[kind]),
						warm,
					);
				}
				compare(
					"Warm query p95",
					`${kind}, unanswered too`,
					p95,
					(engine) => sessions(engine).map(({ warm }) => warm[kind]),
					warm,
					false,
				);
				compare(
					"Warm query p95",
					`${kind}, asked the first time`,
					p95,
					(engine) =>
						sessions(engine).map(({ firstAsked }) => firstAsked[kind]),
					warm,
					false,
				);
			}
			compare(
				"Warm query p95",
				"all kinds pooled",
				p95,
				(engine) =>
					sessions(engine).map(({ warm }) => Object.values(warm).flat()),
				warm,
				false,
			);

			const edit = (reference) =>
				Math.min(LIMITS.editMilliseconds, reference * LIMITS.editRatio);
			for (const kind of EDITS) {
				compare(
					"Edit-to-query p95",
					kind,
					p95,
					(engine) => processes(engine).map(({ edits }) => edits[kind]),
					edit,
				);
			}
			compare(
				"Edit-to-query p95",
				"all edits pooled",
				p95,
				(engine) =>
					sessions(engine).map(({ edits }) => Object.values(edits).flat()),
				edit,
				false,
			);

			const peak = times(LIMITS.peakRatio);
			compare(
				"Peak RSS",
				"whole session, median",
				median,
				(engine) => sessions(engine).map(({ peakMiB }) => [peakMiB]),
				peak,
			);
			compare(
				"Peak RSS",
				"whole session, highest",
				(samples) => Math.max(...samples),
				(engine) => sessions(engine).map(({ peakMiB }) => [peakMiB]),
				peak,
				false,
			);
			compare(
				"Peak RSS",
				"after indexing, median",
				median,
				(engine) => processes(engine).map(({ startPeakMiB }) => [startPeakMiB]),
				peak,
				false,
			);

			judgeOutline(
				results,
				sessions(label),
				report.engines?.[label]?.build,
				add,
			);
			judgeWorkspaceSymbols(
				corpus,
				sessions(label),
				report.engines?.[label]?.build,
				add,
			);
			judgeTypeHierarchy(
				corpus,
				sessions(label),
				report.engines?.[label]?.build,
				add,
			);
			judgeCallHierarchy(
				corpus,
				sessions(label),
				report.engines?.[label]?.build,
				add,
			);

			const soaks = judgeSoaks(results.soak?.[label] ?? []);
			if (soaks.length === 0) {
				add("Memory growth", "soak", { isBinding: true, isMissing: true });
			}
			for (const { phase, metric, runs } of soaks) {
				// One climbing run is a suspicion that a second one must refute.
				const isPassing =
					runs.filter((run) => run.isClimbing).length <
					(runs.length > 1 ? 2 : 1);
				add("Memory growth", `${metric}, ${phase}`, {
					isBinding: true,
					value: runs.at(-1).last,
					reference: runs.at(-1).first,
					ratio: runs.at(-1).last / runs.at(-1).first,
					runs,
					isPassing,
				});
			}
		}
	}
	return rows;
}

/**
 * The `documentSymbol` kind against its absolute budgets. An engine whose
 * service has no outline recorded `null`, and is not judged; one that
 * recorded nothing is not measured, which does not pass.
 */
function judgeOutline(results, sessions, build, add) {
	if (
		sessions.length > 0 &&
		sessions.every(({ documentSymbol }) => documentSymbol === null)
	) {
		return;
	}
	const runs = sessions
		.map(({ documentSymbol }) => documentSymbol)
		.filter(Boolean);
	const { plan } = results;
	const budget = (bytes, file) => {
		if (bytes <= OUTLINE_BUDGETS.smallBytes) {
			return OUTLINE_BUDGETS.small[build];
		}
		return file === OUTLINE_BUDGETS.largeFile
			? OUTLINE_BUDGETS.large[build]
			: undefined;
	};
	const absolute = (requirement, measure, samples, limit, isBinding = true) => {
		if (samples.length === 0 || (isBinding && limit === undefined)) {
			add(requirement, measure, { isBinding, isMissing: true });
			return;
		}
		const value = p95(samples);
		add(requirement, measure, {
			isBinding,
			value,
			limit,
			samples: samples.length,
			isPassing: limit === undefined || value <= limit,
		});
	};
	const sizes = (plan?.outlined ?? []).map(([, bytes]) => bytes);
	const filesWhere = (section, accept) =>
		runs.flatMap((run) =>
			run[section].filter((_, index) => accept(sizes[index])),
		);
	const isSmall = (bytes) => bytes <= OUTLINE_BUDGETS.smallBytes;

	absolute(
		"Document symbols p95",
		"question files up to 150 KiB, warm",
		filesWhere("warm", isSmall),
		OUTLINE_BUDGETS.small[build],
	);
	const largest = budget(
		plan?.editedBytes ?? Number.POSITIVE_INFINITY,
		plan?.edited,
	);
	absolute(
		"Document symbols p95",
		`largest file, ${Math.round((plan?.editedBytes ?? 0) / 1024)} KiB, warm`,
		runs.flatMap(({ largest: samples }) => samples),
		largest,
		largest !== undefined,
	);
	absolute(
		"Edit-to-outline p95",
		"typed in the largest file",
		runs.flatMap(({ afterEdit }) => afterEdit),
		OUTLINE_BUDGETS.editMilliseconds,
	);
	const growth = runs.map(
		({ engineBytesBefore, engineBytesAfter }) =>
			engineBytesAfter - engineBytesBefore,
	);
	add("Engine memory", "memory() after outline requests, bytes added", {
		isBinding: true,
		...(growth.length === 0
			? { isMissing: true }
			: {
					value: Math.max(...growth),
					limit: 0,
					isPassing: Math.max(...growth) <= 0,
				}),
	});
	absolute(
		"Document symbols p95",
		"question files up to 150 KiB, asked the first time",
		filesWhere("firstAsked", isSmall),
		OUTLINE_BUDGETS.small[build],
		false,
	);
	absolute(
		"Document symbols p95",
		"question files over 150 KiB, warm (no budget)",
		filesWhere("warm", (bytes) => !isSmall(bytes)),
		undefined,
		false,
	);
}

const show = (value) =>
	value === undefined ? "—" : value.toFixed(value < 10 ? 3 : 1);

/** Prints the judgement; true when every binding row passed. */
function printJudgement(report, baselineLabel) {
	const rows = judge(report, baselineLabel);
	const verdictOf = ({ isMissing, isPassing }) => {
		if (isMissing) {
			return "NOT MEASURED";
		}
		return isPassing ? "pass" : "FAIL";
	};
	for (const isBinding of [true, false]) {
		console.log(
			isBinding
				? `\n## Budgets, against ${baselineLabel}\n`
				: "\n## Other readings, which do not decide\n",
		);
		console.log(
			"| Corpus | Engine | Requirement | Measure | Value | Baseline | Ratio (95%) | Limit | Verdict |",
		);
		console.log("|---|---|---|---|---:|---:|---:|---:|---|");
		for (const row of rows.filter((entry) => entry.isBinding === isBinding)) {
			const interval = row.interval
				? ` (${row.interval.map((bound) => bound.toFixed(2)).join("–")})`
				: "";
			console.log(
				`| ${row.corpus} | ${row.label} | ${row.requirement} | ${row.measure} | ${show(row.value)} | ${show(row.reference)} | ${row.ratio === undefined ? "—" : row.ratio.toFixed(2)}${interval} | ${show(row.limit)} | ${verdictOf(row)} |`,
			);
		}
	}
	const failures = rows.filter((row) => row.isBinding && !row.isPassing);
	console.log(
		`\n${failures.length === 0 ? "Every budget is met." : `${failures.length} binding measures fail or were not measured.`}`,
	);
	return failures.length === 0;
}

/**
 * The `workspaceSymbol` kind against its absolute budgets, binding on
 * NPSP and shown elsewhere. An engine whose service has no workspace
 * symbols recorded `null`, and is not judged.
 */
function judgeWorkspaceSymbols(corpus, sessions, build, add) {
	if (
		sessions.length > 0 &&
		sessions.every(({ workspaceSymbol }) => workspaceSymbol === null)
	) {
		return;
	}
	const runs = sessions
		.map(({ workspaceSymbol }) => workspaceSymbol)
		.filter(Boolean);
	const isBinding = corpus === WORKSPACE_SYMBOL_BUDGETS.corpus;
	const limit = WORKSPACE_SYMBOL_BUDGETS.milliseconds[build];
	for (const [measure, section] of [
		["fixed queries, warm", "warm"],
		["fixed queries, asked the first time", "firstAsked"],
	]) {
		const samples = runs.flatMap((run) => run[section]);
		const isSectionBinding = isBinding && section === "warm";
		if (samples.length === 0 || (isSectionBinding && limit === undefined)) {
			add("Workspace symbols p95", measure, {
				isBinding: isSectionBinding,
				isMissing: true,
			});
			continue;
		}
		const value = p95(samples);
		add("Workspace symbols p95", measure, {
			isBinding: isSectionBinding,
			value,
			limit,
			samples: samples.length,
			isPassing: limit === undefined || value <= limit,
		});
	}
	const counts = runs.flatMap(({ counts }) => counts);
	add("Workspace symbols", "symbols in an answer, most", {
		isBinding,
		...(counts.length === 0
			? { isMissing: true }
			: {
					value: Math.max(...counts),
					limit: WORKSPACE_SYMBOL_BUDGETS.limit,
					isPassing: Math.max(...counts) <= WORKSPACE_SYMBOL_BUDGETS.limit,
				}),
	});
	const growth = runs.map(
		({ engineBytesBefore, engineBytesAfter }) =>
			engineBytesAfter - engineBytesBefore,
	);
	add(
		"Engine memory",
		"memory() after workspace symbol requests, bytes added",
		{
			isBinding,
			...(growth.length === 0
				? { isMissing: true }
				: {
						value: Math.max(...growth),
						limit: 0,
						isPassing: Math.max(...growth) <= 0,
					}),
		},
	);
}

/**
 * The `typeHierarchy` kinds against their absolute budgets, binding on
 * NPSP and shown elsewhere. An engine whose service has no type hierarchy
 * recorded `null`, and is not judged.
 */
function judgeTypeHierarchy(corpus, sessions, build, add) {
	if (
		sessions.length > 0 &&
		sessions.every(({ typeHierarchy }) => typeHierarchy === null)
	) {
		return;
	}
	const runs = sessions
		.map(({ typeHierarchy }) => typeHierarchy)
		.filter(Boolean);
	const isBinding = corpus === TYPE_HIERARCHY_BUDGETS.corpus;
	for (const [kind, limits] of Object.entries(
		TYPE_HIERARCHY_BUDGETS.milliseconds,
	)) {
		const limit = limits[build];
		for (const [measure, section] of [
			["warm", "warm"],
			["asked the first time", "firstAsked"],
		]) {
			const samples = runs.flatMap((run) => run[section][kind]);
			const isSectionBinding = isBinding && section === "warm";
			const title = `Type hierarchy p95: ${kind}`;
			if (samples.length === 0 || (isSectionBinding && limit === undefined)) {
				add(title, measure, { isBinding: isSectionBinding, isMissing: true });
				continue;
			}
			const value = p95(samples);
			add(title, measure, {
				isBinding: isSectionBinding,
				value,
				limit,
				samples: samples.length,
				isPassing: limit === undefined || value <= limit,
			});
		}
	}
	const growth = runs.map(
		({ engineBytesBefore, engineBytesAfter }) =>
			engineBytesAfter - engineBytesBefore,
	);
	add(
		"Engine memory",
		"memory() after type hierarchy and implementation requests, bytes added",
		{
			isBinding,
			...(growth.length === 0
				? { isMissing: true }
				: {
						value: Math.max(...growth),
						limit: 0,
						isPassing: Math.max(...growth) <= 0,
					}),
		},
	);
}

/**
 * The `callHierarchy` kinds against their absolute budgets: outgoing calls
 * binding on NPSP and shown elsewhere, incoming calls binding on each
 * corpus with frozen caps (`INCOMING_CALL_CAPS`). An engine whose service
 * has no outgoing calls recorded `null`, and is not judged.
 */
function judgeCallHierarchy(corpus, sessions, build, add) {
	if (
		sessions.length > 0 &&
		sessions.every(({ callHierarchy }) => callHierarchy === null)
	) {
		return;
	}
	const runs = sessions
		.map(({ callHierarchy }) => callHierarchy)
		.filter(Boolean);
	const isBinding = corpus === CALL_HIERARCHY_BUDGETS.corpus;
	for (const [kind, limits] of Object.entries(
		CALL_HIERARCHY_BUDGETS.milliseconds,
	)) {
		const limit = limits[build];
		for (const [measure, section] of [
			["warm", "warm"],
			["asked the first time", "firstAsked"],
		]) {
			const samples = runs.flatMap((run) => run[section][kind]);
			const isSectionBinding = isBinding && section === "warm";
			const title = `Call hierarchy p95: ${kind}`;
			if (samples.length === 0 || (isSectionBinding && limit === undefined)) {
				add(title, measure, { isBinding: isSectionBinding, isMissing: true });
				continue;
			}
			const value = p95(samples);
			add(title, measure, {
				isBinding: isSectionBinding,
				value,
				limit,
				samples: samples.length,
				isPassing: limit === undefined || value <= limit,
			});
		}
	}
	const caps = INCOMING_CALL_CAPS[corpus];
	const column = build === "wasm" ? 1 : 0;
	for (const [measure, samplesOf, value, cap] of [
		[
			"sampled methods, warm, p95",
			(run) => run.warm.incoming ?? [],
			p95,
			caps?.sampled[column],
		],
		[
			"sampled methods, asked the first time, p95",
			(run) => run.firstAsked.incoming ?? [],
			p95,
			caps?.sampled[column],
		],
		[
			"heaviest names, p95",
			(run) => run.heaviest?.incoming ?? [],
			p95,
			caps?.heaviest[column],
		],
	]) {
		const samples = runs.flatMap(samplesOf);
		const title = "Call hierarchy: incoming";
		if (samples.length === 0) {
			add(title, measure, { isBinding: caps !== undefined, isMissing: true });
			continue;
		}
		const found = value(samples);
		add(title, measure, {
			isBinding: caps !== undefined,
			value: found,
			limit: cap,
			samples: samples.length,
			isPassing: cap === undefined || found <= cap,
		});
	}
	const heavyIncoming = runs.flatMap((run) => run.heaviest?.incoming ?? []);
	const heavyReferences = runs.flatMap((run) => run.heaviest?.references ?? []);
	if (heavyIncoming.length > 0 && heavyReferences.length > 0) {
		const ratio = p95(heavyIncoming) / p95(heavyReferences);
		add(
			"Call hierarchy: incoming",
			"heaviest names, p95 against references p95 of the same declarations",
			{
				isBinding: caps !== undefined,
				value: ratio,
				limit: INCOMING_REFERENCES_RATIO,
				samples: heavyIncoming.length,
				isPassing: ratio <= INCOMING_REFERENCES_RATIO,
			},
		);
	}
	const growth = runs.map(
		({ engineBytesBefore, engineBytesAfter }) =>
			engineBytesAfter - engineBytesBefore,
	);
	add("Engine memory", "memory() after call hierarchy requests, bytes added", {
		isBinding,
		...(growth.length === 0
			? { isMissing: true }
			: {
					value: Math.max(...growth),
					limit: 0,
					isPassing: Math.max(...growth) <= 0,
				}),
	});
}

/** What each engine measured, a row per measure. */
function printTables(report) {
	for (const [corpus, results] of Object.entries(report.corpora)) {
		const labels = Object.keys(
			results.sessions ?? results.heavy ?? results.soak,
		);
		console.log(
			`\n### ${corpus} (load ${results.load.map((load) => load.toFixed(1)).join(" → ")})\n`,
		);
		const print = (title, read) =>
			console.log(
				`| ${title} | ${labels
					.map((label) => {
						const values = read(label)?.filter((value) => value !== undefined);
						return values?.length > 0
							? `${show(median(values))} / ${show(p95(values))} / ${show(Math.max(...values))}`
							: "—";
					})
					.join(" | ")} |`,
			);
		console.log(`| p50 / p95 / highest | ${labels.join(" | ")} |`);
		console.log(`|---|${"---:|".repeat(labels.length)}`);
		if (results.sessions) {
			const all = (label) => [
				...results.sessions[label],
				...results.starts[label],
			];
			for (const measure of ["engineLoadMs", "initializeMs", "startPeakMiB"]) {
				print(measure, (label) => all(label).map((run) => run[measure]));
			}
			for (const kind of EDITS) {
				print(`${kind} edit`, (label) =>
					all(label).flatMap(({ edits }) => edits[kind] ?? []),
				);
			}
			for (const section of ["warm", "warmInLargest"]) {
				for (const kind of Object.keys(QUESTIONS)) {
					print(`${section} ${kind}`, (label) =>
						results.sessions[label].flatMap((run) => run[section][kind] ?? []),
					);
				}
			}
			for (const [title, section] of [
				["outline first asked", "firstAsked"],
				["outline warm", "warm"],
				["outline in largest", "largest"],
				["outline after edit", "afterEdit"],
			]) {
				print(title, (label) =>
					results.sessions[label].flatMap(
						(run) => run.documentSymbol?.[section] ?? [],
					),
				);
			}
			for (const [title, section] of [
				["workspace symbols first asked", "firstAsked"],
				["workspace symbols warm", "warm"],
			]) {
				print(title, (label) =>
					results.sessions[label].flatMap(
						(run) => run.workspaceSymbol?.[section] ?? [],
					),
				);
			}
			for (const kind of Object.keys(TYPE_HIERARCHY_BUDGETS.milliseconds)) {
				for (const section of ["firstAsked", "warm"]) {
					print(`type hierarchy ${kind} ${section}`, (label) =>
						results.sessions[label].flatMap(
							(run) => run.typeHierarchy?.[section][kind] ?? [],
						),
					);
				}
			}
			for (const kind of [
				...Object.keys(CALL_HIERARCHY_BUDGETS.milliseconds),
				"incoming",
			]) {
				for (const section of ["firstAsked", "warm"]) {
					print(`call hierarchy ${kind} ${section}`, (label) =>
						results.sessions[label].flatMap(
							(run) => run.callHierarchy?.[section][kind] ?? [],
						),
					);
				}
			}
			for (const kind of ["incoming", "references"]) {
				print(`call hierarchy heaviest ${kind}`, (label) =>
					results.sessions[label].flatMap(
						(run) => run.callHierarchy?.heaviest?.[kind] ?? [],
					),
				);
			}
			for (const measure of ["peakMiB", "rssMiB", "heapMiB", "engineMiB"]) {
				print(measure, (label) =>
					results.sessions[label].map((run) => run[measure]),
				);
			}
			printAnswers(results, labels);
		}
		if (results.heavy) {
			printHeavy(results, labels, print);
		}
		if (results.soak) {
			for (const label of labels) {
				for (const { phase, metric, runs } of judgeSoaks(results.soak[label])) {
					console.log(
						`| ${label} ${phase} ${metric} | ${runs
							.map(
								(run) =>
									`${show(run.first)} → ${show(run.last)}, ${(run.perCycle * 1024).toFixed(1)} KiB a cycle${run.isClimbing ? ", CLIMBS" : ""}`,
							)
							.join("; ")} |`,
					);
				}
			}
		}
	}
}

/** How many questions had an answer, and how many differ from the first engine's. */
function printAnswers({ sessions }, labels) {
	const [reference] = labels;
	for (const section of ["answers", "answersInLargest"]) {
		for (const kind of Object.keys(QUESTIONS)) {
			const cells = labels.map((label) => {
				const { asked, answered, digests } = sessions[label][0][section];
				if (!asked[kind]) {
					return "—";
				}
				const other = sessions[reference][0][section].digests[kind];
				const different = digests[kind].filter(
					(answer, index) => answer !== other?.[index],
				).length;
				return `${answered[kind]} of ${asked[kind]}, ${different} differ`;
			});
			console.log(`| ${section}: ${kind} | ${cells.join(" | ")} |`);
		}
	}
	console.log(
		`| edits answered | ${labels.map((label) => Object.values(sessions[label][0].editsAnswered).join(", ")).join(" | ")} |`,
	);
	const outlineOf = (label) => sessions[label][0].documentSymbol;
	console.log(
		`| outlines: symbols, largest file's; differ | ${labels
			.map((label) => {
				const outline = outlineOf(label);
				if (!outline) {
					return "—";
				}
				const other = labels.map(outlineOf).find(Boolean)?.digests;
				const different = outline.digests.filter(
					(answer, index) => answer !== other?.[index],
				).length;
				return `${sum(outline.symbols)}, ${outline.largestSymbols}; ${different} differ`;
			})
			.join(" | ")} |`,
	);
	const symbolsOf = (label) => sessions[label][0].workspaceSymbol;
	console.log(
		`| workspace symbols: listed, most in one; differ | ${labels
			.map((label) => {
				const symbols = symbolsOf(label);
				if (!symbols) {
					return "—";
				}
				const other = labels.map(symbolsOf).find(Boolean)?.digests;
				const different = symbols.digests.filter(
					(answer, index) => answer !== other?.[index],
				).length;
				return `${sum(symbols.counts)}, ${Math.max(0, ...symbols.counts)}; ${different} differ`;
			})
			.join(" | ")} |`,
	);
	const callsOf = (label) => sessions[label][0].callHierarchy;
	console.log(
		`| call hierarchy: callers, callees; differ | ${labels
			.map((label) => {
				const calls = callsOf(label);
				if (!calls) {
					return "—";
				}
				const other = labels.map(callsOf).find(Boolean)?.digests;
				const different = calls.digests.filter(
					(answer, index) => answer !== other?.[index],
				).length;
				return `${calls.prepared}, ${calls.callees}; ${different} differ`;
			})
			.join(" | ")} |`,
	);
	const hierarchyOf = (label) => sessions[label][0].typeHierarchy;
	console.log(
		`| type hierarchy: prepared, edges, implementations, member implementations (places with more than one); differ | ${labels
			.map((label) => {
				const hierarchy = hierarchyOf(label);
				if (!hierarchy) {
					return "—";
				}
				const other = labels.map(hierarchyOf).find(Boolean)?.digests;
				const different = hierarchy.digests.filter(
					(answer, index) => answer !== other?.[index],
				).length;
				return `${hierarchy.prepared}, ${hierarchy.edges}, ${hierarchy.implementations}, ${hierarchy.memberImplementations} (${hierarchy.memberFamilies}); ${different} differ`;
			})
			.join(" | ")} |`,
	);
}

/** The query-heavy workloads, and the slowest place by its median over runs. */
function printHeavy({ heavy, plan }, labels, print) {
	const slowest = (label, read) => {
		const runs = heavy[label].map(read);
		const medians = runs[0].map((_, index) =>
			median(runs.map((run) => run[index])),
		);
		const index = medians.indexOf(Math.max(...medians));
		return [medians[index], index];
	};
	const workloads = [
		["references to common names", ({ common }) => common.samples],
		["burst of hovers", ({ burst }) => burst.hover],
		["burst of definitions", ({ burst }) => burst.definition],
		["completion per keystroke", ({ typed }) => typed.completion],
		["references while typing", ({ typed }) => typed.references],
		["references to Id while typing", ({ typed }) => typed.referencesToId],
		[`hovers in ${plan.queried}`, ({ queriedHovers }) => queriedHovers],
	];
	for (const [title, read] of workloads) {
		print(title, (label) => heavy[label].flatMap(read));
		console.log(
			`| — total; slowest question | ${labels
				.map((label) => {
					const [elapsed, index] = slowest(label, read);
					return `${show(median(heavy[label].map((run) => sum(read(run)))))}; ${show(elapsed)} (#${index})`;
				})
				.join(" | ")} |`,
		);
	}
	for (const [index, { name, file, count }] of (plan.named ?? []).entries()) {
		console.log(
			`| references to ${name} in ${file}${count ? `, ${count} times` : ""} | ${labels
				.map((label) => {
					const runs = heavy[label].map(({ named }) => named[index]);
					return `${show(median(runs.map(([elapsed]) => elapsed)))}, ${runs[0][1]} found`;
				})
				.join(" | ")} |`,
		);
	}
	for (const [index, { name, count }] of plan.common.entries()) {
		console.log(
			`| ${name}, written ${count} times | ${labels
				.map(
					(label) =>
						`${show(median(heavy[label].map(({ common }) => common.samples[index])))}, ${heavy[label][0].common.found[index]} found`,
				)
				.join(" | ")} |`,
		);
	}
}

// ---------------------------------------------------------------------------
// The command line

const { values: options, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		runs: { type: "string", default: "10" },
		starts: { type: "string", default: "30" },
		cycles: { type: "string", default: "60" },
		"node-flags": { type: "string", default: "" },
		mode: { type: "string", default: "session" },
		corpora: { type: "string", default: path.join(repositoryRoot, ".corpora") },
		reference: { type: "string" },
		checkout: { type: "string" },
		engine: { type: "string", multiple: true, default: [] },
		out: {
			type: "string",
			default: path.join(
				repositoryRoot,
				"artifacts/language-server-benchmark.json",
			),
		},
		accept: { type: "boolean", default: false },
		check: { type: "boolean", default: false },
		baseline: { type: "string", default: BASELINE },
		sample: { type: "boolean", default: false },
	},
});

if (options.sample) {
	const job = JSON.parse(positionals[0]);
	const plan = job.planFile && JSON.parse(readFileSync(job.planFile, "utf8"));
	const measures = {
		plan: () => makePlan(job),
		session: () => measureSession(job, plan, true),
		start: () => measureSession(job, plan, false),
		soak: () => measureSoak(job, plan),
		heavy: () => measureHeavy(job, plan),
	};
	console.log(JSON.stringify(await measures[job.kind]()));
} else if (options.check) {
	const report = mergeReports(
		positionals.map((file) => JSON.parse(readFileSync(file, "utf8"))),
	);
	if (!printJudgement(report, options.baseline)) {
		process.exitCode = 1;
	}
} else {
	if (!["session", "soak", "heavy"].includes(options.mode)) {
		throw new Error(`unknown mode ${options.mode}`);
	}
	const named = options.engine.map((engine) => {
		const [, label, build, checkout] =
			/^([^=]+)=(typescript|native|wasm)@(.+)$/.exec(engine) ?? [];
		if (!checkout) {
			throw new Error(`--engine takes label=build@checkout, not ${engine}`);
		}
		return { label, build, checkout: path.resolve(checkout) };
	});
	const checkout =
		options.checkout ?? (named.length === 0 ? repositoryRoot : undefined);
	const engines = [
		...(options.reference
			? [
					{
						label: BASELINE,
						build: "typescript",
						checkout: path.resolve(options.reference),
					},
				]
			: []),
		...named,
		...(checkout
			? ["native", "wasm"].map((build) => ({
					label: build,
					build,
					checkout: path.resolve(checkout),
				}))
			: []),
	];
	const report = runAll({
		engines,
		mode: options.mode,
		runs: Number(options.runs),
		starts: Number(options.starts),
		cycles: Number(options.cycles),
		nodeFlags: options["node-flags"].split(" ").filter(Boolean),
		corporaFolder: options.corpora,
		corpora: positionals.length > 0 ? positionals : CORPORA,
	});
	mkdirSync(path.dirname(options.out), { recursive: true });
	writeFileSync(options.out, `${JSON.stringify(report)}\n`);
	printTables(report);
	console.log(`\nWrote ${path.relative(process.cwd(), options.out)}`);
	if (options.accept && !printJudgement(report, options.baseline)) {
		process.exitCode = 1;
	}
}
