// What the engine primitives that Batch 005's navigation features would build
// on cost and answer today, per corpus and engine build. Each result is
// labelled as the existing primitive it measures, or as "no capability
// today"; nothing here is a baseline of a feature. Of the features' own
// engine questions, `workspaceSymbols`, the type hierarchy questions and
// outgoing calls are measured, where the checkout has them.
//
//   node scripts/navigation-measure.mjs measure <checkout> <out.json> [corpora folder]
//       [--corpus <name>...] [--root <folder> --label <label> [--private]]
//       [--synthetic tiny,small,medium,large] [--build native|wasm|both]
//   node scripts/navigation-measure.mjs summary <out.json>...
//
// <checkout> is a worktree of this repository with packages/core and
// packages/native built (`build:rust`, then `build`). The build is
// TATZEROKO_BUILD (native or wasm), as in core-baseline.mjs; `--build both`
// runs each corpus on native, then on WebAssembly. Each corpus runs in a
// fresh child process, so that its RSS is its own.
//
// Corpora: by default the test fixture of the VS Code extension and the
// pinned public projects of core-baseline.mjs, which must already be cloned
// in the corpora folder (default .corpora; `core-baseline.mjs record` clones
// them). `--corpus` picks some of them by name. `--root` measures one other
// folder under `--label`. `--synthetic` generates workspaces with
// synthetic-workspace.mjs into a temporary folder, measures them and removes
// them. Nothing is written into any corpus.
//
// `--private` writes and prints only aggregate numbers under the label:
// never a path, file name, project folder or identifier, and no message of a
// child process, which might hold one.
//
// Per corpus and build it records, against the feature each would serve:
//   - document symbols: `extractFacts` per Apex file (time, time per KiB,
//     types, members, nesting), truncated copies, and a method typed
//     character by character into the largest file (members flagged
//     `incomplete`): each keystroke applied to the document store and
//     indexed with `updateFileFromDocument`, as the server does while
//     typing, and for comparison the full text given to `updateFile`;
//     `updateFile` after an edit;
//   - workspace symbols: declarations per project and package directory,
//     duplicate type names, namespaces, nested project roots, engine
//     `memory()` and RSS after indexing; and, where the engine has the
//     question, `workspaceSymbols` itself at the server's limit of 256 for
//     typical queries: empty, one letter, 3-letter prefixes of type names,
//     whole member names, the capitals of camel-case type names, and a
//     query nothing matches, with `memory()` before and after;
//   - type hierarchy: supertype edges from facts, each resolved with
//     `typesNamed`, depth and subtype fan-out over every resolved edge;
//   - implementations: `relations` on a sample of overridable methods;
//   - incoming calls: the references search on a sample of methods, and on
//     the declaration with the most uses among those of each most mentioned
//     name; it is also the granularity of cancellation today (the token is
//     checked only after the whole search). File texts are served from
//     memory, and the server's routing and conversion to locations are not
//     included: the times are a lower bound of a request;
//   - type hierarchy questions, where the engine has them: prepare
//     (`itemsAt` at a type's name), `itemOf`, `supertypes`, `subtypes` and
//     `implementationsAt` a type's name, each asked 1,000 times over
//     types spread over the corpus, and `implementationsAt` the name of a
//     method or property not written static or private, asked 1,000
//     times over such members spread over the corpus, with exact
//     `memory()` before and after;
//   - outgoing calls, where the engine has them: `callsFrom` on methods and
//     constructors spread over the corpus, asked 1,000 times in turn, and
//     once on each method and constructor of the largest Apex file, with
//     the classes of what they call and exact `memory()` before and after.
// Times are milliseconds through the host (binding and decoding included),
// each section after a garbage collection. Each question is asked twice:
// `first` is the first ask in this process, after indexing and other
// questions (not cold), and `warm` the second; for the heavy references,
// whose choice asked each candidate once, `first` is already a second ask. Below `MIN_SAMPLES_FOR_P95`
// samples a distribution gives p50 and max only.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateWorkspace } from "./synthetic-workspace.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const repositoryRoot = path.resolve(path.dirname(scriptPath), "..");

/** Threads of the native build, as the language server uses at most. */
const ENGINE_THREADS = 4;

/** Sample sizes, chosen with `spread` so that every run asks the same. */
const TRUNCATED_FILES = 20;
const EDITED_FILES = 30;
const SUPERTYPE_QUERIES = 4000;
const RELATION_QUERIES = 120;
const REFERENCE_QUERIES = 120;
/** Names the most files mention whose heaviest method is asked besides the sample. */
const HEAVY_REFERENCE_QUERIES = 5;
/**
 * Declarations of each such name probed for the most uses: those whose type
 * name the most files mention, a cheap lookup, ties in path order.
 */
const HEAVY_DECLARATIONS_PER_NAME = 8;
/** Names sampled per kind of workspace symbol query. */
const WORKSPACE_SYMBOL_QUERIES = 40;
/** Asks per kind of workspace symbol query, at least: queries repeat to reach it. */
const WORKSPACE_SYMBOL_SAMPLES = 40;
/** As many workspace symbols as the server asks for. */
const WORKSPACE_SYMBOL_LIMIT = 256;
/**
 * Asks per kind of type hierarchy question, over as many types spread over
 * the corpus: enough that `memory()` before and after shows any growth.
 */
const HIERARCHY_QUESTIONS = 1000;
/**
 * Asks of `callsFrom`, over as many methods and constructors spread over the
 * corpus: enough that `memory()` before and after shows any growth.
 */
const OUTGOING_CALL_QUESTIONS = 1000;
/** Fewer samples than this give no p95. */
const MIN_SAMPLES_FOR_P95 = 20;
/** Typed into the largest Apex file, one character at a time. */
const TYPED_METHOD =
	"\n\tpublic static List<String> measuredTyping(Integer first, Map<Id, Account> second) {\n\t\treturn null;\n\t}\n";

/** Supertypes the platform declares, to tell them apart among unresolved. */
const PLATFORM_SUPERTYPES = new Set(
	[
		"Database.Batchable",
		"Database.Stateful",
		"Database.AllowsCallouts",
		"Database.RaisesPlatformEvents",
		"Schedulable",
		"Queueable",
		"Finalizer",
		"Comparable",
		"Iterable",
		"Iterator",
		"Callable",
		"Exception",
		"Process.Plugin",
		"Auth.RegistrationHandler",
		"Messaging.InboundEmailHandler",
		"HttpCalloutMock",
		"StubProvider",
		"System.StubProvider",
		"System.Schedulable",
		"System.Queueable",
		"System.Comparable",
		"System.Callable",
		"WebServiceMock",
		"QuickAction.QuickActionDefaultsHandler",
		"Metadata.DeployCallback",
		"TxnSecurity.EventCondition",
		"Canvas.CanvasLifecycleHandler",
	].map((name) => name.toLowerCase()),
);

const FIXTURE = {
	name: "vscode-fixture",
	folder: path.join(
		repositoryRoot,
		"packages/tatzeroko-vscode/test-fixtures/apex-workspace",
	),
};

/** The pinned public projects of core-baseline.mjs. */
const PUBLIC_CORPORA = [
	["NPSP", "f5072b44781e7f31cb396c6919cfa7d0ead0ec6a"],
	["NebulaLogger", "b792ac8d8b4eb31b14a164a24951c3cb4125a616"],
	["apex-recipes", "2b45b379edd38169e599a496a902e516a61d26c9"],
	["fflib-apex-common", "69ad914b24e1bcbcf5e3f2cb0795c9541895a3a9"],
	["lwc-recipes", "50d63899b65a35f3eee688ba8c7a590fad2f1344"],
];

// ---------------------------------------------------------------------------
// The parent: which corpora, one child process each, the output file.

async function measure(checkout, outFile, options) {
	const builds =
		options.build === "both"
			? ["native", "wasm"]
			: [options.build ?? process.env.TATZEROKO_BUILD ?? "native"];
	const targets = [];
	if (options.root) {
		targets.push({
			label: options.label ?? "root",
			folder: path.resolve(options.root),
			kind: options.isPrivate ? "private" : "other",
		});
	}
	const isDefault =
		!options.root && options.corpora.length === 0 && !options.synthetic;
	if (isDefault || options.corpora.length > 0) {
		for (const corpus of publicCorpora(options.corporaFolder)) {
			if (isDefault || options.corpora.includes(corpus.label)) {
				targets.push(corpus);
			}
		}
	}

	const results = [];
	const temporary = options.synthetic
		? mkdtempSync(path.join(tmpdir(), "tatzeroko-synthetic-"))
		: undefined;
	try {
		for (const size of options.synthetic ?? []) {
			const folder = path.join(temporary, size);
			const written = generateWorkspace(folder, size);
			targets.push({
				label: `synthetic-${size}`,
				folder,
				kind: "synthetic",
				generated: { size, classes: written.classes },
			});
		}
		for (const target of targets) {
			for (const build of builds) {
				const started = performance.now();
				const result = runChild(checkout, target, build);
				results.push(result);
				console.error(
					`${target.label} ${build}: ${result.error ? "failed" : "done"}, ${Math.round(performance.now() - started)} ms`,
				);
			}
		}
	} finally {
		if (temporary) {
			rmSync(temporary, { recursive: true, force: true });
		}
	}

	const output = { run: runDescription(checkout), results };
	writeFileSync(outFile, `${JSON.stringify(output, null, 2)}\n`);
	console.log(summarize([output]));
}

