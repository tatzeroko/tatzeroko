// What the engine primitives that Batch 005's navigation features would build
// on cost and answer today, per corpus and engine build. None of those
// features exists: no document symbols, workspace symbols, implementation,
// type hierarchy or call hierarchy. Each result is labelled as the existing
// primitive it measures, or as "no capability today"; nothing here is a
// baseline of a feature.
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
//     types, members, nesting), members without a range, truncated copies
//     and a method typed character by character into the largest file
//     (members flagged `incomplete`), and `updateFile` after an edit;
//   - workspace symbols: declarations per project and package directory,
//     duplicate type names, namespaces, nested project roots, engine
//     `memory()` and RSS after indexing;
//   - type hierarchy: supertype edges from facts, each resolved with
//     `typesNamed`, depth and subtype fan-out over the resolved ones;
//   - implementations: `relations` on a sample of overridable methods;
//   - incoming calls: the references search on a sample of methods and on
//     the most mentioned ones, which is also the granularity of cancellation
//     today (the token is checked only after the whole search);
//   - outgoing calls and the type hierarchy questions: no capability today.
// Times are milliseconds through the host (binding and decoding included).
// Each question is asked twice; `first` and `warm` are the two askings.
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
/** The methods whose names the most files mention, asked besides the sample. */
const HEAVY_REFERENCE_QUERIES = 5;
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
			HEAVY_REFERENCE_QUERIES,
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
	const [indexMs] = timed(() => workspace.updateAll([...texts]));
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
	const typeHierarchy = measureSupertypes(apex, declarations);
	const implementations = measureRelations(apex, declarations);
	const incomingCalls = await measureReferences(
		workspace,
		apex,
		declarations,
		texts,
	);
	workspaceSymbols.memory = {
		afterIndex: memoryAfterIndex,
		afterQuestions: await memorySample(apex),
		peakRssMiB: mib(process.resourceUsage().maxRSS * 1024),
		capability: "no capability today: no query latency to measure",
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
			uncancellableMs: incomingCalls.firstMs,
			uncancellableHeavyMs: incomingCalls.heavy.firstMs,
		},
		outgoingCalls: {
			capability:
				"no capability today: no question lists the calls inside a member's body",
		},
		typeHierarchyQuestions: {
			capability:
				"no capability today: no prepare, supertypes or subtypes question",
		},
	};
}