/** Measures one corpus on one build in a fresh process. */
function runChild(checkout, target, build) {
	const resultFolder = mkdtempSync(path.join(tmpdir(), "tatzeroko-measure-"));
	const resultFile = path.join(resultFolder, "result.json");
	const isPrivate = target.kind === "private";
	try {
		const child = spawnSync(
			process.execPath,
			[
				"--expose-gc",
				scriptPath,
				"corpus",
				checkout,
				target.folder,
				resultFile,
				...(isPrivate ? ["--private"] : []),
			],
			{
				env: { ...process.env, TATZEROKO_BUILD: build },
				encoding: "utf8",
				// A private child's messages may name files: they are not shown.
				stdio: ["ignore", "ignore", isPrivate ? "pipe" : "inherit"],
				maxBuffer: 64 * 1024 * 1024,
			},
		);
		const base = {
			corpus: target.label,
			kind: target.kind,
			build,
			...(target.generated ? { generated: target.generated } : {}),
			...(target.commit ? { commit: target.commit } : {}),
		};
		if (child.status !== 0 || !existsSync(resultFile)) {
			return { ...base, error: `child exited with ${child.status}` };
		}
		return { ...base, ...JSON.parse(readFileSync(resultFile, "utf8")) };
	} finally {
		rmSync(resultFolder, { recursive: true, force: true });
	}
}

/** The public corpora, each checked to be at its pinned commit and clean. */
function publicCorpora(corporaFolder) {
	const folder = path.resolve(corporaFolder);
	const corpora = [
		{ label: FIXTURE.name, folder: FIXTURE.folder, kind: "public" },
	];
	for (const [name, commit] of PUBLIC_CORPORA) {
		const root = path.join(folder, name);
		const git = (...gitArgs) =>
			execFileSync("git", ["-C", root, ...gitArgs], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			}).trim();
		if (!existsSync(path.join(root, ".git"))) {
			throw new Error(
				`${name}: no clone in ${folder}; core-baseline.mjs record clones it`,
			);
		}
		if (git("rev-parse", "HEAD") !== commit) {
			throw new Error(`${name}: not at ${commit}`);
		}
		if (git("status", "--porcelain", "--untracked-files=all") !== "") {
			throw new Error(`${name}: ${root} has local changes`);
		}
		corpora.push({ label: name, folder: root, kind: "public", commit });
	}
	return corpora;
}

/** What results depend on besides the corpora. */
function runDescription(checkout) {
	const coreHash = createHash("sha256");
	const collect = (folder) => {
		for (const entry of readdirSync(folder, { withFileTypes: true }).sort(
			(a, b) => (a.name < b.name ? -1 : 1),
		)) {
			const entryPath = path.join(folder, entry.name);
			if (entry.isDirectory()) {
				collect(entryPath);
			} else if (entry.name.endsWith(".js") || entry.name.endsWith(".node")) {
				coreHash.update(entry.name);
				coreHash.update(readFileSync(entryPath));
			}
		}
	};
	collect(path.resolve(checkout, "packages/core/dist"));
	collect(path.resolve(checkout, "packages/native/dist"));
	collect(path.resolve(checkout, "packages/native/artifacts"));
	return {
		date: new Date().toISOString(),
		node: process.version,
		platform: `${process.platform}-${process.arch}`,
		builds: coreHash.digest("hex").slice(0, 24),
		engineThreads: ENGINE_THREADS,
		samples: {
			TRUNCATED_FILES,
			EDITED_FILES,
			SUPERTYPE_QUERIES,
			RELATION_QUERIES,
			REFERENCE_QUERIES,
			WORKSPACE_SYMBOL_QUERIES,
			WORKSPACE_SYMBOL_SAMPLES,
			WORKSPACE_SYMBOL_LIMIT,
			HEAVY_REFERENCE_QUERIES,
			HEAVY_DECLARATIONS_PER_NAME,
			MIN_SAMPLES_FOR_P95,
		},
	};
}

// ---------------------------------------------------------------------------
// The child: one corpus on one build.

/** Core of a checkout and its Rust engine, as core-baseline.mjs opens them. */
function openCore(checkout) {
	const require = createRequire(import.meta.url);
	const folder = path.resolve(checkout);
	const core = require(path.join(folder, "packages/core/dist/index.js"));
	const engine = process.env.TATZEROKO_BUILD === "wasm" ? "wasm" : "native";
	const backend = require(
		path.join(folder, "packages/native/dist/index.js"),
	).loadBackend(engine);
	const runtime = backend.createRuntime(ENGINE_THREADS);
	return {
		core,
		engine,
		backend,
		createWorkspace: () =>
			new core.HostWorkspace((schema) =>
				runtime.createSemanticWorkspace(schema),
			),
	};
}

async function measureCorpus(checkout, root, isPrivate) {
	const opened = openCore(checkout);
	const { core, backend } = opened;
	const timed = (action) => {
		const started = performance.now();
		const value = action();
		return [performance.now() - started, value];
	};

	// Loading, as the server does: one scan, then every file given at once.
	let started = performance.now();
	const scan = await core.scanWorkspace([root]);
	const scanMs = performance.now() - started;
	const files = [
		...scan.apexFiles,
		...scan.lwcFiles,
		...scan.sobjectFiles,
		...scan.linkFiles,
	].sort();
	started = performance.now();
	const texts = new Map(
		files.map((file) => [
			file,
			core.isNamedByPath(file) ? "" : readFileSync(file, "utf8"),
		]),
	);
	const readMs = performance.now() - started;
	const workspace = opened.createWorkspace();
	workspace.setModel(scan.model);
	settle();
	const cpuBefore = process.cpuUsage();
	const [indexMs] = timed(() => workspace.updateAll([...texts]));
	const indexCpu = process.cpuUsage(cpuBefore);
	const apex = workspace.apex;
	const memoryAfterIndex = await memorySample(apex);

	const apexFiles = [...scan.apexFiles].sort();
	const apexBytes = apexFiles.reduce(
		(total, file) => total + Buffer.byteLength(texts.get(file)),
		0,
	);
	const facts = new Map();
	const documentSymbols = measureFacts(backend, apexFiles, texts, facts);
	documentSymbols.typing = measureTyping(
		backend,
		apex,
		apexFiles,
		texts,
		facts,
	);
	documentSymbols.edits = measureEdits(apex, apexFiles, texts);
	if (!isPrivate && documentSymbols.typing.file) {
		documentSymbols.typing.file = path.relative(
			root,
			documentSymbols.typing.file,
		);
	} else {
		delete documentSymbols.typing.file;
	}

	const declarations = declarationsOf(apexFiles, facts);
	const workspaceSymbols = measureDeclarations(
		scan.model,
		root,
		declarations,
		isPrivate,
	);
	workspaceSymbols.queries = await measureWorkspaceSymbols(
		apex,
		declarations,
		memoryAfterIndex,
	);
	// References first, so that their first asks come before the other
	// questions about the same declarations.
	const incomingCalls = await measureReferences(
		workspace,
		apex,
		declarations,
		texts,
	);
	const typeHierarchy = measureSupertypes(apex, declarations);
	const typeHierarchyQuestions = await measureHierarchyQuestions(
		apex,
		declarations,
		texts,
	);
	const implementations = await measureRelations(apex, declarations);
	const outgoingCalls = await measureOutgoingCalls(apex, declarations, texts);
	workspaceSymbols.memory = {
		afterIndex: memoryAfterIndex,
		afterQuestions: await memorySample(apex),
		peakRssMiB: mib(process.resourceUsage().maxRSS * 1024),
		...(workspaceSymbols.queries
			? {}
			: { capability: "no capability today: no query latency to measure" }),
	};

	return {
		engine: opened.engine,
		load: {
			apexFiles: apexFiles.length,
			apexKiB: round(apexBytes / 1024, 1),
			otherFiles: files.length - apexFiles.length,
			projects: scan.model.projects.length,
			scanMs: round(scanMs),
			readMs: round(readMs),
			indexMs: round(indexMs),
			// Native indexes on ENGINE_THREADS threads: CPU time beside wall time.
			indexCpuMs: round((indexCpu.user + indexCpu.system) / 1000),
			readMsNote:
				"the first build run on a corpus reads cold files; index and questions read from memory",
		},
		documentSymbols,
		workspaceSymbols,
		typeHierarchy,
		implementations,
		incomingCalls,
		cancellation: {
			label: "existing behaviour",
			granularity:
				"the whole search: the references handler checks its token only after the search returns, and engine calls are synchronous",
			uncancellableMsLabel:
				"lower bound: the search alone, texts from memory, without file I/O, routing or conversion to locations",
			uncancellableMs: incomingCalls.firstMs,
			uncancellableHeavyMs: incomingCalls.heavy.firstMs,
		},
		outgoingCalls,
		typeHierarchyQuestions,
	};
}

/** Engine `memory()` and the process's meters, after collections. */
async function memorySample(apex) {
	for (let pass = 0; pass < 3; pass++) {
		await new Promise((resolve) => setImmediate(resolve));
		globalThis.gc?.();
	}
	const usage = process.memoryUsage();
	const engine = apex.memory();
	return {
		engineMiB: mib(
			Object.values(engine).reduce((sum, bytes) => sum + bytes, 0),
		),
		// Exact, for growths smaller than the MiB figures show.
		engineBytes: engine,
		engine: Object.fromEntries(
			Object.entries(engine).map(([kind, bytes]) => [kind, mib(bytes)]),
		),
		rssMiB: mib(usage.rss),
		heapUsedMiB: mib(usage.heapUsed),
		externalMiB: mib(usage.external),
		arrayBuffersMiB: mib(usage.arrayBuffers),
	};
}

/** Facts of every Apex file: a warm-up pass, then a timed one. */
function measureFacts(backend, apexFiles, texts, facts) {
	for (const file of apexFiles) {
		backend.extractFacts(texts.get(file));
	}
	const times = [];
	const perKiB = [];
	const typeCounts = [];
	const memberCounts = [];
	const depths = [];
	let members = 0;
	let membersWithEnd = 0;
	let types = 0;
	let incomplete = 0;
	settle();
	for (const file of apexFiles) {
		const text = texts.get(file);
		const started = performance.now();
		const fileFacts = backend.extractFacts(text);
		const elapsed = performance.now() - started;
		facts.set(file, fileFacts);
		times.push(elapsed);
		perKiB.push(elapsed / Math.max(Buffer.byteLength(text) / 1024, 1 / 1024));
		const fileMembers = fileFacts.types.flatMap((type) => type.members);
		typeCounts.push(fileFacts.types.length);
		memberCounts.push(fileMembers.length);
		depths.push(nestingDepth(fileFacts.types));
		types += fileFacts.types.length;
		members += fileMembers.length;
		membersWithEnd += fileMembers.filter((member) => "end" in member).length;
		incomplete += fileMembers.filter((member) => member.incomplete).length;
	}

	return {
		label: "existing primitive: extractFacts",
		capability: "no capability today",
		extractMs: stats(times),
		extractMsPerKiB: stats(perKiB),
		typesPerFile: stats(typeCounts),
		membersPerFile: stats(memberCounts),
		nestingDepth: stats(depths),
		types,
		members,
		// A fact of the schema (facts.rs, Member and Type), checked here.
		declarationRanges:
			membersWithEnd === 0
				? "facts give a member only its name's offset, no range; a type has its name's offset and its end"
				: "some members carry an end: the facts schema changed",
		incompleteMembers: incomplete,
		truncated: measureTruncated(backend, apexFiles, texts),
	};
}

/** Depth of type nesting in one file, from name offsets and ends. */
function nestingDepth(types) {
	let deepest = 0;
	for (const type of types) {
		const depth = types.filter(
			(outer) => outer.offset < type.offset && type.end <= outer.end,
		).length;
		deepest = Math.max(deepest, depth + 1);
	}
	return deepest;
}

/** Facts of copies cut at a third and two thirds, as core-baseline's. */
function measureTruncated(backend, apexFiles, texts) {
	const times = [];
	let copies = 0;
	let incomplete = 0;
	let copiesWithIncomplete = 0;
	settle();
	for (const file of spread(apexFiles, TRUNCATED_FILES)) {
		const text = texts.get(file);
		const cuts =
			text.length < 3
				? []
				: [Math.floor(text.length / 3), Math.floor((text.length * 2) / 3)];
		for (const cut of cuts) {
			const truncated = text.slice(0, cut);
			backend.extractFacts(truncated);
			const started = performance.now();
			const truncatedFacts = backend.extractFacts(truncated);
			times.push(performance.now() - started);
			const count = truncatedFacts.types
				.flatMap((type) => type.members)
				.filter((member) => member.incomplete).length;
			copies++;
			incomplete += count;
			copiesWithIncomplete += count > 0 ? 1 : 0;
		}
	}
	return {
		copies,
		extractMs: stats(times),
		incompleteMembers: incomplete,
		copiesWithIncomplete,
	};
}

/**
 * A method declaration typed one character at a time before the closing
 * brace of the largest file's first type.
 *
 * Each keystroke goes the way the server indexes an open Apex document: one
 * change applied to the document store, which re-parses a block when it
 * can, then `updateFileFromDocument`. For comparison, the same text is
 * given whole to `updateFile`. The store keeps each document's facts but
 * gives none to the host, so the facts after each keystroke are measured
 * with `extractFacts` on the full text.
 */
function measureTyping(backend, apex, apexFiles, texts, facts) {
	const largest = [...apexFiles]
		.filter((file) => {
			const [first] = facts.get(file).types;
			return first && texts.get(file)[first.end - 1] === "}";
		})
		.sort((a, b) => texts.get(b).length - texts.get(a).length)[0];
	if (largest === undefined) {
		return { steps: 0 };
	}

	const text = texts.get(largest);
	const insertAt = facts.get(largest).types[0].end - 1;
	const typedAt = (length) =>
		`${text.slice(0, insertAt)}${TYPED_METHOD.slice(0, length)}${text.slice(insertAt)}`;
	const time = (action, into) => {
		const started = performance.now();
		const value = action();
		into.push(performance.now() - started);
		return value;
	};

	// The server's path: the store, then the engine from the stored document.
	const documents = backend.createDocuments();
	const changeTimes = [];
	const fromDocumentTimes = [];
	const keystrokeTimes = [];
	const reparses = { block: 0, full: 0 };
	let declarationChanges = 0;
	settle();
	documents.open(largest, 1, text);
	for (let length = 1; length <= TYPED_METHOD.length; length++) {
		const offset = insertAt + length - 1;
		// The server holds the text already; building it is not timed.
		const typed = typedAt(length);
		const started = performance.now();
		const change = time(
			() =>
				documents.change(largest, length + 1, [
					{ range: [offset, offset], text: TYPED_METHOD[length - 1] },
				]),
			changeTimes,
		);
		time(
			() =>
				apex.updateFileFromDocument(largest, documents, {
					file: largest,
					text: typed,
				}),
			fromDocumentTimes,
		);
		keystrokeTimes.push(performance.now() - started);
		reparses.block += change.blockReparses;
		reparses.full += change.fullReparses;
		declarationChanges += change.declarations ? 1 : 0;
	}
	documents.dispose();
	apex.updateFile(largest, text);

	// For comparison: facts and full-text indexing of the same texts.
	const extractTimes = [];
	const updateTimes = [];
	const updateKinds = {};
	let stepsWithIncomplete = 0;
	let mostIncomplete = 0;
	settle();
	for (let length = 1; length <= TYPED_METHOD.length; length++) {
		const typed = typedAt(length);
		const typedFacts = time(() => backend.extractFacts(typed), extractTimes);
		const incomplete = typedFacts.types
			.flatMap((type) => type.members)
			.filter((member) => member.incomplete).length;
		stepsWithIncomplete += incomplete > 0 ? 1 : 0;
		mostIncomplete = Math.max(mostIncomplete, incomplete);
		const report = time(() => apex.updateFile(largest, typed), updateTimes);
		updateKinds[report.kind] = (updateKinds[report.kind] ?? 0) + 1;
	}
	apex.updateFile(largest, text);
	return {
		file: largest,
		fileKiB: round(Buffer.byteLength(text) / 1024, 1),
		steps: TYPED_METHOD.length,
		serverPath: {
			label:
				"existing primitive: document store change, then updateFileFromDocument, as the server indexes an open Apex document",
			keystrokeMs: stats(keystrokeTimes),
			storeChangeMs: stats(changeTimes),
			updateFileFromDocumentMs: stats(fromDocumentTimes),
			blockReparses: reparses.block,
			fullReparses: reparses.full,
			stepsChangingDeclarations: declarationChanges,
		},
		fullText: {
			label:
				"existing primitive: extractFacts and updateFile on the full text after each keystroke (the store gives the host no facts; not the server's typing path)",
			extractMs: stats(extractTimes),
			updateFileMs: stats(updateTimes),
			updateKinds,
		},
		stepsWithIncomplete,
		mostIncompleteMembers: mostIncomplete,
	};
}

/** `updateFile` after a body edit and a declaration edit, each undone. */
function measureEdits(apex, apexFiles, texts) {
	const body = [];
	const declaration = [];
	const restore = [];
	const time = (file, text, into) => {
		const started = performance.now();
		apex.updateFile(file, text);
		into.push(performance.now() - started);
	};
	settle();
	for (const file of spread(apexFiles, EDITED_FILES)) {
		const text = texts.get(file);
		time(file, `${text}\n// measured edit\n`, body);
		time(file, text, restore);
		time(
			file,
			`${text}\nclass MeasuredAdded { void measuredMethod() {} }\n`,
			declaration,
		);
		time(file, text, restore);
	}
	return {
		label: "existing primitive: updateFile with the full text",
		bodyEditMs: stats(body),
		declarationEditMs: stats(declaration),
		restoreMs: stats(restore),
	};
}