/** Engine `memory()` and the process's meters, after collections. */
async function memorySample(apex) {
	for (let round = 0; round < 3; round++) {
		await new Promise((resolve) => setImmediate(resolve));
		globalThis.gc?.();
	}
	const usage = process.memoryUsage();
	const engine = apex.memory();
	return {
		engineMiB: mib(
			Object.values(engine).reduce((sum, bytes) => sum + bytes, 0),
		),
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
	let membersWithoutRange = 0;
	let typesWithEnd = 0;
	let types = 0;
	let incomplete = 0;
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
		typesWithEnd += fileFacts.types.filter((type) => "end" in type).length;
		members += fileMembers.length;
		membersWithoutRange += fileMembers.filter(
			(member) => !("end" in member) && !("range" in member),
		).length;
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
		typesWithEnd,
		members,
		membersWithoutRange,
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
 * brace of the largest file's first type: facts and `updateFile` per step.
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
	const extractTimes = [];
	const updateTimes = [];
	const updateKinds = {};
	let stepsWithIncomplete = 0;
	let mostIncomplete = 0;
	for (let length = 1; length <= TYPED_METHOD.length; length++) {
		const typed = `${text.slice(0, insertAt)}${TYPED_METHOD.slice(0, length)}${text.slice(insertAt)}`;
		let started = performance.now();
		const typedFacts = backend.extractFacts(typed);
		extractTimes.push(performance.now() - started);
		const incomplete = typedFacts.types
			.flatMap((type) => type.members)
			.filter((member) => member.incomplete).length;
		stepsWithIncomplete += incomplete > 0 ? 1 : 0;
		mostIncomplete = Math.max(mostIncomplete, incomplete);

		started = performance.now();
		const report = apex.updateFile(largest, typed);
		updateTimes.push(performance.now() - started);
		updateKinds[report.kind] = (updateKinds[report.kind] ?? 0) + 1;
	}
	apex.updateFile(largest, text);
	return {
		file: largest,
		fileKiB: round(Buffer.byteLength(text) / 1024, 1),
		steps: TYPED_METHOD.length,
		extractMs: stats(extractTimes),
		updateFileMs: stats(updateTimes),
		updateKinds,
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
		label: "existing primitive: updateFile",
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
		byProject: Object.fromEntries([...byProject].sort()),
		byPackageDirectory: Object.fromEntries([...byUnit].sort()),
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

/** Each supertype written in facts, resolved with `typesNamed`. */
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
	const asked = spread(edges, SUPERTYPE_QUERIES);
	const first = [];
	const warm = [];
	const answers = asked.map(({ file, name }) => {
		let started = performance.now();
		apex.typesNamed(name, file);
		first.push(performance.now() - started);
		started = performance.now();
		const found = apex.typesNamed(name, file);
		warm.push(performance.now() - started);
		return found;
	});

	let resolved = 0;
	let ambiguous = 0;
	let unresolved = 0;
	let platform = 0;
	const parents = new Map();
	const children = new Map();
	asked.forEach(({ file, type, name }, index) => {
		const found = answers[index];
		if (found.length === 0) {
			unresolved++;
			platform += PLATFORM_SUPERTYPES.has(
				name.split("<")[0].trim().toLowerCase(),
			)
				? 1
				: 0;
			return;
		}
		if (found.length > 1) {
			ambiguous++;
			return;
		}
		resolved++;
		const child = `${file}@${type.offset}`;
		const parent = `${found[0].file}@${found[0].offset}`;
		parents.set(child, [...(parents.get(child) ?? []), parent]);
		children.set(parent, new Set([...(children.get(parent) ?? []), child]));
	});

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
		asked: asked.length,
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
function measureRelations(apex, { members }) {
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
	for (const { file, type, member } of asked) {
		const question = [{ file, offset: member.offset }];
		let started = performance.now();
		apex.relations(question);
		first.push(performance.now() - started);
		started = performance.now();
		const answer = apex.relations(question);
		warm.push(performance.now() - started);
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

/** References from method declarations, as core-baseline asks them. */
async function measureReferences(workspace, apex, { members }, texts) {
	const methods = members.filter(({ member }) => member.kind === "method");
	const sample = spread(methods, REFERENCE_QUERIES);
	// The most mentioned names, one method per name.
	const mentions = new Map();
	for (const method of methods) {
		const name = method.member.name.toLowerCase();
		if (!mentions.has(name)) {
			mentions.set(name, {
				method,
				files: apex.filesMentioning(method.member.name).length,
			});
		}
	}
	const heavy = [...mentions.values()]
		.sort((a, b) => b.files - a.files)
		.slice(0, HEAVY_REFERENCE_QUERIES)
		.map(({ method }) => method);

	return {
		label: "existing primitive: workspace references search",
		capability: "no capability today",
		...(await askReferences(workspace, apex, sample, texts)),
		heavy: await askReferences(workspace, apex, heavy, texts),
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
	for (const { file, member } of asked) {
		const text = texts.get(file);
		let reads = 0;
		const readText = async (other) => {
			reads++;
			return texts.get(other) ?? readFileSync(other, "utf8");
		};
		let started = performance.now();
		await workspace.references(file, text, member.offset, readText);
		first.push(performance.now() - started);
		filesRead.push(reads);
		started = performance.now();
		const report = await workspace.references(
			file,
			text,
			member.offset,
			readText,
		);
		warm.push(performance.now() - started);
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
				"engine MiB",
				"RSS MiB",
				"peak RSS MiB",
			],
			(row) => [
				row.load.apexFiles,
				row.load.apexKiB,
				row.load.projects,
				row.load.indexMs,
				row.workspaceSymbols.memory.afterIndex.engineMiB,
				row.workspaceSymbols.memory.afterIndex.rssMiB,
				row.workspaceSymbols.memory.peakRssMiB,
			],
		),
		table(
			"Document symbols groundwork (existing primitive: extractFacts, updateFile)",
			[
				"facts p50 ms",
				"p95",
				"max",
				"p95 ms/KiB",
				"members p95",
				"max depth",
				"members without range",
				"truncated p95 ms",
				"truncated incomplete",
				"typed p95 ms",
				"typed steps incomplete",
				"typed update p95 ms",
				"edit update p95 ms",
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
					`${symbols.membersWithoutRange}/${symbols.members}`,
					symbols.truncated.extractMs.p95,
					symbols.truncated.incompleteMembers,
					symbols.typing.extractMs?.p95,
					symbols.typing.steps
						? `${symbols.typing.stepsWithIncomplete}/${symbols.typing.steps}`
						: "",
					symbols.typing.updateFileMs?.p95,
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
			"Incoming calls groundwork and cancellation (existing primitive: references search)",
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
				"heavy results max",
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
				"| Size | Build | Apex files | Apex KiB | index ms | engine MiB | RSS MiB | facts p95 ms | typesNamed p95 ms | relations p95 ms | references p95 ms | heavy references max ms |",
				"|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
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
							row.typeHierarchy.typesNamedWarmMs.p95,
							row.implementations.warmMs.p95,
							row.incomingCalls.firstMs.p95,
							row.incomingCalls.heavy.firstMs.max,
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
		"No capability today: document symbols, workspace symbols, implementation, type hierarchy (prepare, supertypes, subtypes), call hierarchy (incoming, outgoing). Every number above is an existing primitive; times are milliseconds through the host, `first` asking unless named warm.",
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

/** Count, nearest-rank p50 and p95, and max. */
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
		p95: round(rank(0.95)),
		max: round(ordered[ordered.length - 1]),
	};
}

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