/** Every type and member of the facts, with its file and owner. */
function declarationsOf(apexFiles, facts) {
	const types = [];
	const members = [];
	for (const file of apexFiles) {
		for (const type of facts.get(file).types) {
			types.push({ file, type });
			for (const member of type.members) {
				members.push({ file, type, member });
			}
		}
	}
	return { types, members };
}

function measureDeclarations(model, root, { types, members }, isPrivate) {
	const projectIndex = new Map(
		model.projects.map((project, index) => [project, index]),
	);
	const projectLabel = (project) =>
		project === undefined
			? "outside every project"
			: isPrivate
				? `project ${projectIndex.get(project) + 1}`
				: path.relative(root, project.root) || ".";
	const unitLabel = (project, unit) =>
		unit === undefined
			? `${projectLabel(project)}: outside every package directory`
			: isPrivate
				? `${projectLabel(project)}, package directory ${project.units.indexOf(unit) + 1}`
				: path.relative(root, unit.root);

	const byProject = new Map();
	const byUnit = new Map();
	const count = (map, label, key) => {
		const entry = map.get(label) ?? { types: 0, members: 0 };
		entry[key]++;
		map.set(label, entry);
	};
	for (const { file } of types) {
		const project = model.projectOf(file);
		count(byProject, projectLabel(project), "types");
		count(byUnit, unitLabel(project, model.unitOf(file)), "types");
	}
	for (const { file } of members) {
		const project = model.projectOf(file);
		count(byProject, projectLabel(project), "members");
		count(byUnit, unitLabel(project, model.unitOf(file)), "members");
	}

	// Simple names of top-level types, by project; inner names by outer type.
	const topLevel = new Map();
	const inner = new Map();
	for (const { file, type } of types) {
		if (type.kind === "trigger") {
			continue;
		}
		const name = type.name.toLowerCase();
		if (type.outer === undefined) {
			const entries = topLevel.get(name) ?? [];
			entries.push(projectLabel(model.projectOf(file)));
			topLevel.set(name, entries);
		} else {
			inner.set(name, (inner.get(name) ?? 0) + 1);
		}
	}
	let withinProject = 0;
	let acrossProjects = 0;
	for (const projects of topLevel.values()) {
		const distinct = new Set(projects);
		withinProject += distinct.size < projects.length ? 1 : 0;
		acrossProjects += distinct.size > 1 ? 1 : 0;
	}

	// A project whose root lies inside another project's package directory.
	let nestedRoots = 0;
	for (const project of model.projects) {
		for (const other of model.projects) {
			if (
				other !== project &&
				project.units.some(
					(unit) =>
						other.root === unit.root || other.root.startsWith(`${unit.root}/`),
				)
			) {
				nestedRoots++;
			}
		}
	}
	const namespaces = model.projects
		.map((project) => project.namespace)
		.filter(Boolean);

	return {
		label: "existing primitive: declarations the index holds (from facts)",
		capability: "no capability today",
		types: types.length,
		members: members.length,
		byProject: Object.fromEntries([...byProject].sort(byLabel)),
		byPackageDirectory: Object.fromEntries([...byUnit].sort(byLabel)),
		duplicateTopLevelNames: {
			withinAProject: withinProject,
			acrossProjects,
		},
		repeatedInnerNames: [...inner.values()].filter((times) => times > 1).length,
		projects: model.projects.length,
		packageDirectories: model.projects.reduce(
			(total, project) => total + project.units.length,
			0,
		),
		namespaces: isPrivate ? namespaces.length : namespaces,
		projectRootsInsideAnotherPackageDirectory: nestedRoots,
	};
}

/**
 * `workspaceSymbols` through the binding, by kind of query, each kind asked
 * at least `WORKSPACE_SYMBOL_SAMPLES` times (its queries in turn), after one
 * warm-up ask of every query; and `memory()` before and after. Undefined
 * when the engine has no such question.
 */
async function measureWorkspaceSymbols(apex, { types, members }, memoryBefore) {
	if (!apex.workspaceSymbols) {
		return undefined;
	}
	const typeNames = spread(
		types.map(({ type }) => type.name),
		WORKSPACE_SYMBOL_QUERIES,
	);
	const camelCase = spread(
		types
			.map(({ type }) => type.name.replace(/[^A-Z]/g, ""))
			.filter((capitals) => capitals.length >= 2),
		WORKSPACE_SYMBOL_QUERIES,
	);
	const kinds = {
		empty: [""],
		oneLetter: ["a", "c", "s"],
		typePrefix: typeNames.map((name) => name.slice(0, 3)),
		memberName: spread(
			members.map(({ member }) => member.name),
			WORKSPACE_SYMBOL_QUERIES,
		),
		camelCase,
		noMatch: ["zzqx", "qqqqqqqq"],
	};
	for (const queries of Object.values(kinds)) {
		for (const query of queries) {
			apex.workspaceSymbols(query, WORKSPACE_SYMBOL_LIMIT);
		}
	}
	settle();

	const all = [];
	const byKind = {};
	for (const [kind, queries] of Object.entries(kinds)) {
		if (queries.length === 0) {
			continue;
		}
		const times = [];
		const results = [];
		let incomplete = 0;
		const asks = Math.max(WORKSPACE_SYMBOL_SAMPLES, queries.length);
		for (let ask = 0; ask < asks; ask++) {
			const query = queries[ask % queries.length];
			const started = performance.now();
			const answer = apex.workspaceSymbols(query, WORKSPACE_SYMBOL_LIMIT);
			const elapsed = performance.now() - started;
			times.push(elapsed);
			all.push(elapsed);
			results.push(answer.items.length);
			incomplete += answer.complete ? 0 : 1;
		}
		byKind[kind] = {
			queries: queries.length,
			ms: stats(times),
			results: stats(results),
			capped: share(incomplete, asks),
		};
	}
	const memoryAfter = await memorySample(apex);
	return {
		label: "workspaceSymbols through the binding",
		limit: WORKSPACE_SYMBOL_LIMIT,
		ms: stats(all),
		byKind,
		memory: {
			beforeEngineMiB: memoryBefore.engineMiB,
			afterEngineMiB: memoryAfter.engineMiB,
			engineBytesUnchanged:
				JSON.stringify(memoryBefore.engine) ===
				JSON.stringify(memoryAfter.engine),
		},
	};
}

/**
 * The engine's type hierarchy questions through the binding, where the
 * checkout has them: prepare (`itemsAt` at a type's name), `itemOf`,
 * `supertypes` and `subtypes` of its key, and `implementationsAt` its name. Each kind is asked `HIERARCHY_QUESTIONS` times over types spread over
 * the corpus, after one warm-up ask of each, with `memory()` before and
 * after. Triggers are left out, as a hierarchy is never prepared on one.
 * `memberImplementation` is `implementationsAt` a method's or property's
 * name, over members not written static or private (the others answer
 * empty at once), spread over the corpus.
 */
async function measureHierarchyQuestions(apex, { types, members }, texts) {
	if (!apex.itemsAt) {
		return {
			capability:
				"no capability today: no prepare, supertypes or subtypes question",
		};
	}
	const sample = spread(
		types.filter(({ type }) => type.kind !== "trigger"),
		HIERARCHY_QUESTIONS,
	);
	if (sample.length === 0) {
		return { types: 0 };
	}
	const prepare = ({ file, type }) =>
		apex.itemsAt(file, texts.get(file), type.offset);
	const prepared = sample.map(prepare);
	const keys = prepared.flatMap(({ items }) =>
		items.length === 1 ? [items[0].item.key] : [],
	);
	const memberSample = spread(
		members.filter(
			({ member }) =>
				(member.kind === "method" || member.kind === "property") &&
				!member.modifiers.some((modifier) =>
					["static", "private"].includes(modifier),
				),
		),
		HIERARCHY_QUESTIONS,
	);
	const memberImplementations = memberSample.map(({ file, member }) =>
		apex.implementationsAt(file, texts.get(file), member.offset),
	);
	const kinds = {
		prepare: { questions: sample, ask: prepare },
		itemOf: { questions: keys, ask: (key) => apex.itemOf(key) },
		...(apex.supertypes
			? {
					supertypes: { questions: keys, ask: (key) => apex.supertypes(key) },
					subtypes: { questions: keys, ask: (key) => apex.subtypes(key) },
					implementation: {
						questions: sample,
						ask: ({ file, type }) =>
							apex.implementationsAt(file, texts.get(file), type.offset),
					},
				}
			: {}),
		// A checkout from before member implementations answers none.
		...(memberImplementations.some(Boolean)
			? {
					memberImplementation: {
						questions: memberSample,
						ask: ({ file, member }) =>
							apex.implementationsAt(file, texts.get(file), member.offset),
					},
				}
			: {}),
	};
	for (const { questions, ask } of Object.values(kinds)) {
		for (const question of questions) {
			ask(question);
		}
	}
	settle();
	const memoryBefore = await memorySample(apex);

	const byKind = {};
	for (const [kind, { questions, ask }] of Object.entries(kinds)) {
		if (questions.length === 0) {
			continue;
		}
		const times = [];
		for (let index = 0; index < HIERARCHY_QUESTIONS; index++) {
			const question = questions[index % questions.length];
			const started = performance.now();
			ask(question);
			times.push(performance.now() - started);
		}
		byKind[kind] = { questions: questions.length, ms: stats(times) };
	}
	const memoryAfter = await memorySample(apex);
	return {
		label: "type hierarchy questions through the binding",
		types: sample.length,
		preparedOne: share(keys.length, sample.length),
		members: memberSample.length,
		memberImplementations: memberImplementations.some(Boolean)
			? {
					items: stats(
						memberImplementations.map((answer) => answer?.items.length ?? 0),
					),
					possible: memberImplementations.filter((answer) =>
						answer?.items.some((found) => found.class === "possible"),
					).length,
					notComplete: memberImplementations.filter(
						(answer) => answer && !answer.complete,
					).length,
				}
			: undefined,
		byKind,
		memory: {
			before: memoryBefore.engineBytes,
			after: memoryAfter.engineBytes,
			engineBytesUnchanged:
				JSON.stringify(memoryBefore.engineBytes) ===
				JSON.stringify(memoryAfter.engineBytes),
		},
	};
}

/**
 * The engine's `callsFrom` through the binding, where the checkout has it,
 * on methods and constructors prepared with `itemsAt` at their names: those
 * spread over the corpus asked `OUTGOING_CALL_QUESTIONS` times in turn, and
 * every one of the largest Apex file asked once, each after one warm-up
 * ask, with `memory()` before and after. It counts call sites by class and
 * the possible callees per call that may dispatch.
 */
async function measureOutgoingCalls(apex, { members }, texts) {
	if (!apex.callsFrom) {
		return {
			capability:
				"no capability today: no question lists the calls inside a member's body",
		};
	}
	const callers = members.filter(({ member }) =>
		["method", "constructor"].includes(member.kind),
	);
	const largestFile = callers
		.map(({ file }) => file)
		.reduce(
			(largest, file) =>
				largest === undefined ||
				texts.get(file).length > texts.get(largest).length
					? file
					: largest,
			undefined,
		);
	const prepare = ({ file, member }) => {
		const found = apex
			.itemsAt(file, texts.get(file), member.offset)
			.items.filter(({ item }) => item.file === file);
		return found.length === 1 ? { file, key: found[0].item.key } : undefined;
	};
	const sample = spread(callers, OUTGOING_CALL_QUESTIONS)
		.map(prepare)
		.filter(Boolean);
	const largest = callers
		.filter(({ file }) => file === largestFile)
		.map(prepare)
		.filter(Boolean);
	if (sample.length === 0) {
		return { callers: 0 };
	}
	const ask = ({ file, key }) => apex.callsFrom(key, texts.get(file));

	const sites = { confirmed: 0, possible: 0, incomplete: 0 };
	let ambiguous = 0;
	let unresolved = 0;
	let notComplete = 0;
	let outside = 0;
	const possiblePerDispatch = [];
	for (const caller of [...sample, ...largest]) {
		const answer = ask(caller);
		if (!answer) {
			throw new Error("callsFrom answered nothing for an indexed method");
		}
		const possibleBySite = new Map();
		for (const callee of answer.items) {
			sites[callee.class] += callee.sites.length;
			if (callee.class === "possible") {
				for (const site of callee.sites) {
					possibleBySite.set(site, (possibleBySite.get(site) ?? 0) + 1);
				}
			}
		}
		possiblePerDispatch.push(...possibleBySite.values());
		ambiguous += answer.ambiguous.length;
		unresolved += answer.unresolved.length;
		outside += answer.outside.length;
		notComplete += answer.complete ? 0 : 1;
	}
	settle();
	const memoryBefore = await memorySample(apex);

	const sampleMs = [];
	for (let index = 0; index < OUTGOING_CALL_QUESTIONS; index++) {
		const caller = sample[index % sample.length];
		const started = performance.now();
		ask(caller);
		sampleMs.push(performance.now() - started);
	}
	const largestMs = largest.map((caller) => {
		const started = performance.now();
		ask(caller);
		return performance.now() - started;
	});
	const memoryAfter = await memorySample(apex);
	return {
		label: "outgoing calls through the binding",
		callers: sample.length,
		largestFileCallers: largest.length,
		largestFileKiB: round(Buffer.byteLength(texts.get(largestFile)) / 1024, 1),
		sampleMs: stats(sampleMs),
		largestFileMs: stats(largestMs),
		sites: { ...sites, ambiguous, unresolved },
		outsideNames: outside,
		possiblePerDispatch: stats(possiblePerDispatch),
		notCompleteShare: share(notComplete, sample.length + largest.length),
		memory: {
			before: memoryBefore.engineBytes,
			after: memoryAfter.engineBytes,
			engineBytesUnchanged:
				JSON.stringify(memoryBefore.engineBytes) ===
				JSON.stringify(memoryAfter.engineBytes),
		},
	};
}

/**
 * Asks a question twice, adding the first ask's time to `first` and the
 * second's to `warm`. Returns the second answer.
 */
async function askTwice(ask, first, warm) {
	let started = performance.now();
	await ask();
	first.push(performance.now() - started);
	started = performance.now();
	const answer = await ask();
	warm.push(performance.now() - started);
	return answer;
}

/**
 * Each supertype written in facts, resolved with `typesNamed`. Every edge is
 * resolved for the counts, depth and fan-out; at most `SUPERTYPE_QUERIES`
 * of them are timed.
 */
function measureSupertypes(apex, { types }) {
	const edges = [];
	let triggerObjects = 0;
	for (const { file, type } of types) {
		if (type.kind === "trigger") {
			triggerObjects += type.superTypes.length;
			continue;
		}
		for (const name of type.superTypes) {
			edges.push({ file, type, name });
		}
	}

	const timed = spread(edges, SUPERTYPE_QUERIES);
	const first = [];
	const warm = [];
	settle();
	for (const { file, name } of timed) {
		const started = performance.now();
		apex.typesNamed(name, file);
		first.push(performance.now() - started);
		const again = performance.now();
		apex.typesNamed(name, file);
		warm.push(performance.now() - again);
	}

	let resolved = 0;
	let ambiguous = 0;
	let unresolved = 0;
	let platform = 0;
	const parents = new Map();
	const children = new Map();
	for (const { file, type, name } of edges) {
		const found = apex.typesNamed(name, file);
		if (found.length === 0) {
			unresolved++;
			platform += PLATFORM_SUPERTYPES.has(
				name.split("<")[0].trim().toLowerCase(),
			)
				? 1
				: 0;
			continue;
		}
		if (found.length > 1) {
			ambiguous++;
			continue;
		}
		resolved++;
		const child = `${file}@${type.offset}`;
		const parent = `${found[0].file}@${found[0].offset}`;
		parents.set(child, [...(parents.get(child) ?? []), parent]);
		children.set(parent, new Set([...(children.get(parent) ?? []), child]));
	}

	// Longest chain of resolved supertypes above each type; cycles end.
	const depths = new Map();
	const depthOf = (key, seen = new Set()) => {
		if (depths.has(key)) {
			return depths.get(key);
		}
		if (seen.has(key)) {
			return 0;
		}
		seen.add(key);
		const depth =
			1 +
			Math.max(
				0,
				...(parents.get(key) ?? []).map((parent) => depthOf(parent, seen)),
			);
		seen.delete(key);
		depths.set(key, depth);
		return depth;
	};
	let deepest = 0;
	for (const key of parents.keys()) {
		deepest = Math.max(deepest, depthOf(key) - 1);
	}

	return {
		label:
			"existing primitive: facts superTypes, each resolved with typesNamed",
		capability: "no capability today",
		edges: edges.length,
		timed: timed.length,
		triggerObjects,
		resolved,
		ambiguous,
		unresolved,
		unresolvedPlatformNames: platform,
		typesNamedFirstMs: stats(first),
		typesNamedWarmMs: stats(warm),
		maxDepth: deepest,
		subtypeFanOut: stats([...children.values()].map((set) => set.size)),
		supertypesWithSubtypes: children.size,
		truncatedLists:
			"not exposed: facts give no flag for a supertype list that stops early",
	};
}

/** `relations` on a sample of methods that can be overridden or implemented. */
async function measureRelations(apex, { members }) {
	const candidates = members.filter(
		({ type, member }) =>
			member.kind === "method" &&
			(type.kind === "interface" ||
				member.modifiers.some((modifier) =>
					["virtual", "abstract", "override"].includes(modifier),
				)),
	);
	const asked = spread(candidates, RELATION_QUERIES);
	const first = [];
	const warm = [];
	const related = [];
	const overrides = [];
	let incomplete = 0;
	let throughPlatform = 0;
	let interfaceMethods = 0;
	settle();
	for (const { file, type, member } of asked) {
		const question = [{ file, offset: member.offset }];
		const answer = await askTwice(() => apex.relations(question), first, warm);
		related.push(answer.related.length);
		overrides.push(
			answer.related.filter(({ relation }) => relation === "override").length,
		);
		incomplete += answer.isComplete ? 0 : 1;
		throughPlatform += answer.platformTypes.length > 0 ? 1 : 0;
		interfaceMethods += type.kind === "interface" ? 1 : 0;
	}
	return {
		label: "existing primitive: relations",
		capability: "no capability today",
		candidates: candidates.length,
		asked: asked.length,
		interfaceMethods,
		firstMs: stats(first),
		warmMs: stats(warm),
		related: stats(related),
		overrides: stats(overrides),
		notCompleteShare: share(incomplete, asked.length),
		throughPlatformTypeShare: share(throughPlatform, asked.length),
	};
}

/**
 * References from method declarations, as core-baseline asks them: a sample,
 * and for each of the names the most files mention, the declaration of that
 * name with the most uses among `HEAVY_DECLARATIONS_PER_NAME` probed.
 */
async function measureReferences(workspace, apex, { members }, texts) {
	const methods = members.filter(({ member }) => member.kind === "method");
	const sample = spread(methods, REFERENCE_QUERIES);
	const byName = new Map();
	for (const method of methods) {
		const name = method.member.name.toLowerCase();
		byName.set(name, [...(byName.get(name) ?? []), method]);
	}
	const topNames = [...byName.keys()]
		.map((name) => ({
			name,
			files: apex.filesMentioning(byName.get(name)[0].member.name).length,
		}))
		.sort((a, b) => b.files - a.files || (a.name < b.name ? -1 : 1))
		.slice(0, HEAVY_REFERENCE_QUERIES);

	// The sample first: its first asks are the first in this process.
	const sampled = await askReferences(workspace, apex, sample, texts);
	// Incoming calls on the same declarations, right after their references.
	const memoryBeforeIncoming = await memorySample(apex);
	const sampledIncoming = await askIncoming(workspace, apex, sample, texts);

	settle();
	const readText = async (other) =>
		texts.get(other) ?? readFileSync(other, "utf8");
	let probed = 0;
	const heavy = [];
	for (const { name } of topNames) {
		const declarations = byName
			.get(name)
			.map((method) => ({
				method,
				typeFiles: apex.filesMentioning(method.type.name).length,
			}))
			.sort((a, b) => b.typeFiles - a.typeFiles)
			.slice(0, HEAVY_DECLARATIONS_PER_NAME);
		let best;
		for (const { method } of declarations) {
			const report = await workspace.references(
				method.file,
				texts.get(method.file),
				method.member.offset,
				readText,
			);
			probed++;
			if (best === undefined || report.references.length > best.results) {
				best = { method, results: report.references.length };
			}
		}
		heavy.push(best.method);
	}

	return {
		label: "existing primitive: workspace references search",
		capability: "no capability today",
		scope:
			"lower bound of a request: the search alone, texts served from memory; no file I/O, routing or conversion to locations",
		...sampled,
		heavy: {
			selection: `for each of the ${topNames.length} names the most files mention, the declaration with the most uses among up to ${HEAVY_DECLARATIONS_PER_NAME} whose type name the most files mention; choosing asked each candidate once, so its \`first\` is a second ask`,
			namesMentionedByFiles: stats(topNames.map(({ files }) => files)),
			declarationsProbed: probed,
			...(await askReferences(workspace, apex, heavy, texts)),
			incoming: await askIncoming(workspace, apex, heavy, texts),
		},
		incoming: {
			label: "incoming calls through the host: HostWorkspace.incomingCalls",
			scope:
				"the search alone, texts served from memory, asked right after references on the same declarations; no routing or conversion to locations",
			...sampledIncoming,
			memory: {
				before: memoryBeforeIncoming,
				after: await memorySample(apex),
			},
		},
		cancellation: workspace.incomingCalls
			? await measureCancellation(workspace, apex, heavy, texts)
			: undefined,
	};
}

/** The key of the method declared at a member's name, through `itemsAt`. */
function keyOfMember(apex, file, text, offset) {
	const [found] = apex
		.itemsAt(file, text, offset)
		.items.filter(
			({ item }) => item.file === file && item.nameOffset === offset,
		);
	return found?.item.key;
}

/** Incoming calls of each declaration, asked twice through the host. */
async function askIncoming(workspace, apex, asked, texts) {
	if (!workspace.incomingCalls || !apex.itemsAt) {
		return { capability: "no capability in this checkout" };
	}
	const first = [];
	const warm = [];
	const callers = [];
	const sites = { confirmed: 0, possible: 0, ambiguous: 0, incomplete: 0 };
	const results = [];
	let incomplete = 0;
	let unasked = 0;
	const readText = async (other) =>
		texts.get(other) ?? readFileSync(other, "utf8");
	settle();
	for (const { file, member } of asked) {
		const key = keyOfMember(apex, file, texts.get(file), member.offset);
		if (!key) {
			unasked++;
			continue;
		}
		const report = await askTwice(
			() => workspace.incomingCalls(key, readText),
			first,
			warm,
		);
		callers.push(report.callers.length);
		let count = 0;
		for (const caller of report.callers) {
			for (const kind of ["confirmed", "possible", "ambiguous", "incomplete"]) {
				sites[kind] += caller[kind].length;
				count += caller[kind].length;
			}
		}
		results.push(count);
		incomplete += report.complete ? 0 : 1;
	}
	return {
		asked: asked.length - unasked,
		unasked,
		firstMs: stats(first),
		warmMs: stats(warm),
		callers: stats(callers),
		results: stats(results),
		sites,
		notCompleteShare: share(incomplete, asked.length - unasked),
	};
}

/** Delays after the start of a search at which it is cancelled, ms. */
const CANCEL_DELAYS = [0, 2, 5, 10, 25, 50, 100];
const CANCEL_RUNS = 20;

/**
 * Cancellation of the heaviest incoming-calls search, as the language
 * server's token flips it: a timer callback sets the flag after a delay, and
 * the latency is from that callback to the search's promise settling. Texts
 * come from memory (reads settle without a turn of the event loop) and from
 * disk. Garbage collections that overlap a cancellation are counted, since
 * a collection pauses the loop the flag is set from.
 */
async function measureCancellation(workspace, apex, heavy, texts) {
	const { PerformanceObserver } = await import("node:perf_hooks");
	const { readFile } = await import("node:fs/promises");
	const readers = {
		memory: async (file) => texts.get(file) ?? readFileSync(file, "utf8"),
		disk: (file) => readFile(file, "utf8").catch(() => undefined),
	};
	// The heaviest: the longest uncancelled search from memory.
	let heaviest;
	for (const { file, member } of heavy) {
		const key = keyOfMember(apex, file, texts.get(file), member.offset);
		if (!key) {
			continue;
		}
		const started = performance.now();
		await workspace.incomingCalls(key, readers.memory);
		const ms = performance.now() - started;
		if (!heaviest || ms > heaviest.ms) {
			heaviest = { key, ms };
		}
	}
	if (!heaviest) {
		return undefined;
	}

	const collections = [];
	const observer = new PerformanceObserver((list) => {
		for (const entry of list.getEntries()) {
			collections.push({
				start: entry.startTime,
				end: entry.startTime + entry.duration,
			});
		}
	});
	observer.observe({ entryTypes: ["gc"] });
	const result = {};
	try {
		for (const [mode, read] of Object.entries(readers)) {
			const full = [];
			for (let run = 0; run < 5; run++) {
				const started = performance.now();
				await workspace.incomingCalls(heaviest.key, read);
				full.push(performance.now() - started);
			}
			const byDelay = {};
			for (const delay of CANCEL_DELAYS) {
				const latencies = [];
				const fromDue = [];
				let finished = 0;
				let withCollection = 0;
				let worst;
				for (let run = 0; run < CANCEL_RUNS; run++) {
					let cancelledAt;
					const due = performance.now() + delay;
					const controller = new AbortController();
					const timer = setTimeout(() => {
						cancelledAt = performance.now();
						controller.abort();
					}, delay);
					const report = await workspace.incomingCalls(
						heaviest.key,
						read,
						controller.signal,
					);
					const settled = performance.now();
					clearTimeout(timer);
					if (!report?.cancelled || cancelledAt === undefined) {
						finished++;
						continue;
					}
					const latency = settled - cancelledAt;
					latencies.push(latency);
					fromDue.push(settled - due);
					// Give the observer a turn to report collections.
					await new Promise((resolve) => setImmediate(resolve));
					const overlapping = collections.filter(
						({ start, end }) => end > cancelledAt && start < settled,
					);
					withCollection += overlapping.length > 0 ? 1 : 0;
					if (!worst || latency > worst.latencyMs) {
						worst = {
							latencyMs: round(latency),
							collectionMs: round(
								overlapping.reduce(
									(sum, { start, end }) => sum + end - start,
									0,
								),
							),
						};
					}
				}
				byDelay[delay] = {
					cancelled: latencies.length,
					finishedFirst: finished,
					latencyMs: stats(latencies),
					// As a cancellation arriving when the timer is due would wait:
					// the timer runs only once the search lets the loop turn.
					fromDueMs: stats(fromDue),
					withCollection,
					worst,
				};
			}
			result[mode] = { uncancelledMs: stats(full), byDelay };
		}
	} finally {
		observer.disconnect();
	}
	return {
		label:
			"cancellation of the heaviest incoming-calls search: `latencyMs` from the timer callback that sets the flag to the promise settling, `fromDueMs` from when the timer was due",
		heaviestFirstMs: round(heaviest.ms),
		runsPerDelay: CANCEL_RUNS,
		...result,
	};
}

async function askReferences(workspace, apex, asked, texts) {
	const first = [];
	const warm = [];
	const results = [];
	const certain = [];
	const uncertain = [];
	const undecided = [];
	const candidates = [];
	const filesRead = [];
	const relations = { direct: 0, mayDispatch: 0, override: 0 };
	let incomplete = 0;
	settle();
	for (const { file, member } of asked) {
		const text = texts.get(file);
		const reads = [0, 0];
		let ask = 0;
		const readText = async (other) => {
			reads[ask]++;
			return texts.get(other) ?? readFileSync(other, "utf8");
		};
		const report = await askTwice(
			async () => {
				const answer = await workspace.references(
					file,
					text,
					member.offset,
					readText,
				);
				ask = 1;
				return answer;
			},
			first,
			warm,
		);
		filesRead.push(reads[0]);
		candidates.push(apex.filesMentioning(member.name).length);
		results.push(report.references.length);
		certain.push(report.references.filter((use) => use.certain).length);
		uncertain.push(report.references.filter((use) => !use.certain).length);
		undecided.push(report.undecided.length);
		for (const use of report.references) {
			relations[use.relation]++;
		}
		incomplete += report.complete ? 0 : 1;
	}
	return {
		asked: asked.length,
		firstMs: stats(first),
		warmMs: stats(warm),
		results: stats(results),
		certain: stats(certain),
		uncertain: stats(uncertain),
		undecided: stats(undecided),
		relations,
		candidateFiles: stats(candidates),
		filesRead: stats(filesRead),
		notCompleteShare: share(incomplete, asked.length),
	};
}

// ---------------------------------------------------------------------------
// Summary: markdown tables over one or more output files.

function summarize(outputs) {
	const rows = outputs.flatMap((output) => output.results);
	const ok = rows.filter((row) => !row.error);
	const name = (row) => `${row.corpus} | ${row.build}`;
	const ms = (value) => (value === undefined ? "" : String(value));
	const table = (title, headers, cells) =>
		[
			`### ${title}`,
			"",
			`| Corpus | Build | ${headers.join(" | ")} |`,
			`|---|---|${headers.map(() => "---:").join("|")}|`,
			...ok.map(
				(row) => `| ${name(row)} | ${cells(row).map(ms).join(" | ")} |`,
			),
			"",
		].join("\n");

	const sections = [
		table(
			"Load (existing behaviour)",
			[
				"Apex files",
				"Apex KiB",
				"projects",
				"index ms",
				"index CPU ms",
				"engine MiB",
				"RSS MiB",
				"peak RSS MiB",
			],
			(row) => [
				row.load.apexFiles,
				row.load.apexKiB,
				row.load.projects,
				row.load.indexMs,
				row.load.indexCpuMs,
				row.workspaceSymbols.memory.afterIndex.engineMiB,
				row.workspaceSymbols.memory.afterIndex.rssMiB,
				row.workspaceSymbols.memory.peakRssMiB,
			],
		),
		table(
			"Document symbols groundwork (existing primitives: extractFacts, document store, updateFileFromDocument, updateFile)",
			[
				"facts p50 ms",
				"p95",
				"max",
				"p95 ms/KiB",
				"members p95",
				"max depth",
				"truncated p95 ms",
				"truncated incomplete",
				"typed file KiB",
				"keystroke p95 ms (store + updateFileFromDocument)",
				"store change p95",
				"updateFileFromDocument p95",
				"full-text extractFacts p95",
				"full-text updateFile p95",
				"typed steps incomplete",
				"edit updateFile p95 ms",
			],
			(row) => {
				const symbols = row.documentSymbols;
				return [
					symbols.extractMs.p50,
					symbols.extractMs.p95,
					symbols.extractMs.max,
					symbols.extractMsPerKiB.p95,
					symbols.membersPerFile.p95,
					symbols.nestingDepth.max,
					symbols.truncated.extractMs.p95,
					symbols.truncated.incompleteMembers,
					symbols.typing.fileKiB,
					symbols.typing.serverPath?.keystrokeMs.p95,
					symbols.typing.serverPath?.storeChangeMs.p95,
					symbols.typing.serverPath?.updateFileFromDocumentMs.p95,
					symbols.typing.fullText?.extractMs.p95,
					symbols.typing.fullText?.updateFileMs.p95,
					symbols.typing.steps
						? `${symbols.typing.stepsWithIncomplete}/${symbols.typing.steps}`
						: "",
					symbols.edits.bodyEditMs.p95,
				];
			},
		),
		table(
			"Workspace symbols groundwork (existing primitive: declarations; no query exists)",
			[
				"types",
				"members",
				"package dirs",
				"dup names in a project",
				"dup names across projects",
				"namespaces",
				"nested roots",
				"engine MiB",
			],
			(row) => {
				const symbols = row.workspaceSymbols;
				return [
					symbols.types,
					symbols.members,
					symbols.packageDirectories,
					symbols.duplicateTopLevelNames.withinAProject,
					symbols.duplicateTopLevelNames.acrossProjects,
					Array.isArray(symbols.namespaces)
						? symbols.namespaces.length
						: symbols.namespaces,
					symbols.projectRootsInsideAnotherPackageDirectory,
					symbols.memory.afterIndex.engineMiB,
				];
			},
		),
		table(
			"Workspace symbols (workspaceSymbols through the binding, limit 256)",
			[
				"all p50 ms",
				"p95",
				"max",
				"empty p95",
				"one letter p95",
				"type prefix p95",
				"member name p95",
				"camel case p95",
				"no match p95",
				"results max",
				"engine MiB before",
				"after",
			],
			(row) => {
				const queries = row.workspaceSymbols.queries;
				if (!queries) {
					return ["no capability"];
				}
				const p95 = (kind) => queries.byKind[kind]?.ms.p95;
				return [
					queries.ms.p50,
					queries.ms.p95,
					queries.ms.max,
					p95("empty"),
					p95("oneLetter"),
					p95("typePrefix"),
					p95("memberName"),
					p95("camelCase"),
					p95("noMatch"),
					Math.max(
						...Object.values(queries.byKind).map((kind) => kind.results.max),
					),
					queries.memory.beforeEngineMiB,
					queries.memory.afterEngineMiB,
				];
			},
		),
		table(
			"Type hierarchy groundwork (existing primitive: superTypes + typesNamed)",
			[
				"edges",
				"resolved",
				"ambiguous",
				"unresolved",
				"of which platform",
				"typesNamed p50 ms",
				"p95",
				"max",
				"max depth",
				"fan-out p50",
				"p95",
				"max",
			],
			(row) => {
				const hierarchy = row.typeHierarchy;
				return [
					hierarchy.edges,
					hierarchy.resolved,
					hierarchy.ambiguous,
					hierarchy.unresolved,
					hierarchy.unresolvedPlatformNames,
					hierarchy.typesNamedWarmMs.p50,
					hierarchy.typesNamedWarmMs.p95,
					hierarchy.typesNamedWarmMs.max,
					hierarchy.maxDepth,
					hierarchy.subtypeFanOut.p50,
					hierarchy.subtypeFanOut.p95,
					hierarchy.subtypeFanOut.max,
				];
			},
		),
		table(
			"Type hierarchy questions (through the binding)",
			[
				"types",
				"prepared one",
				"prepare p50 ms",
				"p95",
				"max",
				"itemOf p50 ms",
				"p95",
				"max",
				"supertypes p50 ms",
				"p95",
				"max",
				"subtypes p50 ms",
				"p95",
				"max",
				"implementation p50 ms",
				"p95",
				"max",
				"members",
				"member implementation p50 ms",
				"p95",
				"max",
				"member items p95",
				"not complete",
				"engine bytes unchanged",
			],
			(row) => {
				const questions = row.typeHierarchyQuestions;
				if (!questions?.byKind) {
					return ["no capability"];
				}
				const ms = (kind) => questions.byKind[kind]?.ms ?? {};
				return [
					questions.types,
					questions.preparedOne,
					ms("prepare").p50,
					ms("prepare").p95,
					ms("prepare").max,
					ms("itemOf").p50,
					ms("itemOf").p95,
					ms("itemOf").max,
					ms("supertypes").p50,
					ms("supertypes").p95,
					ms("supertypes").max,
					ms("subtypes").p50,
					ms("subtypes").p95,
					ms("subtypes").max,
					ms("implementation").p50,
					ms("implementation").p95,
					ms("implementation").max,
					questions.members ?? "",
					ms("memberImplementation").p50,
					ms("memberImplementation").p95,
					ms("memberImplementation").max,
					questions.memberImplementations?.items.p95 ?? "",
					questions.memberImplementations?.notComplete ?? "",
					questions.memory.engineBytesUnchanged,
				];
			},
		),
		table(
			"Outgoing calls (through the binding)",
			[
				"callers",
				"p50 ms",
				"p95",
				"max",
				"largest file callers",
				"p50 ms",
				"p95",
				"max",
				"confirmed",
				"possible",
				"ambiguous",
				"incomplete",
				"unresolved",
				"possible per dispatch max",
				"not complete",
				"engine bytes unchanged",
			],
			(row) => {
				const calls = row.outgoingCalls;
				if (!calls?.sampleMs) {
					return ["no capability"];
				}
				return [
					calls.callers,
					calls.sampleMs.p50,
					calls.sampleMs.p95,
					calls.sampleMs.max,
					calls.largestFileCallers,
					calls.largestFileMs.p50,
					calls.largestFileMs.p95,
					calls.largestFileMs.max,
					calls.sites.confirmed,
					calls.sites.possible,
					calls.sites.ambiguous,
					calls.sites.incomplete,
					calls.sites.unresolved,
					calls.possiblePerDispatch.max ?? 0,
					calls.notCompleteShare,
					calls.memory.engineBytesUnchanged,
				];
			},
		),
		table(
			"Implementations groundwork (existing primitive: relations)",
			[
				"candidates",
				"asked",
				"interface methods",
				"first p95 ms",
				"warm p50 ms",
				"p95",
				"max",
				"related p50",
				"p95",
				"max",
				"not complete",
			],
			(row) => {
				const relations = row.implementations;
				return [
					relations.candidates,
					relations.asked,
					relations.interfaceMethods,
					relations.firstMs.p95,
					relations.warmMs.p50,
					relations.warmMs.p95,
					relations.warmMs.max,
					relations.related.p50,
					relations.related.p95,
					relations.related.max,
					relations.notCompleteShare,
				];
			},
		),
		table(
			"Incoming calls groundwork and cancellation (existing primitive: references search; a lower bound of a request: no file I/O, routing or conversion to locations)",
			[
				"asked",
				"first p50 ms",
				"p95",
				"max",
				"results p95",
				"max",
				"uncertain p95",
				"files read p95",
				"max",
				"not complete",
				"heavy first max ms",
				"heavy candidate files max",
				"heavy results p50",
				"max",
			],
			(row) => {
				const calls = row.incomingCalls;
				return [
					calls.asked,
					calls.firstMs.p50,
					calls.firstMs.p95,
					calls.firstMs.max,
					calls.results.p95,
					calls.results.max,
					calls.uncertain.p95,
					calls.filesRead.p95,
					calls.filesRead.max,
					calls.notCompleteShare,
					calls.heavy.firstMs.max,
					calls.heavy.candidateFiles.max,
					calls.heavy.results.p50,
					calls.heavy.results.max,
				];
			},
		),
	];

	const synthetic = ok
		.filter((row) => row.kind === "synthetic")
		.sort(
			(a, b) =>
				a.build.localeCompare(b.build) || a.load.apexFiles - b.load.apexFiles,
		);
	if (synthetic.length > 0) {
		sections.push(
			[
				"### Synthetic scaling",
				"",
				"| Size | Build | Apex files | Apex KiB | index ms | engine MiB | RSS MiB | facts p95 ms | workspace symbols p95 ms | prepare p95 ms | supertypes p95 ms | subtypes p95 ms | implementation p95 ms | member implementation p95 ms | outgoing calls p95 ms | typesNamed p95 ms | relations p95 ms | references p95 ms | heavy references max ms | heavy results max |",
				"|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
				...synthetic
					.map((row) =>
						[
							row.corpus,
							row.build,
							row.load.apexFiles,
							row.load.apexKiB,
							row.load.indexMs,
							row.workspaceSymbols.memory.afterIndex.engineMiB,
							row.workspaceSymbols.memory.afterIndex.rssMiB,
							row.documentSymbols.extractMs.p95,
							row.workspaceSymbols.queries?.ms.p95 ?? "",
							row.typeHierarchyQuestions?.byKind?.prepare?.ms.p95 ?? "",
							row.typeHierarchyQuestions?.byKind?.supertypes?.ms.p95 ?? "",
							row.typeHierarchyQuestions?.byKind?.subtypes?.ms.p95 ?? "",
							row.typeHierarchyQuestions?.byKind?.implementation?.ms.p95 ?? "",
							row.typeHierarchyQuestions?.byKind?.memberImplementation?.ms
								.p95 ?? "",
							row.outgoingCalls?.sampleMs?.p95 ?? "",
							row.typeHierarchy.typesNamedWarmMs.p95,
							row.implementations.warmMs.p95,
							row.incomingCalls.firstMs.p95,
							row.incomingCalls.heavy.firstMs.max,
							row.incomingCalls.heavy.results.max,
						].join(" | "),
					)
					.map((line) => `| ${line} |`),
				"",
			].join("\n"),
		);
	}
	const failed = rows.filter((row) => row.error);
	if (failed.length > 0) {
		sections.push(
			failed.map((row) => `- ${name(row)}: ${row.error}`).join("\n"),
		);
	}
	sections.push(
		`No capability today, unless a table above measures it: document symbols, workspace symbols, implementation, type hierarchy (prepare, supertypes, subtypes), call hierarchy (incoming, outgoing). Every number above is an existing primitive; times are milliseconds through the host, the first ask in the process (not cold) unless named warm. An empty p95 means fewer than ${MIN_SAMPLES_FOR_P95} samples.`,
	);
	return sections.join("\n");
}

// ---------------------------------------------------------------------------
// Helpers.

/** At most `count` items, spread evenly over the list, in order. */
function spread(items, count) {
	if (items.length <= count) {
		return items;
	}
	const step = items.length / count;
	return Array.from(
		{ length: count },
		(_, index) => items[Math.floor(index * step)],
	);
}

/**
 * Count, nearest-rank p50, p95 when there are `MIN_SAMPLES_FOR_P95` values
 * or more, and max.
 */
function stats(values) {
	if (values.length === 0) {
		return { count: 0 };
	}
	const ordered = [...values].sort((a, b) => a - b);
	const rank = (fraction) =>
		ordered[
			Math.min(ordered.length - 1, Math.ceil(fraction * ordered.length) - 1)
		];
	return {
		count: ordered.length,
		p50: round(rank(0.5)),
		...(ordered.length >= MIN_SAMPLES_FOR_P95
			? { p95: round(rank(0.95)) }
			: {}),
		max: round(ordered[ordered.length - 1]),
	};
}

/** Collects garbage, when the process allows it, before a timed section. */
const settle = () => globalThis.gc?.();

/** Labels in order, numbers inside them by value. */
const byLabel = ([a], [b]) => a.localeCompare(b, "en", { numeric: true });

const round = (value, digits = 3) => Number(value.toFixed(digits));
const mib = (bytes) => round(bytes / 1024 / 1024, 1);
const share = (part, whole) => (whole === 0 ? 0 : round(part / whole, 3));

function parseOptions(args) {
	const options = { corpora: [], positional: [] };
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--corpus") {
			options.corpora.push(args[++index]);
		} else if (arg === "--root") {
			options.root = args[++index];
		} else if (arg === "--label") {
			options.label = args[++index];
		} else if (arg === "--private") {
			options.isPrivate = true;
		} else if (arg === "--synthetic") {
			options.synthetic = args[++index].split(",").filter(Boolean);
		} else if (arg === "--build") {
			options.build = args[++index];
		} else {
			options.positional.push(arg);
		}
	}
	return options;
}

const [command, ...args] = process.argv.slice(2);
if (command === "measure") {
	const options = parseOptions(args);
	const [checkout, outFile, corporaFolder = ".corpora"] = options.positional;
	if (!checkout || !outFile || (options.isPrivate && !options.root)) {
		console.error(
			"measure needs <checkout> <out.json>; --private needs --root",
		);
		process.exit(2);
	}
	await measure(path.resolve(checkout), path.resolve(outFile), {
		...options,
		corporaFolder,
	});
} else if (command === "summary") {
	console.log(
		summarize(args.map((file) => JSON.parse(readFileSync(file, "utf8")))),
	);
} else if (command === "corpus") {
	const options = parseOptions(args);
	const [checkout, root, resultFile] = options.positional;
	const result = await measureCorpus(
		checkout,
		path.resolve(root),
		options.isPrivate,
	);
	writeFileSync(resultFile, JSON.stringify(result));
} else {
	console.error(
		"usage: measure <checkout> <out.json> [corpora] [--corpus <name>...] [--root <folder> --label <label> [--private]] [--synthetic <sizes>] [--build native|wasm|both] | summary <out.json>...",
	);
	process.exit(2);
}
